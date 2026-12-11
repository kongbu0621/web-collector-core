import { BaseCrawleeLogger, Configuration, CriticalError } from '@crawlee/core';
import { validateConfig, validateRequest, checkedUrl } from '../config/index.js';
import { eventSchema, type CollectEvent, type PageResult, type RunSummary, type SourceConfig, type CollectRequest, type BackendName } from '../contracts/schemas.js';
import { CollectorError, safeError, abortError, checkAbort } from '../contracts/errors.js';
import { hash } from '../contracts/hash.js';
import { extract } from '../adapters/extract.js';
import { RunStore } from '../storage/run-store.js';
import { capabilities, versions } from './capabilities.js';
import { browserFiles } from '../backends/browser-files.js';
import { BrowserBackend } from '../backends/browser.js';
import { SessionStore } from '../storage/session-store.js';
import { CookieJar } from 'tough-cookie';
import { Channel } from './channel.js';

class SilentLogger extends BaseCrawleeLogger {
  logWithLevel(): void { /* Public diagnostics come from the versioned, sanitized events. */ }
  protected createChild(): SilentLogger { return new SilentLogger(); }
}
export interface CollectOptions { source: unknown; data_dir: string; signal?: AbortSignal; browser_manifest?: string }

export async function* collect(requestInput: unknown, options: CollectOptions): AsyncGenerator<CollectEvent> {
  const source = validateConfig(options.source);
  const request = validateRequest(requestInput, source);
  if (source.mode === 'browser' || source.mode === 'stealth') await browserFiles(options.browser_manifest, source.mode === 'browser' ? 'chromium' : 'camoufox');
  const caps = await capabilities();
  if (!caps.backends.impit.available) throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', 'Node 24 and the Impit/Crawlee native dependencies are required.');
  const control = new AbortController();
  const relay = () => control.abort(new CollectorError('CANCELLED', 'runtime', 'The caller cancelled this run.'));
  options.signal?.addEventListener('abort', relay, { once: true });
  if (options.signal?.aborted) relay();
  const channel = new Channel<CollectEvent>();
  const work = run(source, request, options.data_dir, options.browser_manifest, control.signal, event => channel.put(event))
    .then(() => channel.finish(), error => channel.finish(safeError(error)));
  try {
    while (true) { const item = await channel.next(); if (item.done) break; yield item.value; }
  } finally {
    relay(); channel.close(); await work; options.signal?.removeEventListener('abort', relay);
  }
}

