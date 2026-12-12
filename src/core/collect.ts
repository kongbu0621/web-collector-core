import { admission, type Admission } from './admission.js';
import { retainEvidence } from '../storage/evidence.js';
import { resolveCredential, rejectReflection } from '../config/credentials.js';
import { BaseCrawleeLogger, Configuration, CriticalError } from '@crawlee/core';
import { readBoundedUtf8 } from '../storage/bounded-file.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig, validateRequest, checkedUrl } from '../config/index.js';
import { type CollectEvent, type PageResult, type SourceConfig, type BackendName, type ErrorInfo } from '../contracts/schemas.js';
import { CollectorError, safeError, abortError, checkAbort } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import { discover, discoverPlugin, emptyDiscovery, type DiscoveryBatch } from '../adapters/discover.js';
import { parsePlugin } from '../adapters/plugin.js';
import { resolveAdapter, type AdapterRegistry } from '../adapters/registry.js';
import { makeRecords } from '../adapters/records.js';
import { extract } from '../adapters/extract.js';
import { RunStore, type Job, type FrozenRun } from '../storage/run-store.js';
import { capabilities, versions } from './capabilities.js';
import { browserFiles } from '../backends/browser-files.js';
import { BrowserBackend } from '../backends/browser.js';
import { SessionStore } from '../storage/session-store.js';
import { CookieJar } from 'tough-cookie';
import { Channel } from './channel.js';
import { ResultCommit } from './result-commit.js';
import { TimeBudget } from './time-budget.js';
import { ResourceScope } from './resource-scope.js';
import { decideCleanup } from './cleanup-decision.js';
import { decideRun, decideOperationFailure } from './run-decision.js';

