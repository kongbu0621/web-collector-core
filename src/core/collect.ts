import { admission, type Admission, type WaitKind } from './admission.js';
import { retainEvidence } from '../storage/evidence.js';
import { resolveCredential, rejectReflection } from '../config/credentials.js';
import { addAbortListener } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig, validateRequest, checkedUrl } from '../config/index.js';
import { type CollectEvent, type PageResult, type SourceConfig, type BackendName, type ErrorInfo } from '../contracts/schemas.js';
import { CollectorError, safeError, abortError, checkAbort } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import { discover, discoverPlugin, emptyDiscovery, type DiscoveryBatch } from '../adapters/discover.js';
import { parsePlugin } from '../adapters/plugin.js';
import { resolveAdapter, type AdapterRegistry } from '../adapters/registry.js';
import { makeRecords } from '../adapters/records.js';
import { explicitFields } from '../contracts/data-fields.js';
import { extract } from '../adapters/extract.js';
import { RunStore, type Job, type FrozenRun } from '../storage/run-store.js';
import { browserRuntime, runtimeAvailability, versions } from './capabilities.js';
import { browserFiles, readBrowserLock, type BrowserFiles } from '../backends/browser-files.js';
import { checkBrowserMode } from '../backends/browser-launch.js';
import type { BrowserBackend } from '../backends/browser.js';
import { SessionStore } from '../storage/session-store.js';
import { Channel, ConsumerClosed } from './channel.js';
import { ResultCommit } from './result-commit.js';
import { TimeBudget } from './time-budget.js';
import { OperationGroup } from './lifecycle.js';
import { ResourceScope } from './resource-scope.js';
import { decideCleanup } from './cleanup-decision.js';
import { attemptBackend, backendOrder, decideRun, decideOperationFailure, failedValidation, usesRetryBackoff } from './run-decision.js';

export interface ResumeOptions { credential_manifest?: string; data_dir: string; source?: unknown; signal?: AbortSignal; pause_signal?: AbortSignal; browser_manifest?: string; adapter_registry?: AdapterRegistry }
export interface CollectOptions extends ResumeOptions { source: unknown }
export function validateSignals(options: ResumeOptions): void {
  for (const signal of [options.signal, options.pause_signal]) {
    if (signal !== undefined && !(signal instanceof AbortSignal))
      throw new CollectorError('CONFIG_INVALID', 'config', 'signal and pause_signal must be AbortSignal instances.');
  }
}
const runFields = explicitFields('source', 'data_dir', 'credential_manifest', 'browser_manifest', 'adapter_registry',
  'signal', 'pause_signal', admission);