async function run(source: SourceConfig, request: CollectRequest, data_dir: string, browser_manifest: string | undefined, callerSignal: AbortSignal,
  send: (event: CollectEvent) => Promise<void>): Promise<void> {
  const { BasicCrawler } = await import('@crawlee/basic');
  const { FileSystemStorageBackend } = await import('@crawlee/fs-storage');
  const { ImpitBackend, statusError } = await import('../backends/impit.js');
  const store = new RunStore();
  const config_hash = hash({ source, request });
  const uniqueUrls = [...new Set(request.seed_urls.map(url => checkedUrl(url, source).href))];
  const workUrls = uniqueUrls.slice(0, source.limits.max_pages);
  const counts = { requested_pages: request.seed_urls.length, unique_pages: uniqueUrls.length, succeeded_pages: 0,
    failed_pages: 0, pending_pages: uniqueUrls.length, records: 0, attempts: 0, network_requests: 0 };
  const errors: Record<string, number> = {};
  const seenRecords = new Set<string>();
  let seq = 0;
  const emit = async (type: CollectEvent['type'], data: unknown) => {
    const event = eventSchema.parse({ schema_version: '2', run_id: store.run_id, seq: ++seq, timestamp: new Date().toISOString(), type, data });
    await store.appendEvent(event); await send(event);
  };
  const deadlineControl = new AbortController();
  const timer = setTimeout(() => deadlineControl.abort(new CollectorError('BUDGET_EXCEEDED', 'runtime', 'Run deadline reached.')), source.limits.run_timeout_ms);
  const signal = AbortSignal.any([callerSignal, deadlineControl.signal]);
  const httpSession = new SessionStore();
  let backend: InstanceType<typeof ImpitBackend> | undefined;
  const policy = new ImpitBackend({ ...source, allowed_hosts: [...new Set([...source.allowed_hosts, ...source.resource_hosts])] });
  const browsers = new Map<BackendName, BrowserBackend>();
  const order: BackendName[] = source.mode === 'auto' ? source.allowed_backends : [source.mode === 'http' ? 'impit' : source.mode === 'browser' ? 'chromium' : 'camoufox'];
  const closeBackends = async () => {
    const results = await Promise.allSettled([backend?.close(), policy.close(), httpSession.close(), ...[...browsers.values()].map(b => b.close())]);
    const rejected = results.find(r => r.status === 'rejected'); if (rejected?.status === 'rejected') throw rejected.reason;
  };
  let crawler: InstanceType<typeof BasicCrawler> | undefined;
  let storage: InstanceType<typeof FileSystemStorageBackend> | undefined;
  let fatal: CollectorError | undefined;
  let rateLimited = false;
  const stop = () => { if (crawler?.running) crawler.stop(); };
  try {
    await store.initialize(data_dir, { source, request, config_hash });
    await store.snapshot('state.json', { lifecycle_state: 'running', status: null, run_id: store.run_id });
    await emit('run_started', { config_hash, source_id: source.source_id, source_version: source.source_version,
      adapter_version: 's2.0', hash_algorithm: 'sha256', normalization_version: 'sorted-json-v1', versions: versions(), lifecycle_state: 'running', status: null });
    try {
      checkAbort(signal);
      if (order.includes('impit')) {
        await httpSession.open(data_dir, source, 'impit', versions().impit!);
        const jar = httpSession.state.cookies ? await CookieJar.deserialize(httpSession.state.cookies as string) : new CookieJar();
        backend = new ImpitBackend(source, jar); await backend.start();
      }
      await policy.start();
      storage = new FileSystemStorageBackend({ localDataDirectory: store.crawlerDirectory, logger: new SilentLogger() });
      crawler = new BasicCrawler({ id: store.run_id, storageBackend: storage, logger: new SilentLogger(),
        configuration: new Configuration({ purgeOnStart: false, persistStorage: true, storageDir: store.crawlerDirectory,
          memoryMbytes: 256, internalTimeoutMillis: source.limits.run_timeout_ms + 30000 }),
        minConcurrency: 1, maxConcurrency: 1, maxRequestRetries: 0, respectRobotsTxtFile: false,
        requestHandlerTimeoutSecs: source.limits.run_timeout_ms / 1000 + 30,
        requestHandler: async ({ request: item }) => {
          const result: PageResult = { request_id: item.uniqueKey, url: item.url, final_url: null,
            backend: order[0]!, attempt_count: 0, http_status: null, page_status: 'failed', validation: 'not_run', record_count: 0, error: null };
          try {
            checkAbort(signal);
            let records: ReturnType<typeof extract> | undefined;
            let lastFailure: CollectorError | undefined;
            for (const selected of order) {
              checkAbort(signal);
              if (result.attempt_count >= source.limits.max_attempts_per_request || counts.attempts >= source.limits.max_total_attempts)
                throw new CollectorError('BUDGET_EXCEEDED', 'strategy', 'Shared backend attempt budget reached.');
              counts.attempts++; result.attempt_count++; result.backend = selected;
              result.final_url = null; result.http_status = null;
              const started = Date.now();
              try {
                let page;
                if (selected === 'impit') {
                  page = await backend!.fetch(item.url, signal);
                  httpSession.state.cookies = await backend!.cookieJar.serialize(); await httpSession.save();
                } else {
                  let browser = browsers.get(selected);
                  if (!browser) {
                    browser = new BrowserBackend(source, await browserFiles(browser_manifest, selected), policy, data_dir);
                    browsers.set(selected, browser);
                  }
                  page = await browser.fetch(item.url, signal);
                }
                result.final_url = page.url; result.http_status = page.status;
                const error = statusError(page); if (error) throw error;
                records = extract(page, source, store.run_id);
                await emit('attempt_result', { request_id: item.uniqueKey, backend: selected, attempt_count: result.attempt_count,
                  duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'valid', error: null });
                break;
              } catch (error) {
                const observed = browsers.get(selected)?.last_page;
                if (observed) { result.final_url = observed.url; result.http_status = observed.status; }
                lastFailure = safeError(error);
                if (['STORAGE_ERROR', 'INTERNAL_ERROR'].includes(lastFailure.code)) throw lastFailure;
                await emit('attempt_result', { request_id: item.uniqueKey, backend: selected, attempt_count: result.attempt_count,
                  duration_ms: Date.now() - started, browser_version: browsers.get(selected)?.running_version ?? null, outcome: 'failed', error: lastFailure.toJSON(result.attempt_count, selected) });
                if (source.mode !== 'auto' || !['BLOCKED', 'CONTENT_INVALID', 'CAPABILITY_UNAVAILABLE'].includes(lastFailure.code)) throw lastFailure;
              }
            }
            if (!records) throw lastFailure ?? new CollectorError('CONTENT_INVALID', 'strategy', 'No backend produced valid content.');
            checkAbort(signal);
            for (const record of records) {
              const key = record.record_key + ':' + record.content_hash;
              if (seenRecords.has(key)) continue;
              await store.appendRecord(record); // Confirm durable data before emitting acknowledgement.
              counts.records++; seenRecords.add(key);
              await emit('record_committed', record);
            }
            result.page_status = 'success'; result.validation = records.length ? 'valid' : 'valid_empty'; result.record_count = records.length;
          } catch (error) {
            const failure = safeError(error);
            if (failure.code === 'STORAGE_ERROR' || failure.code === 'INTERNAL_ERROR') {
              fatal = failure; throw new CriticalError('Collector could not commit this page.');
            }
            result.page_status = failure.code === 'CANCELLED' ? 'cancelled' : 'failed';
            result.validation = ['CONTENT_INVALID', 'PARSE_ERROR', 'BLOCKED', 'HUMAN_REQUIRED'].includes(failure.code) ? 'invalid' : 'not_run';
            result.error = failure.toJSON(result.attempt_count, result.backend);
            errors[failure.code] = (errors[failure.code] ?? 0) + 1;
          }
          try { await emit('page_result', result); }
          catch (error) { fatal = safeError(error); throw new CriticalError('Collector could not commit page status.'); }
          if (result.page_status === 'success') counts.succeeded_pages++; else counts.failed_pages++;
          // S1 has no durable retry timer: stop rather than violate a source's cooldown.
          if (result.error?.code === 'RATE_LIMITED') { rateLimited = true; stop(); }
          if (result.error?.code === 'BUDGET_EXCEEDED' && counts.attempts >= source.limits.max_total_attempts) stop();
          if (signal.aborted) stop();
        },
        failedRequestHandler: async () => { fatal ??= new CollectorError('INTERNAL_ERROR', 'scheduler', 'The scheduler failed to process a request.'); stop(); },
      });
      signal.addEventListener('abort', stop, { once: true });
      checkAbort(signal);
      await crawler.run(workUrls.map(url => ({ url, uniqueKey: hash([source.source_id, 'GET', url]) })));
    } catch (error) {
      fatal ??= signal.aborted ? abortError(signal) : safeError(error);
    } finally {
      signal.removeEventListener('abort', stop);
      await crawler?.destroy(); await storage?.teardown();
    }
    if (fatal?.code === 'STORAGE_ERROR') throw fatal;
    if (fatal && !errors[fatal.code]) { errors[fatal.code] = 1; await emit('warning', fatal.toJSON()); }
    counts.network_requests = (backend?.network_requests ?? 0) + policy.network_requests + [...browsers.values()].reduce((n, b) => n + b.network_requests, 0);
    await closeBackends();
    counts.pending_pages = counts.unique_pages - counts.succeeded_pages - counts.failed_pages;
    const cancelled = callerSignal.aborted;
    const capped = deadlineControl.signal.aborted || uniqueUrls.length > workUrls.length || !!errors.BUDGET_EXCEEDED;
    const incomplete = counts.failed_pages > 0 || counts.pending_pages > 0 || !!fatal || capped;
    const status = cancelled ? 'cancelled' : !incomplete ? 'success' : counts.succeeded_pages > 0 ? 'partial' : 'failed';
    const summary: RunSummary = { schema_version: '2', run_id: store.run_id,
      lifecycle_state: cancelled ? 'cancelled' : status === 'failed' ? 'failed' : 'completed', status,
      coverage: capped ? 'capped' : incomplete ? 'unknown' : 'complete',
      stop_reason: cancelled ? 'caller_cancelled' : deadlineControl.signal.aborted ? 'run_timeout' :
        rateLimited ? 'rate_limited' : uniqueUrls.length > workUrls.length ? 'max_pages' : errors.BUDGET_EXCEEDED ? 'page_budget' : fatal ? fatal.code : counts.failed_pages ? 'page_failures' : 'queue_exhausted',
      counts, errors, resumable: false, next_cursor: null, output: store.output, finished_at: new Date().toISOString() };
    await store.snapshot('state.json', summary);
    await emit('run_finished', summary);
  } finally {
    clearTimeout(timer); await closeBackends(); await store.close();
  }
}
