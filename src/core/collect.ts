import { BaseCrawleeLogger, Configuration, CriticalError } from '@crawlee/core';
import { readBoundedUtf8 } from '../storage/bounded-file.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig, validateRequest, checkedUrl } from '../config/index.js';
import { eventSchema, type CollectEvent, type PageResult, type SourceConfig, type BackendName, type ErrorInfo } from '../contracts/schemas.js';
import { CollectorError, safeError, abortError, checkAbort } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import { discover, discoverPlugin, emptyDiscovery } from '../adapters/discover.js';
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
import { TimeBudget } from './time-budget.js';
import { finalize } from './finalize.js';

class SilentLogger extends BaseCrawleeLogger {
  logWithLevel(): void { /* Public diagnostics come from sanitized events. */ }
  protected createChild(): SilentLogger { return new SilentLogger(); }
}
export interface ResumeOptions { data_dir: string; source?: unknown; signal?: AbortSignal; pause_signal?: AbortSignal; browser_manifest?: string; adapter_registry?: AdapterRegistry }
export interface CollectOptions extends ResumeOptions { source: unknown }
async function binding(): Promise<string> {
  let browser_lock: string;
  try { browser_lock = await readBoundedUtf8(new URL('../../browsers.lock.json', import.meta.url), 1048576); }
  catch { throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', 'Browser build lock must be a regular UTF-8 file no larger than 1 MiB.'); }
  return hash({ adapter: 's4.3.6', versions: versions(), browser_lock });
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
  yield* stream(new RunStore(), config, options, false);
}
export async function* resume(runId: string, options: ResumeOptions): AsyncGenerator<CollectEvent> {
  const store = new RunStore(runId);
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
  } finally { await store.close(); }
}
async function* stream(store: RunStore, config: FrozenRun, options: ResumeOptions, resumed: boolean): AsyncGenerator<CollectEvent> {
  const control = new AbortController();
  const cancel = () => control.abort(new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.'));
  const pause = () => control.abort(new CollectorError('PAUSED', 'runtime', 'The caller paused this run.'));
  options.signal?.addEventListener('abort', cancel, { once: true });
  options.pause_signal?.addEventListener('abort', pause, { once: true });
  if (options.signal?.aborted) cancel(); else if (options.pause_signal?.aborted) pause();
  const channel = new Channel<CollectEvent>();
  const work = run(store, config, options, resumed, control.signal, event => channel.put(event))
    .then(() => channel.finish(), error => channel.finish(safeError(error)));
  try { while (true) { const item = await channel.next(); if (item.done) break; yield item.value; } }
  finally { cancel(); channel.close(); await work; options.signal?.removeEventListener('abort', cancel); options.pause_signal?.removeEventListener('abort', pause); }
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
  send: (event: CollectEvent) => Promise<void>): Promise<void> {
  const { source, config_hash } = config;
  const adapter = resolveAdapter(source, options.adapter_registry);
  if (hash(adapter?.binding ?? null) !== hash(config.source_adapter)) throw new CollectorError('RESUME_INCOMPATIBLE','adapter_registry','The selected adapter changed during preflight.');
  const { BasicCrawler } = await import('@crawlee/basic');
  const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
  const { ImpitBackend, statusError } = await import('../backends/impit.js');
  const emit = async (type: CollectEvent['type'], data: unknown) => {
    const event = eventSchema.parse({ schema_version: '4', run_id: store.run_id, seq: store.seq + 1, timestamp: new Date().toISOString(), type, data });
    await store.appendEvent(event); await send(event);
  };
  const acknowledge = async () => {
    for (const record of store.unacknowledgedRecords()) await emit('record_committed', record);
    for (const page of store.unreportedPages()) await emit('page_result', page);
  };
  let budget: TimeBudget | undefined;
  const onRequest = () => { budget?.check(); store.networkRequest(); };
  const paceState = { get: (origin: string) => store.paceAt(origin), set: (origin: string, value: number) => store.setPace(origin, value) };
  const httpSession = new SessionStore();
  let backend: InstanceType<typeof ImpitBackend> | undefined;
  const policy = new ImpitBackend({ ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] }, undefined, onRequest, paceState);
  const browsers = new Map<BackendName, BrowserBackend>();
  const order: BackendName[] = source.mode === 'auto' ? source.allowed_backends : [source.mode === 'http' ? 'impit' : source.mode === 'browser' ? 'chromium' : 'camoufox'];
  const closeBackends = async () => {
    const results = await Promise.allSettled([backend?.close(), policy.close(), httpSession.close(), ...[...browsers.values()].map(b => b.close())]);
    const rejected = results.find(r => r.status === 'rejected'); if (rejected?.status === 'rejected') throw rejected.reason;
  };
  let crawler: InstanceType<typeof BasicCrawler> | undefined;
  let storage: InstanceType<typeof FileSystemStorageBackend> | undefined;
  let fatal: CollectorError | undefined;
  let pausedReason: string | undefined;
  let signal = callerSignal;
  const stop = () => { if (crawler?.running) crawler.stop(); };
  try {
    if (!resumed) {
      await store.initialize(options.data_dir, config);
      await emit('run_started', { config_hash, source_id: source.source_id, source_version: source.source_version,
        adapter_version: 's4.3.6', source_adapter: config.source_adapter, hash_algorithm: 'sha256', normalization_version: 'sorted-json-v1', versions: versions(), lifecycle_state: 'running', status: null });
    } else if (Date.now() < store.notBefore) pausedReason = 'rate_limited';
    else {
      await emit('run_resumed', { config_hash, epoch: store.epoch, previous_state: store.inspect().lifecycle_state, elapsed_ms: store.elapsed });
      await acknowledge();
    }
    try {
      checkAbort(callerSignal);
      if (!pausedReason && store.pending(source.limits.max_pages).length) {
        budget = new TimeBudget(store, source.limits.run_timeout_ms);
        signal = AbortSignal.any([callerSignal, budget.control.signal]);
        if (order.includes('impit')) {
          await httpSession.open(options.data_dir, source, 'impit', versions().impit!);
          const jar = httpSession.state.cookies ? await CookieJar.deserialize(httpSession.state.cookies as string) : new CookieJar();
          backend = new ImpitBackend(source, jar, onRequest, paceState); await backend.start();
        }
        await policy.start();
        storage = new FileSystemStorageBackend({ localDataDirectory: store.crawlerDirectory, logger: new SilentLogger() });
        crawler = new BasicCrawler({ id: store.run_id, storageBackend: storage, logger: new SilentLogger(),
          configuration: new Configuration({ purgeOnStart: false, persistStorage: true, storageDir: store.crawlerDirectory,
            memoryMbytes: 256, internalTimeoutMillis: source.limits.run_timeout_ms + 30000 }),
          minConcurrency: 1, maxConcurrency: 1, maxRequestRetries: 0, respectRobotsTxtFile: false,
          requestHandlerTimeoutSecs: source.limits.run_timeout_ms / 1000 + 30,
          requestHandler: async ({ request: item }) => {
            let job = store.job(item.uniqueKey); if (job.status !== 'pending') return;
            const result: PageResult = { request_id: job.id, url: job.url, final_url: null, backend: job.backend ?? order[0]!,
              attempt_count: job.attempts, http_status: null, page_status: 'failed', validation: 'not_run', record_count: 0, depth: job.depth, discovery: emptyDiscovery(), error: null };
            let records: ReturnType<typeof extract> = [];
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
                result.attempt_count = job.attempts + 1; result.backend = selected; result.final_url = null; result.http_status = null;
                await emit('attempt_started', { request_id: job.id, backend: selected, attempt_count: result.attempt_count });
                const started = Date.now();
                try {
                  checkAbort(signal);
                  let page;
                  if (selected === 'impit') {
                    page = await backend!.fetch(job.url, signal);
                    httpSession.state.cookies = await backend!.cookieJar.serialize(); await httpSession.save();
                  } else {
                    let browser = browsers.get(selected);
                    if (!browser) {
                      browser = new BrowserBackend(source, await browserFiles(options.browser_manifest, selected), policy, options.data_dir, onRequest);
                      browsers.set(selected, browser);
                    }
                    page = await browser.fetch(job.url, signal);
                  }
                  result.final_url = page.url; result.http_status = page.status;
                  const error = statusError(page); if (error) throw error;
                  const parsed = adapter ? await parsePlugin(page, source, adapter, signal) : null;
                  checkAbort(signal); budget!.check();
                  records = parsed ? makeRecords(page.url, source, store.run_id, parsed.records.map(r=>r.payload), parsed.records.map(r=>r.id)) : extract(page, source, store.run_id);
                  const discovered = parsed ? discoverPlugin(page, source, parsed.links) : discover(page, source);
                  await emit('attempt_result', { request_id: job.id, backend: selected, attempt_count: result.attempt_count,
                    duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'valid', error: null, not_before: null });
                  result.page_status = 'success'; result.validation = records.length ? 'valid' : 'valid_empty'; result.record_count = records.length;
                  // Page completion and all its records are one durable transaction.
                  const added = await store.commitPage(result, records, discovered);
                  try {
                    const eligible = added.filter(job => job.position < source.limits.max_pages);
                    if (eligible.length) await (await crawler!.addRequests(eligible.map(job => ({ url: job.url, uniqueKey: job.id })))).waitForAllRequestsToBeAdded;
                  } catch { throw new CollectorError('STORAGE_ERROR', 'scheduler', 'Discovered work is journaled but could not be added to the active queue; resume this run.'); }
                  await acknowledge(); return;
                } catch (error) {
                  const failure = safeError(error);
                  if (['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) throw failure;
                  const observed = browsers.get(selected)?.last_page;
                  if (observed) { result.final_url = observed.url; result.http_status = observed.status; }
                  const info = failure.toJSON(result.attempt_count, selected);
                  const delay = failure.code === 'RATE_LIMITED' ? failure.retry_after_ms ?? 60000 :
                    source.limits.retry_transient_errors && transient(info) ? Math.min(source.limits.max_retry_delay_ms, source.limits.retry_base_ms * 2 ** (result.attempt_count - 1)) : null;
                  await emit('attempt_result', { request_id: job.id, backend: selected, attempt_count: result.attempt_count,
                    duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'failed', error: info,
                    not_before: delay === null ? null : new Date(Math.min(8.64e15, Date.now() + delay)).toISOString() });
                  if (failure.code === 'RATE_LIMITED') { pausedReason = 'rate_limited'; stop(); return; }
                  if (signal.aborted) throw abortError(signal);
                  // nextBackend makes the retry/escalation decision from the durable result.
                }
              }
            } catch (error) {
              const failure = safeError(error);
              if (['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) { fatal = failure; throw new CriticalError('Collector could not commit this page.'); }
              if (['PAUSED', 'CANCELLED'].includes(failure.code)) { fatal = failure; stop(); return; }
              result.error = failure.toJSON(result.attempt_count, result.backend);
              result.validation = ['CONTENT_INVALID', 'PARSE_ERROR', 'BLOCKED', 'HUMAN_REQUIRED'].includes(failure.code) ? 'invalid' : 'not_run';
              try { await store.commitPage(result, []); await acknowledge(); }
              catch (error) {
                // Failure results need the same durability as successful pages.
                // Preserve the storage fault before Crawlee handles this callback.
                fatal = safeError(error); throw new CriticalError('Collector could not commit the failed page.');
              }
              if (signal.aborted || store.inspect().counts.attempts >= source.limits.max_total_attempts) stop();
            }
          },
          failedRequestHandler: async () => { fatal ??= new CollectorError('INTERNAL_ERROR', 'scheduler', 'The scheduler failed to process a request.'); stop(); },
        });
        signal.addEventListener('abort', stop, { once: true }); checkAbort(signal);
        await crawler.run(store.pending(source.limits.max_pages).map(job => ({ url: job.url, uniqueKey: job.id })));
      }
    } catch (error) { fatal ??= signal.aborted ? abortError(signal) : safeError(error); }
    finally { signal.removeEventListener('abort', stop); await finalize([() => crawler?.destroy(), () => storage?.teardown()]); }
    if (fatal?.code === 'STORAGE_ERROR') throw fatal;
    await closeBackends(); budget?.finish();
    const refreshStop = () => {
      // Storage failures remain recoverable errors, even if cancellation also
      // arrives. Cancellation may supersede an earlier pause before commit.
      const budgetStop = budget?.control.signal.aborted ? abortError(budget.control.signal) : undefined;
      if (budgetStop?.code === 'STORAGE_ERROR') throw budgetStop;
      const stopped = signal.aborted ? abortError(signal) : undefined;
      if (stopped?.code === 'STORAGE_ERROR') throw stopped;
      if (options.signal?.aborted) {
        if (fatal?.code !== 'CANCELLED') fatal = new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.');
      } else if (stopped) fatal = stopped;
    };
    refreshStop();
    const current = store.inspect();
    if (fatal && !['PAUSED', 'CANCELLED'].includes(fatal.code) && !current.errors[fatal.code]) {
      current.errors[fatal.code] = 1; await emit('warning', fatal.toJSON());
    }
    while (true) {
      refreshStop(); const observedStop: CollectorError['code'] | undefined = fatal?.code;
      if (fatal?.code === 'PAUSED') pausedReason = 'caller_paused';
      const cancelled = fatal?.code === 'CANCELLED';
      const paused = !cancelled && !!pausedReason;
      const discoveryStop = current.discovery.pagination_rejected ? 'pagination_target_rejected' : current.discovery.pagination_loops ? 'pagination_loop' : current.discovery.queue_limited ? 'max_queued_urls' :
        current.discovery.depth_limited ? 'max_depth' : current.discovery.link_limited ? 'max_links_per_page' : null;
      const attemptsCapped = !paused && !cancelled && current.counts.pending_pages > 0 && current.counts.attempts >= source.limits.max_total_attempts;
      const capped = attemptsCapped || !!current.errors.BUDGET_EXCEEDED || current.counts.unique_pages > source.limits.max_pages || !!discoveryStop;
      const incomplete = current.counts.failed_pages > 0 || current.counts.pending_pages > 0 || !!fatal || capped;
      const status = cancelled ? 'cancelled' : !incomplete ? 'success' : current.counts.succeeded_pages > 0 ? 'partial' : 'failed';
      const summary = { ...current, seq: store.seq + 1,
        lifecycle_state: paused ? 'paused' : cancelled ? 'cancelled' : status === 'failed' ? 'failed' : 'completed', status: paused ? null : status,
        coverage: capped ? 'capped' : incomplete ? 'unknown' : 'complete', resumable: paused,
        stop_reason: paused ? pausedReason! : cancelled ? 'caller_cancelled' : current.counts.unique_pages > source.limits.max_pages ? 'max_pages' : store.elapsed >= source.limits.run_timeout_ms ? 'run_timeout' : attemptsCapped ? 'max_total_attempts' : discoveryStop ?? (capped ? 'page_budget' : fatal ? fatal.code : current.counts.failed_pages ? 'page_failures' : 'queue_exhausted'),
        finished_at: paused ? null : new Date().toISOString() };
      await store.snapshot('state.json', summary);
      refreshStop();
      // Snapshot I/O may admit a late stop. Rewrite the derived snapshot before
      // the final journal transaction; never revise an already committed event.
      if (fatal?.code !== observedStop) continue;
      await emit(paused ? 'run_paused' : 'run_finished', summary); break;
    }
  } finally { await finalize([closeBackends, () => budget?.finish(), () => store.close()]); }
}