function validateRunOptions<T extends ResumeOptions>(input: T): T {
  const options = runFields(input);
  if (!options)
    throw new CollectorError('CONFIG_INVALID', 'config', 'Invalid run options. Put single-source budgets in source.limits.');
  validateSignals(options);
  return options;
}
const runtimeVersion = 's54.2';
// Share the exact binding inputs across preflight, run_started and backend
// initialization. A later resume takes its own snapshot before comparing it.
async function runtimeSnapshot(useBrowser: boolean) {
  // Keep the original HTTP-only v4 binding on every platform.
  const browser_lock = await readBrowserLock(useBrowser);
  const installed = versions();
  return { browser_lock, installed, binding: hash({ adapter: runtimeVersion, versions: installed, browser_lock }) };
}
type RuntimeSnapshot = Awaited<ReturnType<typeof runtimeSnapshot>>;
async function selectBrowser(source: SourceConfig, backend: 'chromium' | 'camoufox', runtime: RuntimeSnapshot, manifest?: string) {
  const files = await browserFiles(manifest, backend, runtime.browser_lock);
  checkBrowserMode(files, source.browser.headless, 'browser_preflight');
  return files;
}
async function requireBrowserBackend(files: BrowserFiles) {
  const runtime = await browserRuntime(files.backend);
  if (!runtime.BrowserBackend) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_preflight', runtime.reason);
  // Dependency imports can outlive the installation checked above.
  try { files.recheck?.(); }
  catch { throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_preflight', 'Browser installation changed during preflight.'); }
  return runtime.BrowserBackend;
}
async function preflight(source: SourceConfig, runtime: RuntimeSnapshot, manifest?: string): Promise<void> {
  // Only explicit modes require a browser before opening the run. Auto
  // checks each build when selected and can still try its next backend.
  const files = source.mode === 'browser' || source.mode === 'stealth'
    ? await selectBrowser(source, source.mode === 'browser' ? 'chromium' : 'camoufox', runtime, manifest) : undefined;
  const { check } = await runtimeAvailability();
  const requireRuntime = () => {
    const { prerequisite } = check();
    if (prerequisite !== null) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', prerequisite);
  };
  requireRuntime();
  if (files) {
    await requireBrowserBackend(files);
    requireRuntime();
  }
}
export async function* collect(input: unknown, options: CollectOptions): AsyncGenerator<CollectEvent> {
  options = validateRunOptions(options);
  const source = validateConfig(options.source);
  const adapter = resolveAdapter(source, options.adapter_registry);
  const raw = validateRequest(input === undefined && adapter?.seed_urls.length ? {schema_version:'4',source_id:source.source_id,seed_urls:adapter.seed_urls} : input, source);
  const request = { ...raw, seed_urls: raw.seed_urls.map(url => checkedUrl(url, source).href) };
  const runtime = await runtimeSnapshot(source.mode !== 'http' && !!options.browser_manifest);
  await preflight(source, runtime, options.browser_manifest);
  const source_adapter = adapter?.binding ?? null;
  const config = { source, request, source_adapter, config_hash: hash({ source, request, source_adapter }), binding: runtime.binding };
  const owner = new ResourceScope();
  const store = owner.own('run-store', new RunStore(), store => store.close());
  let primary: unknown;
  try { yield* stream(store, config, runtime, options, false); }
  catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
export async function* resume(runId: string, options: ResumeOptions): AsyncGenerator<CollectEvent> {
  options = validateRunOptions(options);
  // Bind a supplied policy before reopening the journal. The caller may reuse
  // the original source object while we wait for the lock or read the log.
  const suppliedHash = options.source === undefined ? undefined : hash(validateConfig(options.source));
  const owner = new ResourceScope();
  const store = owner.own('run-store', new RunStore(runId), store => store.close());
  let primary: unknown;
  try {
    const config = await store.reopen(options.data_dir);
    const runtime = await runtimeSnapshot(config.source.mode !== 'http' && !!options.browser_manifest);
    if (config.binding !== runtime.binding)
      throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'The frozen runtime, dependencies or browser lock changed.');
    const source = validateConfig(config.source); const request = validateRequest(config.request, source);
    let source_adapter;
    try {source_adapter = resolveAdapter(source, options.adapter_registry)?.binding ?? null;}
    catch {throw new CollectorError('RESUME_INCOMPATIBLE','recovery','The frozen adapter is not explicitly registered.');}
    if (hash(source_adapter) !== hash(config.source_adapter ?? null) || config.config_hash !== hash({ source, request, source_adapter }) ||
      (suppliedHash !== undefined && suppliedHash !== hash(source)))
      throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'Frozen configuration, adapter, dependency or browser lock changed.');
    await preflight(source, runtime, options.browser_manifest);
    await store.repairOutputs();
    yield* stream(store, config, runtime, options, true);
  } catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
async function* stream(store: RunStore, config: FrozenRun, runtime: RuntimeSnapshot, options: ResumeOptions, resumed: boolean): AsyncGenerator<CollectEvent> {
  const owner = new ResourceScope();
  const control = new AbortController();
  const cancel = () => control.abort(new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.'));
  const pause = () => control.abort(new CollectorError('PAUSED', 'runtime', 'The caller paused this run.'));
  owner.defer('stop-producer', cancel, 0);
  owner.defer('cancel-listener', () => options.signal?.removeEventListener('abort', cancel), 20);
  owner.defer('pause-listener', () => options.pause_signal?.removeEventListener('abort', pause), 20);
  let primary: unknown;
  try {
    // Another user of a shared signal can stop event propagation. Observe
    // the abort anyway, keeping the pre-registered removals for partial setup.
    if (options.signal && !options.signal.aborted) addAbortListener(options.signal, cancel);
    if (options.pause_signal && !options.pause_signal.aborted) addAbortListener(options.pause_signal, pause);
    if (options.signal?.aborted) cancel(); else if (options.pause_signal?.aborted) pause();
    const channel = owner.own('channel', new Channel<CollectEvent>(), channel => channel.close(), 0);
    const work = run(store, config, runtime, options, resumed, control.signal, (event, receipt) => channel.put(event, receipt))
      .then(() => channel.finish(), error => {
        const failure = safeError(error);
        channel.finish(failure);
        return failure;
      });
    owner.defer('producer-join', async () => {
      // There is no next() after return(). Only the channel's own close is
      // expected here. A failed producer or release still belongs to the caller.
      const failure = await work;
      if (failure && primary !== failure && !(failure instanceof ConsumerClosed)) throw failure;
    }, 10);
    while (true) { const item = await channel.next(); if (item.done) break; yield item.value; }
  }
  catch (error) { primary = safeError(error); }
  finally { const failure = decideCleanup(primary, await owner.close()); if (failure) throw failure; }
}
function fromInfo(error: ErrorInfo): CollectorError { return new CollectorError(error.code, error.stage, error.message, error.retryable, error.retry_after_ms); }
function nextBackend(job: Job, source: SourceConfig): BackendName {
  const error = job.last_attempt?.data.error;
  const selected = attemptBackend(source, job.backend, error);
  if (!selected) throw fromInfo(error!);
  return selected;
}
async function run(store: RunStore, config: FrozenRun, runtime: RuntimeSnapshot, options: ResumeOptions, resumed: boolean, callerSignal: AbortSignal,
  send: (event: CollectEvent, receipt: { accepted: boolean }) => Promise<void>): Promise<void> {
  const { source, config_hash } = config;
  const adapter = resolveAdapter(source, options.adapter_registry);
  if (hash(adapter?.binding ?? null) !== hash(config.source_adapter)) throw new CollectorError('RESUME_INCOMPATIBLE','adapter_registry','The selected adapter changed during preflight.');
  const credential = await resolveCredential(source, config.request, options.credential_manifest);
  // Keep the public SDK import usable for doctor even on a partial install.
  const { Configuration, CriticalError } = await import('@crawlee/core');
  const { openScheduler, SchedulerServices, SilentLogger } = await import('./crawler-services.js');
  const { BasicCrawler } = await import('@crawlee/basic');
  const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
  const { ImpitBackend, statusError } = await import('../backends/impit.js');
  const commits = new ResultCommit(store, send);
  const { emit } = commits;
  // A pause or cancellation can race a failed send to a live reader. Only
  // the channel's own rejection during iterator return is expected.
  const closedByCaller = (error: unknown) => error instanceof ConsumerClosed && callerSignal.aborted;
  const owner = new ResourceScope();
  const scheduler = owner.child('scheduler', new ResourceScope(), 0);
  const backends = owner.child('backends', new ResourceScope(), 10);
  const timing = owner.child('budget', new ResourceScope(), 20);
  let primary: unknown;
  let budget: TimeBudget | undefined;
  const pool = (options as ResumeOptions & { [admission]?: Admission })[admission];
  const hosts = [...new Set([...source.allowed_hosts, ...source.resource_hosts])];
  // A permit reserves one attempt, which may spend time in robots, pacing,
  // cookies or a redirect before its next network dispatch.
  let attemptDeadline: number | undefined;
  const deadline = (delay: number) => Math.min(Date.parse('9999-12-31T23:59:59.999Z'), Date.now() + delay);
  const limited = (retryAfterMs: number | null) => {
    attemptDeadline = Math.max(attemptDeadline ?? 0, deadline(retryAfterMs ?? 60000));
    pool?.limited(hosts, attemptDeadline);
    commits.deferUntil(attemptDeadline);
  };
  const checkCooldown = () => {
    if (!pool) return;
    const until = pool.cooldownUntil(hosts), now = Date.now();
    if (until <= now) return;
    attemptDeadline = until;
    commits.deferUntil(until);
    throw new CollectorError('RATE_LIMITED', 'batch', 'Another source is cooling down.', true, until - now);
  };
  const wait = async (ms: number, signal: AbortSignal, kind: WaitKind = 'pace') => {
    if (pool) {
      await pool.wait(hosts, ms, signal, kind);
      checkCooldown();
    } else {
      try { await sleep(ms, undefined, { signal }); } catch { throw abortError(signal); }
    }
  };
  const onRequest = (checkTransport?: () => void) => {
    budget?.check();
    checkCooldown();
    store.admitNetworkRequest(() => {
      checkAbort(signal);
      budget?.checkDeadline();
      checkTransport?.();
    });
  };
  const paceState = {
    limited, checkCooldown, wait,
    get: (origin: string) => Math.max(pool?.seen(origin) ?? 0, store.paceAt(origin)),
    set: (origin: string, value: number) => { pool?.mark(origin, value); store.setPace(origin, value); },
    // Committing the counter can consume the interval. Peers use the pool,
    // but a resumed run has only its own journal, including for Crawl-delay.
    dispatched: (origin: string, value: number, reservedAt: number) => {
      pool?.mark(origin, value);
      if (value > reservedAt && (source.limits.min_interval_ms > 0 || source.respect_robots_txt))
        store.setPace(origin, value);
    },
    // A fresh backend still owes the previous interval before it can
    // refetch robots.txt. Keep this policy local to the run and origin.
    interval: (origin: string) => Math.max(pool?.interval(origin) ?? 0,
      source.respect_robots_txt ? store.crawlDelay(origin) : 0),
    setCrawlDelay: (origin: string, ms: number) => store.setCrawlDelay(origin, ms),
  };
  const httpSession = backends.own('http-session', new SessionStore(), session => session.close(), 30);
  let sessionStatus: number | undefined;
  let backend: InstanceType<typeof ImpitBackend> | undefined;
  const policy = backends.own('policy', new ImpitBackend({ ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] }, undefined, onRequest, paceState), backend => backend.close(), 20);
  const browsers = new Map<BackendName, BrowserBackend>();
  const order = backendOrder(source);
  let crawler: import('@crawlee/basic').BasicCrawler | undefined;
  let fatal: CollectorError | undefined;
  let pausedReason: string | undefined;
  let started = false;
  let signal = callerSignal;
  const stop = () => { if (crawler?.running) crawler.stop(); };
  // Crawlee can replace a handler exception with a generic scheduler error.
  // Keep its original classification even outside the backend attempt loop.
  const failHandler = (failure: CollectorError): never => {
    fatal = failure;
    throw new CriticalError('Collector could not commit this page.');
  };
  try {
    if (!resumed) {
      if (pool) await pool.initialize(() => store.initialize(options.data_dir, config));
      else await store.initialize(options.data_dir, config);
    }
    if (!resumed || store.seq === 0) {
      await emit('run_started', { config_hash, source_id: source.source_id, source_version: source.source_version,
        adapter_version: runtimeVersion, source_adapter: config.source_adapter, hash_algorithm: 'sha256', normalization_version: 'sorted-json-v1', versions: { ...runtime.installed }, lifecycle_state: 'running', status: null });
    } else if (Date.now() < store.notBefore) pausedReason = 'rate_limited';
    else {
      await emit('run_resumed', { config_hash, epoch: store.epoch, previous_state: store.inspect().lifecycle_state, elapsed_ms: store.elapsed });
      // return() stops the producer before closing the channel. End replay
      // at the first unreceived event, then sample that stop before any work.
      try { await commits.acknowledge(); }
      catch (error) { if (!closedByCaller(error)) throw error; }
    }
    started = true;
    try {
      checkAbort(callerSignal);
      // A fresh queue entry cannot become a failed page without an attempt.
      // An interrupted job may still need its durable outcome committed even
      // when the last attempt consumed the entire budget.
      const pending = pausedReason ? [] : store.pending(source.limits.max_pages);
      const runnable = pending.length > 0 && (store.attempts < source.limits.max_total_attempts ||
        pending.some(job => job.attempts > 0));
      // An exhausted budget stops new work. With an empty queue, only a
      // proven timeout survives recovery, never rounding or a reservation.
      // Latch it like the live timer so a later pause cannot supersede it.
      if (!pausedReason && (store.recoveredTimeout || (runnable && store.elapsed >= source.limits.run_timeout_ms))) {
        signal = AbortSignal.abort(TimeBudget.timeout());
        // No live timer will settle this epoch. Preserve the decision even
        // when a previous page error suppresses the runtime warning.
        store.setElapsed(source.limits.run_timeout_ms, true);
      } else if (runnable) {
        new TimeBudget(store, source.limits.run_timeout_ms, timer => {
          budget = timing.own('timer', timer, active => active.finish(signal));
          signal = AbortSignal.any([callerSignal, timer.control.signal]);
        });
        // A stop can arrive during an acquisition. Synchronous startup work
        // can also consume the deadline before its timer gets a turn.
        const checkStartup = () => { checkAbort(signal); budget!.checkDeadline(); };
        checkStartup();
        if (order.includes('impit')) {
          await httpSession.open(store.dataDirectory, source, 'impit', runtime.installed.impit!);
          checkStartup();
          const jar = await httpSession.restoreHttpCookies();
          checkStartup();
          backend = backends.own('http', new ImpitBackend(source, jar, onRequest, paceState, credential,
            status => { sessionStatus = status; }), backend => backend.close(), 10);
          await backend.start();
          checkStartup();
        }
        await policy.start();
        checkStartup();
        const storage = scheduler.own('storage', new FileSystemStorageBackend({ localDataDirectory: store.crawlerDirectory, logger: new SilentLogger() }), storage => storage.teardown(), 20);
        const configuration = new Configuration({ purgeOnStart: false, persistStorage: true, storageDir: store.crawlerDirectory,
          memoryMbytes: 256, internalTimeoutMillis: source.limits.run_timeout_ms + 30000 });
        const services = new SchedulerServices(configuration, storage, new SilentLogger());
        const handlers = new OperationGroup();
        crawler = await openScheduler(services, scheduler, checkStartup, requestManager => new BasicCrawler({
          id: store.run_id, requestManager,
          minConcurrency: 1, maxConcurrency: 1, maxRequestRetries: 0, respectRobotsTxtFile: false,
          requestHandlerTimeoutSecs: source.limits.run_timeout_ms / 1000 + 30,
          requestHandler: ({ request: item }) => handlers.run(async () => {
            let job: Job;
            try {
              job = store.job(item.uniqueKey);
              if (job.status !== 'pending') return;
              if (!job.attempts && store.attempts >= source.limits.max_total_attempts) {
                stop(); return;
              }
            } catch (error) { return failHandler(safeError(error)); }
            const result: PageResult = { request_id: job.id, url: job.url, final_url: null, backend: job.backend ?? order[0]!,
              attempt_count: job.attempts, http_status: null, page_status: 'failed', validation: 'not_run', record_count: 0, depth: job.depth, discovery: emptyDiscovery(), error: null };
            let records: ReturnType<typeof extract> = [];
            let batch: DiscoveryBatch | undefined;
            try {
              while (true) {
                checkAbort(signal); budget!.check(); job = store.jobForAttempt(job.id, source);
                const selected = nextBackend(job, source);
                if (job.attempts >= source.limits.max_attempts_per_request || store.attempts >= source.limits.max_total_attempts)
                  throw new CollectorError('BUDGET_EXCEEDED', 'strategy', 'Cumulative backend attempt budget reached.');
                const notBefore = job.last_attempt?.data.not_before;
                // Preserve the durable retry deadline for recovery. If no
                // attempt remains in this batch, let acquire settle it now.
                const due = notBefore ? Date.parse(notBefore) : 0;
                while (!pool?.exhausted && due > Date.now())
                  await wait(Math.min(due - Date.now(), 2147483647), signal, 'retry');
                checkAbort(signal); budget!.check();
                const release = pool ? await pool.acquire(hosts, signal) : undefined;
                try {
                  checkAbort(signal);
                  // The writer can defer admission. Recheck the stop at the
                  // transaction and charge the batch only after SQLite COMMIT.
                  const attempt_count = job.attempts + 1;
                  await emit('attempt_started', { request_id: job.id, backend: selected, attempt_count }, () => {
                    checkAbort(signal); budget!.check();
                    // A peer may have received 429 after the grant but before
                    // this write. The uncommitted permit can still be returned.
                    checkCooldown();
                    return true;
                  }, release?.commit, job.last_attempt);
                  attemptDeadline = undefined;
                  result.attempt_count = attempt_count; result.backend = selected; result.final_url = null; result.http_status = null;
                  const started = performance.now();
                  // A caller stop can arrive during cleanup or while the writer
                  // is queued. Keep a budget fault that won the race unchanged.
                  const admitResult = () => !callerSignal.aborted || signal.reason !== callerSignal.reason;
                  // A committed 429 ends dispatch even if the reader leaves
                  // before receiving it. A rejected write must not set a pause.
                  const attemptResult = (error: ErrorInfo | null, until: number | null, admit?: () => boolean) =>
                    emit('attempt_result', { request_id: job.id, backend: selected, attempt_count,
                      duration_ms: Math.floor(performance.now() - started), browser_version: browsers.get(selected)?.running_version ?? null,
                      outcome: error ? 'failed' : 'valid', error, not_before: until === null ? null : new Date(until).toISOString() },
                    admit, error?.code === 'RATE_LIMITED' ? () => { pausedReason = 'rate_limited'; } : undefined);
                  try {
                    checkAbort(signal);
                    let page;
                    if (selected === 'impit') {
                      // An expiry or refresh on a redirect or a rejected body
                      // already changed the jar. Keep the next run consistent.
                      sessionStatus = undefined;
                      const client = backend!;
                      let fetchFailure: CollectorError | undefined;
                      try { page = await client.fetch(job.url, signal); }
                      catch (error) { fetchFailure = safeError(error); throw fetchFailure; }
                      finally {
                        if (page || sessionStatus !== undefined) {
                          // Preserve a failed journal write across session cleanup.
                          // Disk and in-memory cleanup must both be attempted.
                          const updates = new ResourceScope();
                          if (source.session_clear_on_auth_failure && (page?.status ?? sessionStatus) === 401) {
                            updates.defer('invalidate', () => httpSession.invalidate());
                            updates.defer('clear', () => client.cookieJar.removeAllCookies());
                          } else updates.defer('save', () => httpSession.saveHttpCookies(client.cookieJar));
                          const failures = await updates.close();
                          if (failures.length) throw decideCleanup(fetchFailure, failures)!;
                        }
                      }
                    } else {
                      let browser = browsers.get(selected);
                      if (!browser) {
                        const files = await selectBrowser(source, selected, runtime, options.browser_manifest);
                        const BrowserBackend = await requireBrowserBackend(files);
                        browser = backends.own(selected, new BrowserBackend(source, files, policy, store.dataDirectory, onRequest, limited), browser => browser.close(), 10);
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
                    if (!await attemptResult(null, null, admitResult)) throw abortError(signal);
                    result.page_status = 'success'; result.validation = records.length ? 'valid' : 'valid_empty'; result.record_count = records.length;
                    batch = discovered;
                    break;
                  } catch (error) {
                    const failure = safeError(error);
                    if (commits.deliveryFailure || ['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) throw failure;
                    const observed = browsers.get(selected)?.last_page;
                    if (observed) { result.final_url = observed.url; result.http_status = observed.status; }
                    const info = failure.toJSON(result.attempt_count, selected);
                    // Reuse the deadline observed at the response, even when
                    // session persistence or page teardown delayed this event.
                    if (failure.code === 'RATE_LIMITED' && attemptDeadline === undefined) limited(failure.retry_after_ms);
                    const until = failure.code === 'RATE_LIMITED' ? attemptDeadline! :
                      usesRetryBackoff(source, info)
                        ? deadline(Math.min(source.limits.max_retry_delay_ms, source.limits.retry_base_ms * 2 ** (result.attempt_count - 1))) : null;
                    if (!admitResult() || !await attemptResult(info, until, admitResult)) {
                      // nextBackend reads this durable result on explicit resume.
                      const stopped = abortError(signal);
                      await attemptResult(stopped.toJSON(attempt_count, selected), null);
                      throw stopped;
                    }
                    if (failure.code === 'RATE_LIMITED') { stop(); return; }
                    if (signal.aborted) throw abortError(signal);
                    // nextBackend makes the retry/escalation decision from the durable result.
                  }
                } finally { release?.(); }
              }
            } catch (error) {
              const failure = safeError(error);
              if (commits.deliveryFailure || ['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(failure.code)) return failHandler(failure);
              if (['PAUSED', 'CANCELLED'].includes(failure.code)) { fatal = failure; stop(); return; }
              if (failure.code === 'BUDGET_EXCEEDED' && (failure.stage === 'batch' ||
                  (failure.stage === 'runtime' && result.attempt_count === 0))) {
                // A deadline can expire while queued for the first permit.
                // Report the run limit without inventing a page outcome.
                fatal = failure; stop(); return;
              }
              if (failure.code === 'RATE_LIMITED' && failure.stage === 'batch') {
                // A rejected acquire has no attempt yet. A deadline caught
                // at admission or during backoff has already been persisted.
                const until = pool?.cooldownUntil(hosts) ?? 0;
                if (until > (attemptDeadline ?? 0)) {
                  try { commits.deferUntil(until); }
                  catch (error) { return failHandler(safeError(error)); }
                }
                pausedReason = 'rate_limited';
                stop(); return;
              }
              result.error = failure.toJSON(result.attempt_count, result.backend);
              result.validation = failedValidation(failure.code);
              records = [];
            }
            // No commit, schedule or delivery error can re-enter the attempt loop.
            try {
              await commits.page(result, records, batch, async added => {
                // Discovery is already durable. Once stopped, leave new jobs
                // for a possible resume instead of writing to a closing queue.
                if (signal.aborted) return;
                const eligible = added.filter(job => job.position < source.limits.max_pages);
                if (!eligible.length) return;
                try {
                  await (await crawler!.addRequests(eligible.map(job => ({ url: job.url, uniqueKey: job.id })))).waitForAllRequestsToBeAdded;
                } catch { throw new CollectorError('STORAGE_ERROR', 'scheduler', 'Discovered work is journaled but could not be added to the active queue; resume this run.'); }
              }, signal.aborted ? abortError(signal) : undefined);
              if (signal.aborted || store.attempts >= source.limits.max_total_attempts) stop();
            } catch (error) { return failHandler(safeError(error)); }
          }),
          failedRequestHandler: async () => { fatal ??= new CollectorError('INTERNAL_ERROR', 'scheduler', 'The scheduler failed to process a request.'); stop(); },
        }));
        scheduler.defer('stop-listener', () => signal.removeEventListener('abort', stop), 0);
        signal.addEventListener('abort', stop, { once: true }); checkStartup();
        try {
          await crawler.run(pending.map(job => ({ url: job.url, uniqueKey: job.id })));
        } finally {
          // Crawlee can time out while the handler is still waiting for a
          // reader. Join the real writer before teardown or a warning can
          // overtake the unconsumed event. Iterator return closes the channel.
          handlers.stop();
          await handlers.drain();
        }
      }
    } catch (error) { fatal = decideOperationFailure(fatal, safeError(error), signal.aborted ? abortError(signal) : undefined); }
    // A failed release rules out a terminal commit. The outer finally joins
    // every child and classifies its report once, after the last budget tick.
    if ((await scheduler.close()).length) return;
    const beforeCleanup = decideRun({
      phase: 'before_cleanup', primaryFailure: fatal,
      deliveryFailure: closedByCaller(commits.deliveryFailure) ? undefined : commits.deliveryFailure,
    });
    if (beforeCleanup.kind === 'error') throw beforeCleanup.error;
    if ((await owner.close()).length) return;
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
    const completion = (effectiveFailure: CollectorError | undefined) => decideRun({
      phase: 'before_commit', effectiveFailure, current, cooldownReason: pausedReason,
      limits: source.limits, elapsedMs: store.elapsed, nextSeq: store.seq + 1, finishedAt: new Date().toISOString(),
    });
    const initial = completion(initialFailure);
    // A deadline can win before the reader closes mid-page. A timeout
    // ending, unlike pause or cancellation, requires a complete P2 journal.
    // Finish only the already persisted page, before any run warning.
    if (commits.deliveryFailure instanceof ConsumerClosed && commits.currentEvent?.type === 'record_committed' &&
        initial.eventType === 'run_finished' && initial.summary.status !== 'cancelled') {
      await commits.acknowledge();
    }
    // Preserve the existing warning checkpoint. A stop admitted by later
    // snapshot I/O changes the decision, not the already journaled warning.
    if (initial.warning) {
      current.errors[initial.warning.code] = 1;
      try { await emit('warning', initial.warning.toJSON()); }
      catch (error) { if (!closedByCaller(error)) throw error; }
    }
    // A peer can extend a shared cooldown while the snapshot is being
    // written or the ending transaction is queued. Keep a sampled deadline
    // even when a later cancellation supersedes the pause.
    let cooling = !!pausedReason || initialFailure?.code === 'PAUSED';
    let until = current.not_before ? Date.parse(current.not_before) : 0;
    const sharedDeadline = () => cooling && pool ? pool.cooldownUntil(hosts) : 0;
    while (true) {
      const failure = observeStop();
      if (failure?.code === 'PAUSED') cooling = true;
      const shared = sharedDeadline();
      if (shared > until) {
        until = shared;
        commits.deferUntil(until);
        current.not_before = new Date(until).toISOString();
      }
      const decision = completion(failure);
      const stillCurrent = () => observeStop()?.code === failure?.code && sharedDeadline() <= until;
      await store.snapshot('state.json', decision.summary);
      // Only pre-commit snapshots are reconsidered. appendEvent commits SQLite
      // before derived output/delivery; a failure there must never re-decide.
      if (!stillCurrent()) continue;
      if (await emit(decision.eventType, decision.summary, stillCurrent)) break;
    }
  } catch (error) { primary = safeError(error); }
  finally {
    const failures = await owner.close();
    const operation = primary ?? fatal;
    // The interval records a failed reservation on its own signal. A caller
    // stop can mask it on the merged signal, and finish() can succeed on retry.
    const reason = budget?.control.signal.reason;
    let report = reason instanceof CollectorError && reason.code === 'STORAGE_ERROR' && reason !== operation
      ? [{ resource: 'budget/reservation', error: reason }, ...failures] : failures;
    if (primary || report.length) {
      // A 429 write can roll back, or a peer can extend the cooldown during
      // teardown. While the store is still open, try once to persist the
      // latest observed deadline. Keep the original failure and any ending.
      if (started && !commits.ending?.committed) {
        try {
          const until = Math.max(attemptDeadline ?? 0, pool?.cooldownUntil(hosts) ?? 0);
          if (until && until > store.notBefore) commits.deferUntil(until);
        } catch (error) { report = [...report, { resource: 'cooldown', error }]; }
      }
      // A batch can stop a source with next() in flight, before its channel
      // closes. Neither the caller's own stop nor a closed delivery is an
      // operation failure that should mask an independent release error.
      const exiting = operation instanceof ConsumerClosed || (callerSignal.aborted && operation === callerSignal.reason);
      throw decideCleanup(exiting && report.length ? undefined : operation, report)!;
    }
  }
}