class SilentLogger extends BaseCrawleeLogger {
  logWithLevel(): void { /* Public diagnostics come from sanitized events. */ }
  protected createChild(): SilentLogger { return new SilentLogger(); }
}
export interface ResumeOptions { credential_manifest?: string; data_dir: string; source?: unknown; signal?: AbortSignal; pause_signal?: AbortSignal; browser_manifest?: string; adapter_registry?: AdapterRegistry }
export interface CollectOptions extends ResumeOptions { source: unknown }
async function binding(): Promise<string> {
  let browser_lock: string;
  try { browser_lock = await readBoundedUtf8(new URL('../../browsers.lock.json', import.meta.url), 1048576); }
  catch { throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', 'Browser build lock must be a regular UTF-8 file no larger than 1 MiB.'); }
  return hash({ adapter: 's54', versions: versions(), browser_lock });
}
async function preflight(source: SourceConfig, manifest?: string): Promise<void> {
  if (source.mode === 'browser' || source.mode === 'stealth') await browserFiles(manifest, source.mode === 'browser' ? 'chromium' : 'camoufox');
  if (!(await capabilities()).backends.impit.available) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', 'Node 24 and the Impit/Crawlee native dependencies are required.');
}
export async function* collect(input: unknown, options: CollectOptions): AsyncGenerator<CollectEvent> {
  const source = validateConfig(options.source);
  const adapter = resolveAdapter(source, options.adapter_registry);
  const raw = validateRequest(input === undefined && adapter?.seed_urls.length ? {schema_version:'4',source_id:source.source_id,seed_urls:adapter.seed_urls} : input, source);
  const request = { ...raw, seed_urls: raw.seed_urls.map(url => checkedUrl(url, source).href) };
  await preflight(source, options.browser_manifest);
  const source_adapter = adapter?.binding ?? null;
  const config = { source, request, source_adapter, config_hash: hash({ source, request, source_adapter }), binding: await binding() };
  const owner = new ResourceScope();
  const store = owner.own('run-store', new RunStore(), store => store.close());
  let primary: unknown;
  try { yield* stream(store, config, options, false); }
  catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
export async function* resume(runId: string, options: ResumeOptions): AsyncGenerator<CollectEvent> {
  const owner = new ResourceScope();
  const store = owner.own('run-store', new RunStore(runId), store => store.close());
  let primary: unknown;
  try {
    const config = await store.reopen(options.data_dir);
    const source = validateConfig(config.source); const request = validateRequest(config.request, source);
    let source_adapter;
    try {source_adapter = resolveAdapter(source, options.adapter_registry)?.binding ?? null;}
    catch {throw new CollectorError('RESUME_INCOMPATIBLE','recovery','The frozen adapter is not explicitly registered.');}
    if (hash(source_adapter) !== hash(config.source_adapter ?? null) || config.config_hash !== hash({ source, request, source_adapter }) || config.binding !== await binding() ||
      (options.source !== undefined && hash(validateConfig(options.source)) !== hash(source)))
      throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'Frozen configuration, adapter, dependency or browser lock changed.');
    await preflight(source, options.browser_manifest);
    await store.repairOutputs();
    yield* stream(store, config, options, true);
  } catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
async function* stream(store: RunStore, config: FrozenRun, options: ResumeOptions, resumed: boolean): AsyncGenerator<CollectEvent> {
  const owner = new ResourceScope();
  const control = new AbortController();
  const cancel = () => control.abort(new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.'));
  const pause = () => control.abort(new CollectorError('PAUSED', 'runtime', 'The caller paused this run.'));
  owner.defer('stop-producer', cancel, 0);
  owner.defer('cancel-listener', () => options.signal?.removeEventListener('abort', cancel), 20);
  owner.defer('pause-listener', () => options.pause_signal?.removeEventListener('abort', pause), 20);
  let primary: unknown;
  try {
    options.signal?.addEventListener('abort', cancel, { once: true });
    options.pause_signal?.addEventListener('abort', pause, { once: true });
    if (options.signal?.aborted) cancel(); else if (options.pause_signal?.aborted) pause();
    const channel = owner.own('channel', new Channel<CollectEvent>(), channel => channel.close(), 0);
    const work = run(store, config, options, resumed, control.signal, (event, receipt) => channel.put(event, receipt))
      .then(() => channel.finish(), error => channel.finish(safeError(error)));
    owner.defer('producer-join', () => work, 10);
    while (true) { const item = await channel.next(); if (item.done) break; yield item.value; }
  }
  catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
function fromInfo(error: ErrorInfo): CollectorError { return new CollectorError(error.code, error.stage, error.message, error.retryable, error.retry_after_ms); }
function transient(error?: ErrorInfo | null): boolean { return !!error?.retryable && ['NETWORK_ERROR', 'TIMEOUT', 'HTTP_ERROR', 'BROWSER_CRASH'].includes(error.code); }
function nextBackend(job: Job, source: SourceConfig, order: BackendName[]): BackendName {
  const selected = job.backend ?? order[0]!;
  const error = job.last_attempt?.data.error;
  if (!error || ['PAUSED', 'RATE_LIMITED'].includes(error.code)) return selected;
  if (source.mode === 'auto' && ['BLOCKED', 'CONTENT_INVALID', 'CAPABILITY_UNAVAILABLE'].includes(error.code)) {
    const next = order[order.indexOf(selected) + 1]; if (next) return next;
  }
  if (source.limits.retry_transient_errors && transient(error)) return selected;
  throw fromInfo(error);
}
async function run(store: RunStore, config: FrozenRun, options: ResumeOptions, resumed: boolean, callerSignal: AbortSignal,
  send: (event: CollectEvent, receipt: { accepted: boolean }) => Promise<void>): Promise<void> {
  const { source, config_hash } = config;
  const adapter = resolveAdapter(source, options.adapter_registry);
  if (hash(adapter?.binding ?? null) !== hash(config.source_adapter)) throw new CollectorError('RESUME_INCOMPATIBLE','adapter_registry','The selected adapter changed during preflight.');
  const credential = await resolveCredential(source, config.request, options.credential_manifest);
  const { BasicCrawler } = await import('@crawlee/basic');
  const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
  const { ImpitBackend, statusError } = await import('../backends/impit.js');
  const commits = new ResultCommit(store, send);
  const { emit } = commits;
  const owner = new ResourceScope();
  const scheduler = owner.child('scheduler', new ResourceScope(), 0);
  const backends = owner.child('backends', new ResourceScope(), 10);
  const timing = owner.child('budget', new ResourceScope(), 20);
  let primary: unknown;
  let budget: TimeBudget | undefined;
  const pool = (options as ResumeOptions & { [admission]?: Admission })[admission];
  const hosts = [...new Set([...source.allowed_hosts, ...source.resource_hosts])];
  let sharedCooldown: number | undefined;
  const onRequest = () => { budget?.check(); store.networkRequest(); };
  const paceState = {
    get: (origin: string) => Math.max(pool?.seen(origin) ?? 0, store.paceAt(origin)),
    set: (origin: string, value: number) => { pool?.mark(origin, value); store.setPace(origin, value); },
    interval: (origin: string) => pool?.interval(origin) ?? 0,
  };
  const httpSession = backends.own('http-session', new SessionStore(), session => session.close(), 30);
  let backend: InstanceType<typeof ImpitBackend> | undefined;
  const policy = backends.own('policy', new ImpitBackend({ ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] }, undefined, onRequest, paceState), backend => backend.close(), 20);
  const browsers = new Map<BackendName, BrowserBackend>();
  const order: BackendName[] = source.mode === 'auto' ? source.allowed_backends : [source.mode === 'http' ? 'impit' : source.mode === 'browser' ? 'chromium' : 'camoufox'];
  let crawler: InstanceType<typeof BasicCrawler> | undefined;
  let storage: InstanceType<typeof FileSystemStorageBackend> | undefined;
  let fatal: CollectorError | undefined;
  let pausedReason: string | undefined;
  let signal = callerSignal;
  const stop = () => { if (crawler?.running) crawler.stop(); };
  try {
    if (!resumed) {
      if (pool) await pool.initialize(() => store.initialize(options.data_dir, config));
      else await store.initialize(options.data_dir, config);
      await emit('run_started', { config_hash, source_id: source.source_id, source_version: source.source_version,
        adapter_version: 's54', source_adapter: config.source_adapter, hash_algorithm: 'sha256', normalization_version: 'sorted-json-v1', versions: versions(), lifecycle_state: 'running', status: null });
    } else if (Date.now() < store.notBefore) pausedReason = 'rate_limited';
    else {
      await emit('run_resumed', { config_hash, epoch: store.epoch, previous_state: store.inspect().lifecycle_state, elapsed_ms: store.elapsed });
      await commits.acknowledge();
    }
    try {
      checkAbort(callerSignal);
      if (!pausedReason && store.pending(source.limits.max_pages).length) {
        budget = timing.own('timer', new TimeBudget(store, source.limits.run_timeout_ms), budget => budget.finish());
        signal = AbortSignal.any([callerSignal, budget.control.signal]);
        if (order.includes('impit')) {
          await httpSession.open(options.data_dir, source, 'impit', versions().impit!);
          const jar = httpSession.state.cookies ? await CookieJar.deserialize(httpSession.state.cookies as string) : new CookieJar();
          backend = backends.own('http', new ImpitBackend(source, jar, onRequest, paceState, credential), backend => backend.close(), 10); await backend.start();
        }
        await policy.start();
        storage = scheduler.own('storage', new FileSystemStorageBackend({ localDataDirectory: store.crawlerDirectory, logger: new SilentLogger() }), storage => storage.teardown(), 20);
        crawler = scheduler.own('crawler', new BasicCrawler({ id: store.run_id, storageBackend: storage, logger: new SilentLogger(),
          configuration: new Configuration({ purgeOnStart: false, persistStorage: true, storageDir: store.crawlerDirectory,
            memoryMbytes: 256, internalTimeoutMillis: source.limits.run_timeout_ms + 30000 }),
          minConcurrency: 1, maxConcurrency: 1, maxRequestRetries: 0, respectRobotsTxtFile: false,
          requestHandlerTimeoutSecs: source.limits.run_timeout_ms / 1000 + 30,
          requestHandler: async ({ request: item }) => {
            let job = store.job(item.uniqueKey); if (job.status !== 'pending') return;
            const result: PageResult = { request_id: job.id, url: job.url, final_url: null, backend: job.backend ?? order[0]!,
              attempt_count: job.attempts, http_status: null, page_status: 'failed', validation: 'not_run', record_count: 0, depth: job.depth, discovery: emptyDiscovery(), error: null };
            let records: ReturnType<typeof extract> = [];
            let batch: DiscoveryBatch | undefined;
            try {
              while (true) {
                checkAbort(signal); budget!.check(); job = store.job(job.id);
                const selected = nextBackend(job, source, order);
                if (job.attempts >= source.limits.max_attempts_per_request || store.inspect().counts.attempts >= source.limits.max_total_attempts)
                  throw new CollectorError('BUDGET_EXCEEDED', 'strategy', 'Cumulative backend attempt budget reached.');
                const notBefore = job.last_attempt?.data.not_before;
                if (notBefore && Date.parse(notBefore) > Date.now()) {
                  try { await sleep(Date.parse(notBefore) - Date.now(), undefined, { signal }); } catch { throw abortError(signal); }
                }
                checkAbort(signal); budget!.check();
                const release = pool ? await pool.acquire(hosts, signal) : undefined;
                try {
                  checkAbort(signal); budget!.check();
                  result.attempt_count = job.attempts + 1; result.backend = selected; result.final_url = null; result.http_status = null;
                  await emit('attempt_started', { request_id: job.id, backend: selected, attempt_count: result.attempt_count });
                  const started = Date.now();
                  try {
                    checkAbort(signal);
                    let page;
                    if (selected === 'impit') {
                      page = await backend!.fetch(job.url, signal);
                      if (source.session_clear_on_auth_failure && page.status === 401) {
                        await httpSession.invalidate(); await backend!.cookieJar.removeAllCookies();
                      } else { httpSession.state.cookies = await backend!.cookieJar.serialize(); await httpSession.save(); }
                    } else {
                      let browser = browsers.get(selected);
                      if (!browser) {
                        browser = backends.own(selected, new BrowserBackend(source, await browserFiles(options.browser_manifest, selected), policy, options.data_dir, onRequest), browser => browser.close(), 10);
                        browsers.set(selected, browser);
                      }
                      page = await browser.fetch(job.url, signal);
                    }
                    result.final_url = page.url; result.http_status = page.status;
                    const error = statusError(page); if (error) throw error;
                    const parsed = adapter ? await parsePlugin(page, source, adapter, signal) : null;
                    checkAbort(signal); budget!.check();
                    records = parsed ? makeRecords(page.url, source, store.run_id, parsed.records.map(r=>r.payload), parsed.records.map(r=>r.id)) : extract(page, source, store.run_id);
                    rejectReflection(records, credential);
                    const discovered = parsed ? discoverPlugin(page, source, parsed.links) : discover(page, source);
                    if (source.evidence) {
                      result.evidence = await retainEvidence(store, source, page);
                      checkAbort(signal); budget!.check();
                    }
                    await emit('attempt_result', { request_id: job.id, backend: selected, attempt_count: result.attempt_count,
                      duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'valid', error: null, not_before: null });
                    result.page_status = 'success'; result.validation = records.length ? 'valid' : 'valid_empty'; result.record_count = records.length;
                    batch = discovered;
                    break;
                  } catch (error) {
                    const failure = safeError(error);
                    if (commits.deliveryFailure || ['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) throw failure;
                    const observed = browsers.get(selected)?.last_page;
                    if (observed) { result.final_url = observed.url; result.http_status = observed.status; }
                    const info = failure.toJSON(result.attempt_count, selected);
                    const delay = failure.code === 'RATE_LIMITED' ? failure.retry_after_ms ?? 60000 :
                      source.limits.retry_transient_errors && transient(info) ? Math.min(source.limits.max_retry_delay_ms, source.limits.retry_base_ms * 2 ** (result.attempt_count - 1)) : null;
                    await emit('attempt_result', { request_id: job.id, backend: selected, attempt_count: result.attempt_count,
                      duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'failed', error: info,
                      not_before: delay === null ? null : new Date(Math.min(8.64e15, Date.now() + delay)).toISOString() });
                    if (failure.code === 'RATE_LIMITED') { pool?.limited(hosts, Math.min(8.64e15, Date.now() + delay!)); pausedReason = 'rate_limited'; stop(); return; }
                    if (signal.aborted) throw abortError(signal);
                    // nextBackend makes the retry/escalation decision from the durable result.
                  }
                } finally { release?.(); }
              }
            } catch (error) {
              const failure = safeError(error);
              if (commits.deliveryFailure || ['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) { fatal = failure; throw new CriticalError('Collector could not commit this page.'); }
              if (['PAUSED', 'CANCELLED'].includes(failure.code)) { fatal = failure; stop(); return; }
              if (failure.code === 'RATE_LIMITED' && failure.stage === 'batch') {
                pausedReason = 'rate_limited'; sharedCooldown = Math.min(8.64e15, Date.now() + failure.retry_after_ms!);
                stop(); return;
              }
              result.error = failure.toJSON(result.attempt_count, result.backend);
              result.validation = ['CONTENT_INVALID', 'PARSE_ERROR', 'BLOCKED', 'HUMAN_REQUIRED'].includes(failure.code) ? 'invalid' : 'not_run';
              records = [];
            }
            // No commit, schedule or delivery error can re-enter the attempt loop.
            try {
              await commits.page(result, records, batch, async added => {
                const eligible = added.filter(job => job.position < source.limits.max_pages);
                if (!eligible.length) return;
                try {
                  await (await crawler!.addRequests(eligible.map(job => ({ url: job.url, uniqueKey: job.id })))).waitForAllRequestsToBeAdded;
                } catch { throw new CollectorError('STORAGE_ERROR', 'scheduler', 'Discovered work is journaled but could not be added to the active queue; resume this run.'); }
              });
              if (result.page_status === 'failed' && (signal.aborted || store.inspect().counts.attempts >= source.limits.max_total_attempts)) stop();
            } catch (error) {
              fatal = safeError(error);
              throw new CriticalError('Collector could not commit this page.');
            }
          },
          failedRequestHandler: async () => { fatal ??= new CollectorError('INTERNAL_ERROR', 'scheduler', 'The scheduler failed to process a request.'); stop(); },
        }), crawler => crawler.destroy(), 10);
        scheduler.defer('stop-listener', () => signal.removeEventListener('abort', stop), 0);
        signal.addEventListener('abort', stop, { once: true }); checkAbort(signal);
        await crawler.run(store.pending(source.limits.max_pages).map(job => ({ url: job.url, uniqueKey: job.id })));
      }
    } catch (error) { fatal = decideOperationFailure(fatal, safeError(error), signal.aborted ? abortError(signal) : undefined); }
    finally {
      const failures = await scheduler.close();
      if (failures.length) throw decideCleanup(fatal, failures)!;
    }
    const beforeCleanup = decideRun({ phase: 'before_cleanup', primaryFailure: fatal, deliveryFailure: commits.deliveryFailure, callerStopped: callerSignal.aborted });
    if (beforeCleanup.kind === 'error') throw beforeCleanup.error;
    const backendFailures = await backends.close();
    const budgetFailures = await timing.close();
    const cleanupFailure = decideCleanup(fatal, [...backendFailures, ...budgetFailures]);
    if (backendFailures.length || budgetFailures.length) throw cleanupFailure!;
    const observeStop = () => {
      const decision = decideRun({
        phase: 'stops', primaryFailure: fatal,
        budgetStop: budget?.control.signal.aborted ? abortError(budget.control.signal) : undefined,
        observedStop: signal.aborted ? abortError(signal) : undefined,
        explicitlyCancelled: options.signal?.aborted ?? false,
      });
      if (decision.kind === 'error') throw decision.error;
      return decision.effectiveFailure;
    };
    const initialFailure = observeStop();
    const current = store.inspect();
    if (sharedCooldown !== undefined) current.not_before = new Date(sharedCooldown).toISOString();
    const completion = (effectiveFailure: CollectorError | undefined) => decideRun({
      phase: 'before_commit', effectiveFailure, current, cooldownReason: pausedReason,
      limits: source.limits, elapsedMs: store.elapsed, nextSeq: store.seq + 1, finishedAt: new Date().toISOString(),
    });
    const initial = completion(initialFailure);
    // Preserve the existing warning checkpoint. A stop admitted by later
    // snapshot I/O changes the decision, not the already journaled warning.
    if (initial.warning) {
      current.errors[initial.warning.code] = 1; await emit('warning', initial.warning.toJSON());
    }
    while (true) {
      const decision = completion(observeStop());
      await store.snapshot('state.json', decision.summary);
      const latestFailure = observeStop();
      // Only pre-commit snapshots are reconsidered. appendEvent commits SQLite
      // before derived output/delivery; a failure there must never re-decide.
      if (latestFailure?.code !== decision.effectiveFailure?.code) continue;
      if (await emit(decision.eventType, decision.summary, () => observeStop()?.code === decision.effectiveFailure?.code)) break;
    }
  } catch (error) { primary = safeError(error); }
  finally {
    const failures = await owner.close();
    const failure = decideCleanup(primary ?? fatal, failures);
    if (failure && (primary || failures.length)) throw failure;
  }
}
