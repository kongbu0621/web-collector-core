import { parseUniqueJson } from '../adapters/plain-json.js';
import { mkdir, open, realpath, lstat, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { accessSync, constants, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { LocalLock } from './local-lock.js';
import { artifactName } from './cleanup-files.js';
import {withMaintenanceLock,assertRunAvailable} from './maintenance.js';
import { emptyDiscovery, type DiscoveryBatch } from '../adapters/discover.js';
import { requestKey } from '../contracts/request-key.js';
import { dataField } from '../contracts/data-fields.js';
import { checkedUrl, validHeadExtraction } from '../config/index.js';
import { hash } from '../contracts/hash.js';
import { randomUUID } from 'node:crypto';
import { CollectorError, httpRejection, isHttpRedirect } from '../contracts/errors.js';
import { runIdSchema, backendSchema, discoveryStatsSchema, summarySchema, recordSchema, recordEnvelopeSchema, eventSchema, pageSchema, sourceSchema, type BackendName, type CollectedRecord, type CollectEvent, type ErrorInfo, type PageResult, type RunSummary } from '../contracts/schemas.js';
import { assertFileRevision, CheckedWriter, closeFile, probeWritableFile, sameFile, singleFileState, syncDirectory, unchanged, writeAtomicFile, type FileRevision } from './file-resources.js';
export { syncDirectory } from './file-resources.js';
import { StorageOwner, checkDatabaseFile, classifyStorage, closeDatabase, createDatabaseFile, openDatabase } from './storage-owner.js';
import { RecordLedger } from './record-ledger.js';
import { Pagination, type PageOrigin, type PaginationEdge } from './pagination.js';
import { attemptBackend, backendOrder, failedValidation, matchesEnding, usesRetryBackoff } from '../core/run-decision.js';

// Written synchronously at the SQLite boundary and after each derived sync.
// Owned by the caller for this one operation, including rejected operations.
export interface WriteProgress { committed: boolean; derived: number }
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const recordDeliverySchema = recordEnvelopeSchema.extend({ data: recordSchema.omit({ payload: true }) });
const runningLifecycle = { lifecycle_state: 'running', status: null, stop_reason: 'running', coverage: 'unknown', resumable: true, finished_at: null } as const;
function storageError(): CollectorError { return new CollectorError('STORAGE_ERROR', 'storage', 'Local storage operation failed; no successful completion may be assumed.'); }
// An existing maintenance lock and writable subdirectories can let every
// operation succeed without creating an entry in the data root. Check the
// root explicitly as well as handling failures of the actual writes.
function checkWritableRoot(root: string): void {
  try { accessSync(root, constants.W_OK); }
  catch { throw storageError(); }
}
function pauseDuration(since: number, timestamp: string): number {
  return since ? Math.max(0, Date.parse(timestamp) - since) : 0;
}
function isRunTimeout(error?: Pick<ErrorInfo, 'code' | 'stage'> | null): boolean {
  return error?.code === 'BUDGET_EXCEEDED' && error.stage === 'runtime';
}
function inside(parent: string, child: string): boolean { const path = relative(parent, child); return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path)); }
export async function safeDirectory(path: string, create: boolean): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new CollectorError('CONFIG_INVALID', 'storage', 'data_dir must be an absolute path outside the installed package.');
  if (inside(packageRoot, resolve(path))) throw new CollectorError('CONFIG_INVALID', 'storage', 'Run data must be outside the installed package directory.');
  if (create) {
    // Check aliases before mkdir can create even an empty directory inside
    // the package. Keep the final realpath check for changes during creation.
    let parent = path;
    while (true) {
      try { await lstat(parent); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(parent) === parent) throw error;
        parent = dirname(parent);
      }
    }
    const existing = await realpath(parent), installed = await realpath(packageRoot);
    if (inside(installed, existing) || inside(installed, resolve(existing, relative(parent, path))))
      throw new CollectorError('CONFIG_INVALID', 'storage', 'Run data resolves inside the installed package.');
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const root = await realpath(path);
  if (inside(await realpath(packageRoot), root)) throw new CollectorError('CONFIG_INVALID', 'storage', 'Run data resolves inside the installed package.');
  return root;
}
export async function noSymlink(path: string): Promise<void> { if ((await lstat(path)).isSymbolicLink()) throw storageError(); }
export async function probeDataDirectory(data_dir: string): Promise<void> {
  try {
    const root = await safeDirectory(data_dir, true);
    const before = await lstat(root, { bigint: true });
    if (!before.isDirectory()) throw storageError();
    await probeWritableFile(join(root, '.write-probe-' + randomUUID()));
    await syncDirectory(root);
    // A caller may have supplied a directory alias. Check its target after
    // removing the probe, allowing unrelated changes inside that directory.
    const after = await stat(data_dir, { bigint: true });
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) throw storageError();
  } catch (error) { if (error instanceof CollectorError) throw error; throw storageError(); }
}
function journalValue<T>(text: unknown): T {
  if (typeof text !== 'string') throw storageError();
  try { return parseUniqueJson(text) as T; }
  catch { throw storageError(); }
}
export interface Job {
  id: string; url: string; position: number; depth: number; pagination_chain: string[]; status: string; attempts: number; backend: BackendName | null;
  last_attempt: Extract<CollectEvent, { type: 'attempt_result' }> | null; result: import('../contracts/schemas.js').PageResult | null;
}
export interface FrozenRun { source: import('../contracts/schemas.js').SourceConfig; request: import('../contracts/schemas.js').CollectRequest; config_hash: string; binding: string; source_adapter: import('../adapters/plugin-contract.js').AdapterBinding | null }

// Retry backoff belongs to this request. Only a rate limit also establishes
// a minimum deadline for the entire run, until the next run_resumed.
function checkAttemptResult(source: FrozenRun['source'], { data }: NonNullable<Job['last_attempt']>): number {
  const { error, outcome, not_before } = data;
  if ((outcome === 'valid') !== !error ||
      (error && (error.attempt_count !== data.attempt_count || error.backend !== data.backend))) throw storageError();
  // A pause or backend change must not inherit an unrelated retry delay.
  if (!error || (error.code !== 'RATE_LIMITED' && !usesRetryBackoff(source, error))) {
    if (not_before !== null) throw storageError();
    return 0;
  }
  // The collector records backoff before checking the remaining budget.
  // It may have elapsed by the time the result is committed or replayed.
  const until = not_before ? Date.parse(not_before) : 0;
  if (!(until > 0)) throw storageError();
  return error.code === 'RATE_LIMITED' ? until : 0;
}

// A committed rate limit permits only pause or cancellation until run_resumed.
// A warning or an expired Retry-After does not start a new invocation.
function checkRateLimitedEnding(state: RunSummary): void {
  if (state.status !== null && state.status !== 'cancelled') throw storageError();
}

function needsTotalLimit(page: PageResult, limits: FrozenRun['source']['limits']): boolean {
  return page.error?.code === 'BUDGET_EXCEEDED' && page.error.stage === 'strategy' &&
    page.attempt_count < limits.max_attempts_per_request;
}

function discoveryKinds(source: FrozenRun['source']) {
  const rule = source.discovery, plugin = source.extraction.adapter === 'plugin';
  return {
    links: plugin || !!(rule?.link_selectors.length || rule?.json_links_path),
    pagination: plugin || !!(rule?.next_selector || rule?.json_next_path || rule?.json_cursor),
  };
}

function checkDiscoveredTarget(source: FrozenRun['source'], url: string, kind: 'link' | 'next'): void {
  const { links, pagination } = discoveryKinds(source);
  if ((kind === 'link' ? !links : kind !== 'next' || !pagination) ||
      typeof url !== 'string' || url.length > 8192) throw storageError();
  const target = checkedUrl(url, source);
  if (target.href !== url || (source.discovery &&
      !source.discovery.include_path_prefixes.some(prefix => target.pathname.startsWith(prefix)))) throw storageError();
}

// Each examined candidate has one outcome. Rejected pagination is a subset
// of invalid/excluded URLs, and capped links were never examined.
function checkDiscoveryCounts(source: FrozenRun['source'], page: PageResult, mode: 'commit' | 'read'): void {
  const { links, pagination } = discoveryKinds(source);
  const d = page.discovery, rejected = d.invalid_urls + d.excluded_scope;
  const examined = rejected + d.enqueued + d.duplicates + d.depth_limited + d.queue_limited + d.pagination_loops;
  const { max_links_per_page, max_depth } = source.limits;
  if (examined > max_links_per_page || (d.link_limited && (!links || examined !== max_links_per_page)) ||
      (d.depth_limited && (!links || page.depth !== max_depth)) ||
      (!pagination && (d.pagination_rejected || d.pagination_loops)) ||
      (!links && (examined > (pagination ? 1 : 0) || rejected !== d.pagination_rejected))) throw storageError();
  // Earlier v4 plugins counted repeated next controls, including those past the cap.
  if ((mode === 'commit' || source.extraction.adapter !== 'plugin') &&
      (d.pagination_rejected > rejected || d.pagination_rejected + d.pagination_loops > 1)) throw storageError();
}

// Extraction runs only on the target. Decode errors, challenges and HTTP
// rejections can instead come from an anonymous robots.txt request.
function targetError(error: ErrorInfo): boolean {
  if (error.code === 'PARSE_ERROR') return ['parse', 'feed', 'adapter', 'discovery'].includes(error.stage);
  if (error.code === 'CONTENT_INVALID') return ['validation', 'parse', 'feed', 'adapter', 'discovery'].includes(error.stage);
  return error.code === 'POLICY_DENIED' && error.stage === 'credentials';
}

// Only for a page settled in the same invocation as its last attempt.
// Extraction runs after fetch returns, but a credential check can fail
// inside fetch. With robots enabled a rejection may be from the policy URL.
function missingHttpResponse(source: FrozenRun['source'], page: PageResult, error: ErrorInfo | null): boolean {
  if (source.mode !== 'http' || page.http_status !== null || !error) return false;
  if (error.code === 'PARSE_ERROR' || error.code === 'CONTENT_INVALID') return targetError(error);
  if (source.respect_robots_txt !== false) return false;
  if (error.code === 'BLOCKED') return error.stage === 'validation';
  if (error.stage !== 'http') return false;
  // A refused redirect and a target 403 share POLICY_DENIED.
  return error.code === 'HTTP_ERROR' || error.code === 'AUTH_REQUIRED' ||
    (error.code === 'POLICY_DENIED' && source.http_request?.method !== 'POST' && !source.credential_ref);
}

// Only count outcomes that require a response. Pacing, a peer's cooldown,
// cached robots rules or a deadline can stop an attempt before dispatch.
function minimumAttemptRequests(source: FrozenRun['source'], attempt: Job['last_attempt']): number {
  if (source.mode !== 'http' || !attempt) return 0;
  const { error } = attempt.data;
  if (!error) return 1;
  if (error.stage === 'http') {
    // The response refusing one more redirect follows all permitted hops.
    // This also applies to the anonymous robots chain.
    if (error.code === 'REDIRECT_LIMIT') return source.limits.max_redirects + 1;
    return Number(['HTTP_ERROR', 'AUTH_REQUIRED', 'RATE_LIMITED', 'POLICY_DENIED',
      'CONTENT_INVALID', 'CONTENT_TOO_LARGE'].includes(error.code));
  }
  // A stage alone is insufficient. In particular, legacy page-budget
  // settlements can carry a parse stage without any target response.
  return Number(targetError(error) || error.code === 'PARSE_ERROR' && error.stage === 'decode' ||
    error.code === 'BLOCKED' && error.stage === 'validation');
}

// A page and its final attempt describe the same response. A changed URL
// proves one extra hop even if the individual redirects were not journaled.
function minimumPageRequests(source: FrozenRun['source'], page: PageResult): number {
  if (source.mode !== 'http' || page.http_status === null) return 0;
  return page.final_url === page.url ? 1 : 2;
}

// A cached denial proves a policy check too, even without a target request.
function checkedPolicy(attempt: Job['last_attempt']): boolean {
  if (!attempt) return false;
  const { error } = attempt.data;
  return !error || targetError(error) || error.code === 'POLICY_DENIED' && error.stage === 'robots';
}

// Impit caches robots.txt by origin for one invocation. A target response
// proves checks at both ends of a redirect. Intermediate hops are unknown.
function policyOrigins(url: string, finalUrl?: string | null): string[] {
  const from = new URL(url).origin;
  const to = finalUrl ? new URL(finalUrl).origin : from;
  return from === to ? [from] : [from, to];
}

interface RequestPlan { minimum: number; commit(): void }

function checkHttpTarget(source: FrozenRun['source'], job: Job, page: PageResult | null, mode: 'commit' | 'read'): void {
  const spec = source.http_request;
  if (spec?.method === 'POST' && spec.endpoint !== job.url) throw storageError();
  if (!page || source.mode !== 'http') return;
  const status = page.http_status;
  // Recovery can settle an earlier attempt without a target response.
  if (status === null) {
    if (page.final_url !== null) throw storageError();
    return;
  }
  if (!page.final_url) throw storageError();
  if (page.final_url !== job.url) {
    if (spec?.method === 'POST' || source.credential_ref || source.limits.max_redirects === 0) throw storageError();
    // Older v4 redirects could retain an empty fragment. Check the rest of
    // the URL without rewriting the journal or permitting it on new commits.
    const target = mode === 'read' && page.final_url.endsWith('#') ? page.final_url.slice(0, -1) : page.final_url;
    if (checkedUrl(target, source).href !== target) throw storageError();
  }
  if (page.page_status !== 'failed') return;

  // Redirects are handled before returning a page. A rate limit pauses
  // dispatch. Neither can be the final response of a committed failure.
  if (status < 100 || status > 999 || isHttpRedirect(status) || status === 429) throw storageError();
  // A retry budget or a timeout can replace the page error only.
  const prior = job.last_attempt?.data.error;
  if (!prior) throw storageError();
  const rejection = httpRejection(status);
  if (prior.code === 'BLOCKED') {
    if (spec?.method === 'HEAD' || status === 401 || prior.stage !== 'validation' || prior.retryable) throw storageError();
  } else if (rejection) {
    if (prior.code !== rejection.code || prior.stage !== 'http' || prior.retryable !== rejection.retryable) throw storageError();
  } else {
    // Extraction can fail after a 2xx. A counted request is not proof of
    // a target response: DNS, transport or redirect scope checks can fail
    // before fetch returns a page to the collector.
    if (['http', 'proxy', 'dns', 'transport', 'scope', 'decode', 'robots'].includes(prior.stage) ||
        ['HTTP_ERROR', 'AUTH_REQUIRED', 'RATE_LIMITED'].includes(prior.code)) throw storageError();
  }
}

function checkPageJob(page: PageResult, job: Job, source: FrozenRun['source'], mode: 'commit' | 'read'): void {
  checkHttpTarget(source, job, page, mode);
  if (page.request_id !== job.id || page.url !== job.url || page.depth !== job.depth ||
      page.attempt_count !== job.attempts || (job.attempts > 0 && page.backend !== job.backend) ||
      (page.page_status === 'success' && job.last_attempt?.data.outcome !== 'valid')) throw storageError();
  if (page.page_status === 'success') {
    // Older runs can contain failed attempts with unreachable HEAD paths.
    // Only a successful page promises one extractable metadata object.
    if (source.http_request?.method === 'HEAD' &&
        (page.record_count !== 1 || !validHeadExtraction(source.extraction))) throw storageError();
    return;
  }
  const error = page.error, prior = job.last_attempt?.data.error;
  if (!error || page.validation !== failedValidation(error.code) ||
      !isDeepStrictEqual(page.discovery, emptyDiscovery())) throw storageError();
  const retry = prior && attemptBackend(source, page.backend, prior);
  if (error.code === 'BUDGET_EXCEEDED' && error.stage === 'strategy') {
    if (prior && !retry) throw storageError();
  } else if (!isRunTimeout(error) && (retry || !isDeepStrictEqual(error, prior))) throw storageError();
}

// A pruned file need not exist. Check only facts recoverable from the page
// and the frozen policy, even when the event and job agree on a bad index.
function checkEvidence(page: PageResult, source: FrozenRun['source'], runId: string, prior: ReadonlyMap<string, number>,
  deadline: number, last: Job['last_attempt'], mode: 'commit' | 'history'): void {
  const policy = source.evidence;
  if (!page.evidence) {
    if (policy && page.page_status === 'success') throw storageError();
    return;
  }
  if (!policy) throw storageError();
  // Evidence is produced after validation. The runtime can still expire
  // between writing the files and committing the successful attempt.
  if (page.page_status !== 'success' && (!isRunTimeout(page.error) || !isRunTimeout(last?.data.error) ||
      !page.final_url || page.http_status === null || httpRejection(page.http_status))) throw storageError();
  const { files, omitted } = page.evidence;
  const expected = new Set<string>();
  if (policy.raw) expected.add('raw');
  if (policy.screenshot) expected.add('png');
  for (const decisions of [files, omitted]) {
    if (decisions.length === 2 && decisions[0]!.kind !== 'raw') throw storageError();
    for (const item of decisions) if (!expected.delete(item.kind)) throw storageError();
  }
  if (expected.size) throw storageError();
  for (const { kind, reason } of omitted) {
    if (kind === 'png' && page.backend === 'impit' && reason !== 'not_applicable') throw storageError();
    if (kind === 'raw' && reason === 'not_applicable' && source.retention?.source_max_days === undefined) throw storageError();
  }
  // Old runs could reuse capacity after a prune. Read their original pages
  // and allow omissions, but never commit another file beyond the run cap.
  let count = files.length, bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (mode === 'commit' && count) {
    count += prior.size;
    for (const size of prior.values()) bytes += size;
  }
  if (count > policy.max_files || bytes > policy.max_bytes) throw storageError();
  const prefix = 'runs/' + runId + '/artifacts/';
  for (const file of files) {
    if (file.kind === 'png' && page.backend === 'impit') throw storageError();
    const match = artifactName.exec(file.path.slice(prefix.length));
    if (!file.path.startsWith(prefix) || !match || !file.path.endsWith('.' + file.kind) ||
        Number(match[1]) > deadline || new Date(Number(match[1])).toISOString() !== file.expires_at ||
        prior.has(file.path)) throw storageError();
  }
}

function checkRunWarning(warning: ErrorInfo): void {
  if (warning.backend !== null || warning.attempt_count !== 0 ||
      ['PAUSED', 'CANCELLED', 'STORAGE_ERROR'].includes(warning.code)) throw storageError();
}

// The writer suppresses a run warning already counted on a failed page.
function checkWarningCode(errors: Record<string, number>, warning: ErrorInfo): void {
  if (Object.hasOwn(errors, warning.code)) throw storageError();
}

function addWarning(errors: Record<string, number>, warning: ErrorInfo): void {
  checkWarningCode(errors, warning);
  errors[warning.code] = 1;
}

// Reconstruct each pause from the events available at that point. The final
// jobs table alone cannot tell which work preceded a particular pause.
class JournalProgress {
  private attempts = 0;
  requiredRequests = 0;
  records = 0;
  private succeeded = 0;
  private failed = 0;
  private readonly discovery = emptyDiscovery();
  private readonly errors: Record<string, number> = {};
  private readonly seeds: number;
  private pending?: { summary: RunSummary; warning?: ErrorInfo };

  constructor(private readonly request: FrozenRun['request'], private readonly output: RunSummary['output']) {
    this.seeds = new Set(request.seed_urls).size;
  }

  attempt(position: number): void {
    // The final jobs table also contains tasks discovered by later pages.
    if (this.pending || position >= this.seeds + this.discovery.enqueued) throw storageError();
    this.attempts++;
  }

  page(page: PageResult, limits: FrozenRun['source']['limits']): void {
    // A later attempt cannot justify an earlier claim about the total cap.
    if (needsTotalLimit(page, limits) && this.attempts !== limits.max_total_attempts) throw storageError();
    if (page.page_status === 'success') this.succeeded++;
    else this.failed++;
    if (page.error) this.errors[page.error.code] = (this.errors[page.error.code] ?? 0) + 1;
    for (const key of Object.keys(this.discovery) as Array<keyof typeof this.discovery>)
      this.discovery[key] += page.discovery[key];
    if (this.pending) {
      this.check(this.pending.summary, this.pending.warning);
      this.pending = undefined;
    }
  }

  // P1 writes the whole page before P2 acknowledges its records. A pause
  // can therefore be one page ahead. Keep only that checkpoint until the
  // corresponding page_result or the unreported page at the end of replay.
  pause(summary: RunSummary, warning?: ErrorInfo): void {
    if (this.pending) {
      const previous = this.pending.summary;
      if (!isDeepStrictEqual(summary.counts, previous.counts) || !isDeepStrictEqual(summary.errors, previous.errors) ||
          !isDeepStrictEqual(summary.discovery, previous.discovery) || !isDeepStrictEqual(summary.output, previous.output))
        throw storageError();
    } else if (summary.counts.succeeded_pages + summary.counts.failed_pages === this.succeeded + this.failed + 1) {
      this.pending = { summary, warning };
    } else {
      this.check(summary, warning);
    }
  }

  get awaitingPage(): boolean { return !!this.pending; }

  warning(warning: ErrorInfo): void {
    // A crash can leave no ending between this warning and run_resumed.
    // Only pages already delivered here are certain to predate the warning.
    checkRunWarning(warning);
    checkWarningCode(this.errors, warning);
  }

  finish(state: RunSummary, warning?: ErrorInfo): void {
    if (this.pending) throw storageError();
    this.check(state, warning);
  }

  private check(summary: RunSummary, warning?: ErrorInfo): void {
    const { counts } = summary;
    const unique = this.seeds + this.discovery.enqueued;
    const errors = { ...this.errors };
    if (warning) addWarning(errors, warning);
    if (counts.requested_pages !== this.request.seed_urls.length || counts.unique_pages !== unique ||
        counts.succeeded_pages !== this.succeeded || counts.failed_pages !== this.failed ||
        counts.pending_pages !== unique - this.succeeded - this.failed || counts.pending_pages < 0 ||
        counts.attempts !== this.attempts || counts.records !== this.records || counts.network_requests < this.requiredRequests ||
        !isDeepStrictEqual(summary.discovery, this.discovery) || !isDeepStrictEqual(summary.errors, errors) ||
        !isDeepStrictEqual(summary.output, this.output)) throw storageError();
    // All requests through this pause are spent, including retries, robots
    // and extra hops. Later responses need their own requests.
    this.requiredRequests = counts.network_requests;
  }
}

type QueueEntry = { id: string; depth: number; prefix?: string; lastSeq?: number };
type QueueParent = PageOrigin & {
  seq: number; position: number; prefix: string; discovery: PageResult['discovery'];
};
type Inspection = 'summary' | 'resume' | 'snapshot' | 'retention';

export class RunStore {
  readonly run_id: string;
  readonly epoch = randomUUID();
  private directory = '';
  private records?: FileHandle;
  private events?: FileHandle;
  private readonly logs: Record<'records' | 'events', FileRevision> = {
    records: { current: undefined }, events: { current: undefined },
  };
  private stateRevision?: FileRevision;
  private pendingState?: unknown;
  private db?: DatabaseSync;
  private journal?: BigIntStats;
  private pagination = new Pagination();
  private requiredRequests = 0;
  private invocationRequests = 0;
  private readonly checkedOrigins = new Set<string>();
  private artifactSizes = new Map<string, number>();
  private pendingEvidence?: { index: NonNullable<PageResult['evidence']>; confirm: () => void };
  private readonly owner = new StorageOwner();
  private readonly lock = this.owner.resources.own('writer-lock', new LocalLock(), lock => lock.close(), 30);
  private phase: 'new' | 'opening' | 'recovering' | 'repairing' | 'writer' | 'export' = 'new';
  private outputsOpened = false;
  private priorTimeout = false;
  private async opening<T>(dataDir: string, phase: 'writer' | 'recovering' | 'export', work: (root: string) => Promise<T>): Promise<T> {
    if (this.phase !== 'new') throw storageError();
    this.phase = 'opening';
    try {
      const value = await this.owner.run(async () => {
        const root = await safeDirectory(dataDir, phase === 'writer');
        checkWritableRoot(root);
        const result = await withMaintenanceLock(root, async () => { await assertRunAvailable(root, this.run_id); return work(root); });
        this.checkWriter();
        return result;
      });
      this.owner.assertAccepting();
      this.phase = phase;
      return value;
    } catch (error) { return this.owner.fail(error); }
  }
  // Admission ends as soon as close starts. The lock and database stay live
  // for operations already draining, including a request counter refund.
  private requireWriter(): void {
    this.owner.assertAccepting();
    if (this.phase !== 'writer') throw storageError();
  }
  private ownDatabase(identity: BigIntStats, mode: 'new' | 'existing' | 'read'): DatabaseSync {
    const path = join(this.directory, 'run.sqlite');
    const db = this.owner.resources.own('journal-database', openDatabase(path, identity, mode),
      value => { this.db = undefined; this.journal = undefined; closeDatabase(value); }, 20);
    checkDatabaseFile(path, identity, mode === 'new');
    this.journal = identity;
    return db;
  }
  checkWriter(): void {
    this.lock.assertHeld();
    if (!this.journal) throw storageError();
    checkWritableRoot(this.dataDirectory);
    checkDatabaseFile(join(this.directory, 'run.sqlite'), this.journal);
  }
  private async rememberOutputs(): Promise<void> {
    // An absent output is repairable, but must stay absent until we publish it.
    try {
      this.stateRevision = { current: await singleFileState(join(this.directory, 'state.json')) };
      for (const name of ['records', 'events'] as const)
        this.logs[name].current = await singleFileState(join(this.directory, name + '.jsonl'));
    } catch { throw storageError(); }
  }
  private async checkLog(name: 'records' | 'events'): Promise<void> {
    const expected = this.logs[name].current;
    if ((this.outputsOpened && !expected) || !unchanged(expected, await singleFileState(join(this.directory, name + '.jsonl'))))
      throw storageError();
  }
  // Do not yield between revisions or before committing a transition. During
  // atomic replacement writeAtomicFile checks the destination itself.
  private checkOutputs(publishing?: 'records' | 'events' | 'state' | 'config'): undefined {
    for (const name of ['records', 'events'] as const) {
      if (name === publishing) continue;
      const expected = this.logs[name].current;
      if (this.outputsOpened && !expected) throw storageError();
      assertFileRevision(join(this.directory, name + '.jsonl'), expected);
    }
    if (publishing !== 'state' && this.stateRevision)
      assertFileRevision(join(this.directory, 'state.json'), this.stateRevision.current);
    this.checkWriter();
  }
  private async openOutputs(mode: 'create' | 'resume'): Promise<void> {
    if (this.outputsOpened) throw storageError();
    this.outputsOpened = true;
    // Reopening must never create an empty log in place of a missing rebuild.
    const flags = mode === 'resume' ? constants.O_RDWR | constants.O_APPEND | constants.O_NONBLOCK | constants.O_NOFOLLOW : 'wx+';
    try {
      for (const name of ['records', 'events'] as const) {
        const path = join(this.directory, name + '.jsonl');
        const file = await this.owner.resources.acquire(name, () => open(path, flags, 0o600),
          file => { this[name] = undefined; return closeFile(file); }, 10);
        this[name] = file;
        const opened = await file.stat({ bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n ||
            (mode === 'resume' ? !unchanged(this.logs[name].current, opened) : opened.size !== 0n)) throw storageError();
        this.logs[name].current = opened;
      }
    } catch { throw storageError(); }
    // The first path can change while opening the second handle.
    this.checkOutputs();
  }
  constructor(...args: [] | [string]) {
    const runId = args.length ? args[0] : randomUUID();
    validateRunId(runId);
    this.run_id = runId;
  }
  get output() { return { records: `runs/${this.run_id}/records.jsonl`, events: `runs/${this.run_id}/events.jsonl` }; }
  get dataDirectory(): string {
    if (!this.directory) throw storageError();
    return dirname(dirname(this.directory));
  }
  get evidenceDirectory(): string { return join(this.directory, 'artifacts'); }
  // Only the source-wide cap has a durable time origin. The per-file
  // retention periods start at capture, which v4 does not timestamp.
  evidenceDeadline(source: FrozenRun['source'], historical = false): number {
    const days = source.retention?.source_max_days;
    if (!source.evidence || days === undefined) return Infinity;
    const first = this.eventAt(1);
    if (first.type !== 'run_started' || first.data.source_id !== source.source_id) throw storageError();
    // Older releases counted source_max_days from each save. Never use
    // that exception for a new capture or a page being committed now.
    if (historical && ['s53', 's54', 's54.1'].includes(first.data.adapter_version)) return Infinity;
    return Date.parse(first.timestamp) + days * 86400000;
  }
  // Committed pages, including those still awaiting delivery, are the durable
  // index. Pruning an expired file does not refund the run's capture budget.
  private rememberEvidence(page: PageResult, index = this.artifactSizes): void {
    for (const file of page.evidence?.files ?? []) index.set(file.path, file.bytes);
  }
  committedEvidenceSizes(): Map<string, number> {
    this.requireWriter();
    return new Map(this.artifactSizes);
  }
  // One writer processes one page at a time. This check belongs only to
  // that page, never to history (pruning committed files is legitimate).
  stageEvidence(index: NonNullable<PageResult['evidence']>, confirm: () => void): void {
    this.requireWriter();
    if (this.pendingEvidence) throw storageError();
    this.pendingEvidence = { index: structuredClone(index), confirm };
  }
  get crawlerDirectory(): string { return join(this.directory, 'crawlee', this.epoch); }
  // A journal read can also happen inside the transport, where an untyped
  // SQLite failure would otherwise be mistaken for a retryable network error.
  private readJournal<T>(read: () => T, mode?: 'summary' | 'resume'): T {
    try { return read(); }
    catch (error) {
      if (error instanceof CollectorError && (error.code === 'STORAGE_ERROR' ||
          (mode === 'resume' && error.code === 'RESUME_INCOMPATIBLE'))) throw error;
      throw storageError();
    }
  }
  get seq(): number {
    return this.readJournal(() => Number(this.db!.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events').get()!.n));
  }
  // Initialization writes these four entries together, before run_started.
  // A missing value cannot be interpreted as unused budget or no cooldown.
  private counter(key: 'elapsed_ms' | 'paused_ms' | 'network_requests' | 'not_before'): number {
    const value = this.meta<unknown>(key);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw storageError();
    return value;
  }
  get elapsed(): number { return this.counter('elapsed_ms'); }
  get recoveredTimeout(): boolean { return this.priorTimeout; }
  get attempts(): number {
    return this.readJournal(() => Number(this.db!.prepare('SELECT COALESCE(SUM(attempts),0) AS n FROM jobs').get()!.n));
  }
  get paused(): number { return this.counter('paused_ms'); }
  get notBefore(): number { return this.counter('not_before'); }
  // A 429 is actionable before the response's cookies or attempt result are
  // committed. Recovery after either operation fails must honor this deadline.
  deferUntil(until: number): void {
    this.requireWriter();
    this.transaction(() => { if (until > this.notBefore) this.put('not_before', until); });
  }
  startedAt(sourceId: string, config?: FrozenRun): string {
    const row = this.db!.prepare('SELECT seq, json FROM events ORDER BY seq LIMIT 1').get();
    const first = eventSchema.parse(journalValue(row?.json));
    if (row?.seq !== 1 || first.type !== 'run_started' || first.seq !== 1 ||
        first.run_id !== this.run_id || first.data.source_id !== sourceId) throw storageError();
    if (config && (first.data.config_hash !== config.config_hash || first.data.source_version !== config.source.source_version ||
        (config.source_adapter === undefined && !['s3.1', 's3.2'].includes(first.data.adapter_version)) ||
        !isDeepStrictEqual(first.data.source_adapter ?? null, config.source_adapter ?? null))) throw storageError();
    return first.timestamp;
  }
  private meta<T>(key: string): T | undefined {
    const row = this.readJournal(() => this.db!.prepare('SELECT value FROM meta WHERE key=?').get(key));
    return row ? journalValue<T>(row.value) : undefined;
  }
  private put(key: string, value: unknown): void { this.db!.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
  private transaction(work: () => void, progress?: WriteProgress): void {
    this.checkWriter();
    try {
      this.db!.exec('BEGIN IMMEDIATE');
      work();
      // A transaction can outlive a permission or ownership change. Reject
      // it while SQLite can still roll back the rows and their acknowledgements.
      this.checkWriter();
      this.db!.exec('COMMIT');
      if (progress) progress.committed = true;
    }
    catch { try { this.db!.exec('ROLLBACK'); } catch {} throw storageError(); }
  }
  private async syncRunParents(): Promise<void> {
    // The snapshot sync covered the run directory, not its entry in runs
    // or the runs entry in the data root. A failed sync can leave both visible.
    try {
      await syncDirectory(dirname(this.directory));
      await syncDirectory(this.dataDirectory);
    } catch (error) { throw classifyStorage(error); }
  }
  async initialize(data_dir: string, config: FrozenRun): Promise<void> {
    return this.opening(data_dir, 'writer', async root => {
      const runs = join(root, 'runs'); await mkdir(runs, { recursive: true, mode: 0o700 }); await noSymlink(runs);
      this.directory = join(runs, this.run_id); await mkdir(this.directory, { mode: 0o700 });
      await this.lock.acquire(join(this.directory, 'writer.sqlite'));
      const created = await createDatabaseFile(join(this.directory, 'run.sqlite'));
      this.lock.assertHeld();
      this.db = this.ownDatabase(created, 'new');
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE jobs(id TEXT PRIMARY KEY, url TEXT NOT NULL, position INTEGER NOT NULL, depth INTEGER NOT NULL DEFAULT 0, pagination_chain TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, backend TEXT, last_attempt TEXT, result TEXT, reported INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT, record_key TEXT NOT NULL, content_hash TEXT NOT NULL, json TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, UNIQUE(record_key,content_hash));
        CREATE INDEX pending_records ON records(acknowledged) WHERE acknowledged IS NOT 1;
        CREATE TABLE events(seq INTEGER PRIMARY KEY, json TEXT NOT NULL);`);
      this.transaction(() => {
        // Bind the journal to its directory even if the process stops before run_started.
        this.put('run_id', this.run_id);
        this.put('format', 4); this.put('config', config); this.put('elapsed_ms', 0); this.put('paused_ms', 0); this.put('network_requests', 0); this.put('not_before', 0);
        this.put('lifecycle', runningLifecycle);
        const urls = [...new Set(config.request.seed_urls)];
        for (const [position, url] of urls.entries()) { const id = requestKey(config.source, url);
          this.db!.prepare('INSERT INTO jobs(id,url,position,pagination_chain) VALUES (?,?,?,?)').run(id, url, position, JSON.stringify([id])); }
      });
      this.stateRevision = { current: undefined };
      await this.openOutputs('create');
      await this.writeSnapshot('config.json', config);
      await this.writeSnapshot('state.json', this.inspect());
      await this.syncRunParents();
    });
  }
  async reopen(data_dir: string): Promise<FrozenRun> {
    return this.opening(data_dir, 'recovering', async root => {
      this.directory = await runDirectory(root, this.run_id);
      const path = join(this.directory, 'run.sqlite');
      const journal = await singleFileState(path);
      if (!journal) throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'This run has no v4 recovery journal.');
      // Only initialization creates the persistent writer. Replacing a missing
      // lock would change the run even if recovery later rejects its binding.
      await this.lock.acquire(join(this.directory, 'writer.sqlite'), false);
      // Separate writer locks remain fail-fast. This journal timeout only lets
      // brief read-only inspection snapshots finish before an atomic commit.
      this.db = this.ownDatabase(journal, 'existing'); this.db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
      if (this.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      if (this.db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok') throw storageError();
      const config = this.meta<FrozenRun>('config'); if (!config) throw storageError();
      const state = this.inspect('resume');
      this.verifySnapshot(config, state);
      await this.rememberOutputs();
      return config;
    });
  }
  // The SQLite journal is authoritative. Rebuild derived JSONL files atomically,
  // including records committed just before a crash interrupted file append.
  async repairOutputs(): Promise<void> {
    // One output generation per RunStore; replay uses a fresh reopened store.
    this.owner.assertAccepting();
    if (this.phase !== 'recovering') throw storageError();
    this.phase = 'repairing';
    await this.owner.run(async () => {
      // Retry both parent syncs before replacing any output, even at seq 0.
      await this.syncRunParents();
      this.checkOutputs();
      const sourceId = this.meta<FrozenRun>('config')!.source.source_id;
      await this.rebuild('records', 'SELECT record_key, content_hash, json FROM records ORDER BY id',
        (value, row) => this.checkedRecord(sourceId, value, row));
      let seq = 0;
      await this.rebuild('events', 'SELECT json FROM events ORDER BY seq', value => {
        const event = eventSchema.parse(value); if (event.run_id !== this.run_id || event.seq !== ++seq) throw storageError();
      });
      await this.openOutputs('resume');
    });
    this.owner.assertAccepting();
    this.phase = 'writer';
  }
  private async rebuild(name: 'records' | 'events', query: string, validate: (value: unknown, row: Record<string, unknown>) => void): Promise<void> {
    const path = join(this.directory, name + '.jsonl');
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeAtomicFile(temp, path, async file => {
        for (const row of this.db!.prepare(query).iterate()) {
          const value = journalValue(row.json);
          validate(value, row);
          // SQLite may hold formatted JSON. JSONL must have one physical line per entry.
          await file.writeFile(JSON.stringify(value) + '\n');
        }
      }, this.logs[name], undefined, () => this.checkOutputs(name));
    } catch (error) { if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error; throw storageError(); }
  }

  job(id: string): Job {
    return this.readJournal(() => {
      const row = this.db!.prepare('SELECT * FROM jobs WHERE id=?').get(id);
      if (!row) throw storageError();
      return this.decodeJob(row);
    });
  }
  private checkLastAttempt(source: FrozenRun['source'], job: Job, previous?: CollectEvent): void {
    if (!job.last_attempt) return;
    const prior = previous?.type === 'attempt_result' ? previous : this.eventAt(job.last_attempt.seq);
    if (prior.type !== 'attempt_result' || prior.data.request_id !== job.id ||
        prior.data.attempt_count !== job.attempts || prior.data.backend !== job.backend ||
        !isDeepStrictEqual(prior, job.last_attempt)) throw storageError();
    checkAttemptResult(source, prior);
  }
  // A bad delay can exhaust the run before the next start transaction.
  jobForAttempt(id: string, source: FrozenRun['source']): Job {
    return this.readJournal(() => {
      const job = this.job(id);
      this.checkLastAttempt(source, job);
      return job;
    });
  }
  private decodeJob(row: Record<string, unknown>): Job {
    return { id: String(row.id), url: String(row.url), position: Number(row.position), depth: Number(row.depth), pagination_chain: journalValue(row.pagination_chain), status: String(row.status), attempts: Number(row.attempts),
      backend: row.backend as BackendName | null, last_attempt: row.last_attempt === null ? null : journalValue(row.last_attempt), result: row.result === null ? null : journalValue(row.result) };
  }
  pending(maxPages: number): Job[] {
    const rows = this.readJournal(() => this.db!.prepare("SELECT id FROM jobs WHERE status='pending' AND position<? ORDER BY position").all(maxPages));
    return rows.map(row => this.job(String(row.id)));
  }
  unacknowledgedRecords(): CollectedRecord[] {
    // Spell out the partial index predicate so SQLite can skip earlier pages.
    return this.db!.prepare('SELECT json FROM records WHERE acknowledged IS NOT 1 AND acknowledged=0 ORDER BY id')
      .all().map(row => recordSchema.parse(journalValue(row.json)));
  }
  hasRecord(record: CollectedRecord): boolean { return !!this.db!.prepare('SELECT 1 FROM records WHERE record_key=? AND content_hash=?').get(record.record_key, record.content_hash); }
  unreportedPages(): import('../contracts/schemas.js').PageResult[] {
    return this.db!.prepare("SELECT result FROM jobs WHERE status!='pending' AND reported=0 ORDER BY position").all().map(row => journalValue(row.result));
  }
  private storeDuplicateNext({ id, target }: PaginationEdge): void {
    const key = 'pagination_next:' + id, checksum = hash([id, target]);
    const prior = this.meta<number>('pagination_next_count');
    if (prior !== undefined && (!Number.isSafeInteger(prior) || prior < 0)) throw storageError();
    const count = (prior ?? 0) + 1;
    this.put(key, { target, checksum });
    this.put('pagination_next_count', count);
    // P1 must persist the same edge the live graph will receive. A valid
    // checksum alone cannot distinguish another job already in the queue.
    if (this.meta('pagination_next_count') !== count ||
        !isDeepStrictEqual(this.meta(key), { target, checksum })) throw storageError();
  }
  // Check only this page's inserts, after the last P1 write. An earlier
  // row can change during a later insert or the parent page update.
  private verifyNewRecords(previous: number, fresh: readonly CollectedRecord[]): void {
    const rows = this.db!.prepare(`SELECT id,record_key,content_hash,json,acknowledged
      FROM records WHERE id>? ORDER BY id`).iterate(previous);
    let index = 0;
    for (const row of rows) {
      const record = fresh[index++];
      if (!record || row.id !== previous + index || row.acknowledged !== 0 ||
          row.record_key !== record.record_key || row.content_hash !== record.content_hash ||
          row.json !== JSON.stringify(record)) throw storageError();
    }
    if (index !== fresh.length) throw storageError();
  }
  // Keep this lower bound separate from the counter at attempt_started.
  // An earlier timeout can have populated the cache without proving it.
  // Publish new origins only after the corresponding transaction commits.
  private planRequests(requests: number, origins: string[]): RequestPlan {
    const minimum = this.invocationRequests + requests + origins.filter(origin => !this.checkedOrigins.has(origin)).length;
    return { minimum, commit: () => {
      this.invocationRequests = minimum;
      for (const origin of origins) this.checkedOrigins.add(origin);
    } };
  }
  async commitPage(result: PageResult, records: CollectedRecord[], batch?: DiscoveryBatch,
    progress?: WriteProgress, observedStop?: CollectorError): Promise<Job[]> {
    this.requireWriter();
    return this.owner.run(async () => {
      const added: Job[] = [];
      const fresh: CollectedRecord[] = [];
      let accepted: PaginationEdge | undefined;
      let required = this.requiredRequests;
      let plan: RequestPlan | undefined;
      this.transaction(() => {
        const config = this.meta<FrozenRun>('config')!;
        const parent = this.job(result.request_id);
        checkPageJob(result, parent, config.source, 'commit');
        const charged = minimumAttemptRequests(config.source, parent.last_attempt);
        const extra = Math.max(0, minimumPageRequests(config.source, result) - charged);
        required += extra;
        // A failed attempt settled after restart has no new target response.
        if (result.final_url && config.source.respect_robots_txt && config.source.mode === 'http')
          plan = this.planRequests(extra, policyOrigins(parent.url, result.final_url));
        if (parent.status !== 'pending' || result.record_count !== records.length ||
            !isDeepStrictEqual(result.discovery, emptyDiscovery())) throw storageError();
        const last = parent.last_attempt;
        if (result.page_status === 'success') {
          // A response only exists in this invocation. Resume may instead
          // settle an older error or exhaust the remaining attempt budget.
          if (last?.seq !== this.seq || !batch) throw storageError();
        } else {
          if (batch || result.page_status !== 'failed' || !parent.attempts) throw storageError();
          const previous = this.eventAt(this.seq);
          if (previous.type === 'attempt_result') {
            if (!isDeepStrictEqual(last, previous) || previous.data.outcome !== 'failed' ||
                previous.data.error?.code === 'RATE_LIMITED' ||
                missingHttpResponse(config.source, result, previous.data.error)) throw storageError();
          } else if (previous.type !== 'run_resumed' && previous.type !== 'page_result') throw storageError();
          const { limits } = config.source;
          if (needsTotalLimit(result, limits) && this.attempts !== limits.max_total_attempts) throw storageError();
          // A timeout may supersede the attempt during retry or delivery.
          // Recovery can also be settling an unchanged, older timeout.
          if (isRunTimeout(result.error) && !isDeepStrictEqual(result.error, last?.data.error) && (!isRunTimeout(observedStop) ||
              !isDeepStrictEqual(result.error, observedStop?.toJSON(parent.attempts, result.backend)))) throw storageError();
        }
        if (batch) {
          const stats = discoveryStatsSchema.parse(batch.stats);
          if (!result.final_url || batch.final_key !== requestKey(config.source, result.final_url) ||
              !Array.isArray(batch.urls) || batch.urls.length > config.source.limits.max_links_per_page ||
              stats.enqueued || stats.duplicates || stats.depth_limited || stats.queue_limited ||
              stats.pagination_loops) throw storageError();
          Object.assign(result.discovery, stats);
          let position = Number(this.db!.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n);
          for (const [index, { url, kind }] of batch.urls.entries()) {
            // Discovery gives one next control priority, even when rejected.
            if (kind === 'next' && (index !== 0 || stats.pagination_rejected)) throw storageError();
            checkDiscoveredTarget(config.source, url, kind);
            const id = requestKey(config.source, url);
            const edge = kind === 'next' ? { id: parent.id, finalKey: batch.final_key, target: id } : undefined;
            if (edge && this.pagination.closesLoop(edge)) { result.discovery.pagination_loops++; continue; }
            if (this.db!.prepare('SELECT 1 FROM jobs WHERE id=?').get(id)) {
              // Only a newly inserted job carries this edge in its chain.
              // Store the other case atomically with its source page.
              if (edge) {
                this.storeDuplicateNext(edge);
                accepted = edge;
              }
              result.discovery.duplicates++;
              continue;
            }
            const depth = parent.depth + (kind === 'link' ? 1 : 0);
            if (depth > config.source.limits.max_depth) { result.discovery.depth_limited++; continue; }
            if (position >= config.source.limits.max_queued_urls) { result.discovery.queue_limited++; continue; }
            const chain = kind === 'next' ? [...new Set([...parent.pagination_chain, batch.final_key, id])] : [id];
            const inserted = this.db!.prepare('INSERT INTO jobs(id,url,position,depth,pagination_chain) VALUES (?,?,?,?,?)')
              .run(id, url, position, depth, JSON.stringify(chain));
            if (inserted.changes !== 1) throw storageError();
            added.push({ id, url, position, depth, pagination_chain: chain, status: 'pending', attempts: 0,
              backend: null, last_attempt: null, result: null });
            position++;
            if (edge) accepted = edge;
            result.discovery.enqueued++;
          }
          checkDiscoveryCounts(config.source, result, 'commit');
        }
        pageSchema.parse(result);
        checkEvidence(result, config.source, this.run_id, this.artifactSizes, this.evidenceDeadline(config.source), last, 'commit');
        if (result.discovery.enqueued !== added.length) throw storageError();
        // Check the whole extraction in page order, including rows that
        // already exist. Only fresh rows enter SQLite and the derived log.
        const previous = Number(this.db!.prepare('SELECT COALESCE(MAX(id),0) AS n FROM records').get()!.n);
        const ledger = new RecordLedger(config.source, records.length);
        ledger.include(result);
        for (const [index, record] of records.entries()) {
          this.checkedRecord(config.source.source_id, record);
          ledger.accept(index + 1, record);
          if (this.hasRecord(record)) continue;
          const text = JSON.stringify(record); if (Buffer.byteLength(text) > 67108864) throw storageError();
          const inserted = this.db!.prepare('INSERT INTO records(record_key,content_hash,json) VALUES (?,?,?)')
            .run(record.record_key, record.content_hash, text);
          if (inserted.changes !== 1) throw storageError();
          fresh.push(record);
        }
        if (result.page_status === 'success') ledger.completePage(result);
        const status = result.page_status === 'success' ? 'success' : 'failed', text = JSON.stringify(result);
        const update = this.db!.prepare("UPDATE jobs SET status=?,result=? WHERE id=? AND status='pending'")
          .run(status, text, result.request_id);
        if (update.changes !== 1) throw storageError();
        // nextBackend can replay an old attempt error while this epoch
        // still has time left. Only the live stop proves a new deadline.
        this.noteTimeout(observedStop ?? null);
        // Check the page and its new jobs while a mismatch can still roll back
        // P1. Only return the verified jobs to the scheduler after COMMIT.
        if (!this.db!.prepare('SELECT 1 FROM jobs WHERE id=? AND status=? AND result=? AND reported=0')
          .get(parent.id, status, text)) throw storageError();
        for (const job of added) {
          const row = this.db!.prepare('SELECT * FROM jobs WHERE id=? AND reported=0').get(job.id);
          if (!row || !isDeepStrictEqual(this.decodeJob(row), job)) throw storageError();
        }
        this.verifyNewRecords(previous, fresh);
        if ((required || plan) && Math.max(required, plan?.minimum ?? 0) > this.counter('network_requests')) throw storageError();
        if (!isDeepStrictEqual(result.evidence, this.pendingEvidence?.index)) throw storageError();
        this.pendingEvidence?.confirm();
      }, progress);
      this.pendingEvidence = undefined;
      this.rememberEvidence(result);
      plan?.commit();
      this.requiredRequests = required;
      if (accepted) this.pagination.add(accepted);
      for (const record of fresh) {
        await this.append(this.records, record, progress);
      }
      return added;
    });
  }
  // The scheduler is serial. A new invocation can start another attempt,
  // but cannot supply the missing result of an interrupted attempt.
  private eventAt(seq: number): CollectEvent {
    const row = this.db!.prepare('SELECT json FROM events WHERE seq=?').get(seq);
    const event = eventSchema.parse(journalValue(row?.json));
    if (event.run_id !== this.run_id || event.seq !== seq) throw storageError();
    return event;
  }
  async appendEvent(event: CollectEvent, progress?: WriteProgress & {
    request_id?: string; onCommitted?: () => void; expectedAttempt?: Job['last_attempt'];
  }, admit?: () => boolean): Promise<false | void> {
    this.requireWriter();
    return this.owner.run(async () => {
      eventSchema.parse(event);
      const transition = event.type === 'run_started' || event.type === 'run_resumed' ||
        event.type === 'run_paused' || event.type === 'run_finished';
      if (transition) this.checkOutputs();
      // owner.run defers admission. No await between this check and COMMIT.
      if (admit && !admit()) return false as const;
      let required: number | undefined;
      let plan: RequestPlan | undefined;
      this.transaction(() => {
        if (event.run_id !== this.run_id || event.seq !== this.seq + 1 ||
            (event.seq === 1) !== (event.type === 'run_started')) throw storageError();
        const text = JSON.stringify(event);
        if (this.db!.prepare('INSERT INTO events VALUES (?,?)').run(event.seq, text).changes !== 1) throw storageError();
        if (event.type === 'run_started') {
          // A rejected first event leaves the initialized journal at seq 0.
          // Use the same frozen source and adapter checks as recovery.
          const config = this.meta<FrozenRun>('config')!;
          this.startedAt(config.source.source_id, config);
        } else if (event.type === 'attempt_started') {
          // Check before overwriting last_attempt and charging the permit.
          // A different pending request can have the same attempt ordinal.
          const { source } = this.meta<FrozenRun>('config')!;
          if (source.mode === 'http') {
            required = this.counter('network_requests');
            if (required < this.requiredRequests) throw storageError();
          }
          const job = this.job(event.data.request_id);
          // The scheduler may have waited before entering the writer queue.
          // Both rows must still describe the result it used to select this attempt.
          if (progress?.expectedAttempt !== undefined && !isDeepStrictEqual(progress.expectedAttempt, job.last_attempt))
            throw storageError();
          if (job.status !== 'pending' || (progress?.request_id !== undefined && progress.request_id !== job.id) ||
              event.data.attempt_count !== job.attempts + 1 || job.position >= source.limits.max_pages ||
              job.attempts >= source.limits.max_attempts_per_request || this.attempts >= source.limits.max_total_attempts ||
              event.data.backend !== attemptBackend(source, job.backend, job.last_attempt?.data.error)) throw storageError();
          const previous = this.eventAt(event.seq - 1);
          if (previous.type === 'attempt_result') {
            if (previous.data.request_id !== job.id || previous.data.outcome !== 'failed' ||
                previous.data.error?.code === 'RATE_LIMITED' || previous.seq !== job.last_attempt?.seq) throw storageError();
          } else if (!['run_started', 'run_resumed', 'page_result'].includes(previous.type)) throw storageError();
          // A resumed request can have a result from an earlier invocation.
          // Do not let a new start erase the last copy of a conflicting deadline.
          this.checkLastAttempt(source, job, previous);
          const update = this.db!.prepare('UPDATE jobs SET attempts=?,backend=?,last_attempt=NULL WHERE id=?')
            .run(event.data.attempt_count, event.data.backend, job.id);
          if (update.changes !== 1) throw storageError();
        } else if (event.type === 'attempt_result') {
          const previous = this.eventAt(event.seq - 1);
          const { request_id, backend, attempt_count } = event.data;
          if (previous.type !== 'attempt_started' || previous.data.request_id !== request_id ||
              previous.data.backend !== backend || previous.data.attempt_count !== attempt_count) throw storageError();
          const { source } = this.meta<FrozenRun>('config')!;
          const until = checkAttemptResult(source, event);
          if (source.mode === 'http') {
            const minimum = minimumAttemptRequests(source, event);
            required = this.requiredRequests + minimum;
            if (source.respect_robots_txt)
              plan = this.planRequests(minimum, checkedPolicy(event) ? policyOrigins(this.job(request_id).url) : []);
          }
          const update = this.db!.prepare(`UPDATE jobs SET last_attempt=? WHERE id=? AND status='pending'
            AND attempts=? AND backend=? AND last_attempt IS NULL`).run(text, request_id, attempt_count, backend);
          if (update.changes !== 1) throw storageError();
          this.noteTimeout(event.data.error);
          if (until) this.put('not_before', Math.max(this.notBefore, until));
        } else if (event.type === 'page_result') {
          // P1 commits one page at a time. All its fresh records must be
          // confirmed before P2 can acknowledge that exact page.
          const status = event.data.page_status === 'success' ? 'success' : 'failed';
          const marked = this.db!.prepare(`UPDATE jobs SET reported=1 WHERE id=? AND status=? AND reported=0
            AND NOT EXISTS (SELECT 1 FROM records WHERE acknowledged IS NOT 1)`).run(event.data.request_id, status);
          if (marked.changes !== 1) throw storageError();
          const row = this.db!.prepare('SELECT result FROM jobs WHERE id=? AND status=? AND reported=1')
            .get(event.data.request_id, status);
          if (!isDeepStrictEqual(event.data, journalValue(row?.result))) throw storageError();
        } else if (event.type === 'record_committed') {
          // IDs are contiguous and recovery checks the pending suffix. A
          // predecessor lookup also works on v4 journals without the index.
          const marked = this.db!.prepare(`UPDATE records SET acknowledged=1
            WHERE record_key=? AND content_hash=? AND acknowledged=0
            AND (id=1 OR (SELECT prev.acknowledged FROM records prev WHERE prev.id=records.id-1)=1)`)
            .run(event.data.record_key, event.data.content_hash);
          if (marked.changes !== 1) throw storageError();
          const row = this.db!.prepare('SELECT json FROM records WHERE record_key=? AND content_hash=? AND acknowledged=1')
            .get(event.data.record_key, event.data.content_hash);
          if (!isDeepStrictEqual(event.data, journalValue(row?.json))) throw storageError();
        } else if (event.type === 'run_finished' || event.type === 'run_paused') {
          if (this.pendingState !== undefined && !isDeepStrictEqual(event.data, this.pendingState)) throw storageError();
          this.put('lifecycle', event.data); this.put('paused_at', event.type === 'run_paused' ? (this.meta<number>('paused_at') || Date.parse(event.timestamp)) : 0);
        } else if (event.type === 'run_resumed') {
          // Later reads allow the budget to advance. At this boundary it
          // must still match exactly, and only the live writer knows its epoch.
          if (event.data.epoch !== this.epoch || event.data.elapsed_ms !== this.elapsed ||
              event.data.previous_state !== this.meta<RunSummary>('lifecycle')?.lifecycle_state) throw storageError();
          const pausedAt = this.pauseClock();
          if (pausedAt) this.put('paused_ms', this.paused + pauseDuration(pausedAt, event.timestamp));
          this.put('paused_at', 0); this.put('not_before', 0);
          this.put('lifecycle', runningLifecycle);
          if (this.notBefore !== 0) throw storageError();
        }
        // RETURNING can precede changes made by AFTER triggers. Check the
        // stored event after updating its companion row, before delivery.
        if (!this.db!.prepare('SELECT 1 FROM events WHERE seq=? AND json=?').get(event.seq, text)) throw storageError();
        if (event.type === 'attempt_started' || event.type === 'attempt_result') {
          const { request_id, attempt_count, backend } = event.data;
          if (!this.db!.prepare(`SELECT 1 FROM jobs WHERE id=? AND status='pending'
              AND attempts=? AND backend=? AND last_attempt IS ?`)
            .get(request_id, attempt_count, backend, event.type === 'attempt_started' ? null : text)) throw storageError();
          if (required !== undefined && Math.max(required, plan?.minimum ?? 0) > this.counter('network_requests')) throw storageError();
        }
        // Validate the new journal boundary before another event can hide
        // it. Reconstruct counts, warnings and clocks inside the transaction.
        if (event.type === 'run_resumed' || event.type === 'warning' ||
            event.type === 'run_finished' || event.type === 'run_paused') {
          this.verifyReadSummary(this.inspect());
        }
      }, progress);
      // A new attempt cannot spend earlier requests. Reopening alone can
      // still settle a failed attempt without making another request.
      plan?.commit();
      if (required !== undefined) this.requiredRequests = required;
      // The start is authoritative even if the derived log or delivery fails.
      progress?.onCommitted?.();
      await this.append(this.events, event, progress);
      // SQLite has committed, but syncing the event log may have taken time.
      // Report a changed output before delivering the transition to the caller.
      if (transition) this.checkOutputs();
    });
  }
  private writeElapsed(value: number, timedOut: boolean): void {
    this.put('elapsed_ms', Math.max(0, Math.ceil(value)));
    if (timedOut) this.put('run_timeout', true);
  }
  // Persist a proven deadline in the same transaction as its first durable
  // effect. The last page can empty the queue before timer cleanup runs.
  private noteTimeout(error: ErrorInfo | CollectorError | null): void {
    if (isRunTimeout(error) && this.meta('run_timeout') !== true)
      this.writeElapsed(this.meta<FrozenRun>('config')!.source.limits.run_timeout_ms, true);
  }
  setElapsed(value: number, timedOut = false): void {
    this.requireWriter();
    this.transaction(() => this.writeElapsed(value, timedOut));
  }
  private optionalTiming(key: string): number {
    const value = this.meta<unknown>(key);
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw storageError();
    return value;
  }
  paceAt(origin: string): number { return this.optionalTiming('pace:' + origin); }
  crawlDelay(origin: string): number { return this.optionalTiming('crawl_delay:' + origin); }
  setCrawlDelay(origin: string, ms: number): void {
    this.requireWriter();
    if (ms !== this.crawlDelay(origin)) this.transaction(() => this.put('crawl_delay:' + origin, ms));
  }
  setPace(origin: string, value: number): void {
    this.requireWriter();
    this.transaction(() => this.put('pace:' + origin, value));
  }
  private networkRequest(): void {
    this.transaction(() => this.put('network_requests', this.counter('network_requests') + 1));
  }
  admitNetworkRequest(check: () => void): void {
    this.requireWriter();
    check();
    this.requireWriter();
    this.networkRequest();
    // A slow COMMIT can outlive write permission or either deadline. If we
    // lost the writer, keep the durable charge and stop before dispatch.
    this.checkWriter();
    try { check(); this.requireWriter(); }
    catch (error) {
      this.transaction(() => {
        const count = this.counter('network_requests');
        if (!count) throw storageError();
        this.put('network_requests', count - 1);
        if (error instanceof CollectorError) this.noteTimeout(error);
      });
      throw error;
    }
  }
  // Record IDs start at one and are never reused. P2 acknowledges them in
  // order, so every pending row must belong to a single contiguous suffix.
  // Older v4 journals can run this query without the partial index.
  private inspectRecords() {
    const row = this.db!.prepare(`SELECT
      (SELECT COUNT(*) FROM records) AS total,
      (SELECT MIN(id) FROM records) AS first_id,
      (SELECT MAX(id) FROM records) AS last_id,
      (SELECT seq FROM sqlite_sequence WHERE name='records') AS high_water,
      COUNT(*) AS pending, MIN(id) AS first_pending,
      COUNT(*) FILTER (WHERE acknowledged IS NOT 0) AS invalid
      FROM records WHERE acknowledged IS NOT 1`).get()!;
    const total = Number(row.total), pending = Number(row.pending);
    if ((row.high_water ?? 0) !== total || (total && (row.first_id !== 1 || row.last_id !== total)) ||
        row.invalid !== 0 || (pending && row.first_pending !== total - pending + 1)) throw storageError();
    return { total, pending };
  }
  // Match the last delivery to the row acknowledged in the same transaction.
  // Full replay also validates payload content and recomputes its hash.
  private verifyRecordDelivery(id: number, data: Omit<CollectedRecord, 'payload'>, sourceId: string): void {
    const row = this.db!.prepare(`SELECT record_key, content_hash, json_remove(json,'$.payload') AS body
      FROM records WHERE id=? AND acknowledged=1 AND json_valid(json) AND json_type(json,'$.payload')='object'`).get(id);
    if (!row || data.run_id !== this.run_id || data.source_id !== sourceId || data.record_key !== row.record_key ||
        data.content_hash !== row.content_hash || !isDeepStrictEqual(data, journalValue(row.body))) throw storageError();
  }
  // Within a serial retry chain the previous result immediately precedes
  // the start. Follow at most max_attempts_per_request - 1 indexed entries.
  // Only full replay can attribute older attempts across a resume boundary.
  private checkPriorRetries(source: FrozenRun['source'], last: NonNullable<Job['last_attempt']>): number {
    let required = 0;
    while (last.data.attempt_count > 1) {
      const prior = this.eventAt(last.seq - 2);
      // After a restart the scheduler may finish a different pending job
      // before returning to this one. That page ends the contiguous chain.
      if (prior.type === 'run_resumed' || prior.type === 'page_result') break;
      if (prior.type !== 'attempt_result' || prior.data.request_id !== last.data.request_id ||
          prior.data.attempt_count !== last.data.attempt_count - 1) throw storageError();
      checkAttemptResult(source, prior);
      required += minimumAttemptRequests(source, prior);
      last = prior;
    }
    return required;
  }
  // Both short reads and replay reconstruct counts from these same rows.
  // Check the frozen seed prefix and the fields used by the summary in one
  // ordered scan. Replay additionally checks the complete event history.
  private inspectJobs({ source, request }: FrozenRun, lifecycle: Partial<RunSummary>, seq: number, mode: Inspection) {
    const queue: QueueEntry[] = [], parents: QueueParent[] = [];
    const seeds = [...new Set(request.seed_urls)];
    const order = backendOrder(source);
    const { limits } = source;
    const discovery = emptyDiscovery();
    const errors: Record<string, number> = {};
    const { total, pending } = this.inspectRecords();
    const counts = { requested_pages: request.seed_urls.length, unique_pages: 0, succeeded_pages: 0, failed_pages: 0,
      pending_pages: 0, records: total,
      attempts: 0, network_requests: this.counter('network_requests') };
    let extracted = 0, required = 0, totalLimitClaimed = false;
    // A short read cannot distinguish invocations. Count each proven
    // origin once across the snapshot and leave the boundaries to replay.
    const policies = new Set<string>();
    const artifactSizes = new Map<string, number>();
    const deadline = seq ? this.evidenceDeadline(source, true) : Infinity;
    let unreported: PageResult | undefined;
    for (const row of this.db!.prepare('SELECT * FROM jobs ORDER BY position').iterate()) {
      const job = this.decodeJob(row);
      const { id, url, depth, pagination_chain: chain, attempts, backend, last_attempt: last, status, result } = job;
      const position = counts.unique_pages++;
      if (row.position !== position || typeof row.url !== 'string' || id !== requestKey(source, url) ||
          row.depth !== depth || !Number.isInteger(depth) || depth < 0 || depth > limits.max_depth ||
          !Array.isArray(chain) || chain.length > 2 * position + 1 || chain.at(-1) !== id ||
          !chain.every(key => typeof key === 'string') || new Set(chain).size !== chain.length) throw storageError();
      if (position < seeds.length && (url !== seeds[position] || depth !== 0 || chain.length !== 1)) throw storageError();
      if (position >= seeds.length) checkDiscoveredTarget(source, url, chain.length === 1 ? 'link' : 'next');
      if (row.attempts !== attempts || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > limits.max_attempts_per_request ||
          (position >= limits.max_pages && (attempts || result)) ||
          (attempts === 0 ? backend !== null : !backendSchema.safeParse(backend).success)) throw storageError();
      // A summary only sees the latest backend. It cannot be further along
      // the configured order than one step per preceding attempt.
      if (backend) {
        const index = order.indexOf(backend);
        if (index < 0 || index >= attempts) throw storageError();
      }
      counts.attempts += attempts;
      // Only SQL NULL means absent. A serialized null or an empty string is
      // never written by attempt or page commits.
      if (row.last_attempt !== null && (!last || !eventSchema.safeParse(last).success || last.type !== 'attempt_result' ||
          last.run_id !== this.run_id || last.seq < 3 || last.seq > seq ||
          last.data.request_id !== id || last.data.attempt_count !== attempts ||
          last.data.backend !== backend)) throw storageError();
      if (last) {
        const until = checkAttemptResult(source, last);
        required += this.checkPriorRetries(source, last);
        if (until && last.seq === seq && until > this.notBefore) throw storageError();
      }
      // Retain fixed-size proofs, not a copy of every pagination chain.
      queue.push({ id, depth, lastSeq: last?.seq, prefix: chain.length > 1 ? hash(chain.slice(0, -1)) : undefined });
      if (source.mode === 'http' && source.respect_robots_txt && (result?.final_url || checkedPolicy(last))) {
        for (const origin of policyOrigins(url, result?.final_url)) policies.add(origin);
      }
      if (row.result === null) {
        checkHttpTarget(source, job, null, 'read');
        required += minimumAttemptRequests(source, last);
        if (status !== 'pending' || row.reported !== 0) throw storageError();
        counts.pending_pages++;
        continue;
      }
      if (!result || !pageSchema.safeParse(result).success ||
          status !== (result.page_status === 'success' ? 'success' : 'failed')) throw storageError();
      // Older journals can predate the timeout marker and final time charge.
      // Attempt limits, unlike the live timer signal, remain reconstructible.
      checkPageJob(result, job, source, 'read');
      checkEvidence(result, source, this.run_id, artifactSizes, deadline, last, 'history');
      this.rememberEvidence(result, artifactSizes);
      // A failed page has no intervening records. Its attempt is still
      // the tail before delivery, or is immediately followed by page_result.
      // A restart in between can settle the old error without a response.
      if (last && missingHttpResponse(source, result, last.data.error) &&
          (last.seq === seq || this.eventAt(last.seq + 1).type === 'page_result')) throw storageError();
      required += Math.max(minimumAttemptRequests(source, last), minimumPageRequests(source, result));
      if (status === 'success') {
        checkDiscoveryCounts(source, result, 'read');
        const d = result.discovery;
        if (d.enqueued || d.duplicates || d.queue_limited) {
          if (!last || !result.final_url) throw storageError();
          const finalKey = requestKey(source, result.final_url);
          parents.push({ seq: last.seq, id, finalKey, position, discovery: d,
            prefix: hash([...new Set([...chain, finalKey])]) });
        }
      }
      totalLimitClaimed ||= needsTotalLimit(result, limits);
      RecordLedger.checkPage(result, limits.max_records_per_page, total);
      extracted += result.record_count;
      if (row.reported !== 1) {
        // P1 commits a page before P2 delivers it. One page can still be due.
        if (row.reported !== 0 || unreported || (lifecycle.resumable === false && lifecycle.status !== 'cancelled')) throw storageError();
        unreported = result;
      }
      if (status === 'success') counts.succeeded_pages++;
      else counts.failed_pages++;
      for (const key of Object.keys(discovery) as Array<keyof typeof discovery>) discovery[key] += result.discovery[key];
      if (result.error) errors[result.error.code] = (errors[result.error.code] ?? 0) + 1;
    }
    required += policies.size;
    if (required > counts.network_requests ||
        counts.unique_pages !== seeds.length + discovery.enqueued || counts.unique_pages > limits.max_queued_urls ||
        counts.attempts > limits.max_total_attempts || counts.attempts > Math.max(0, seq - 1)) throw storageError();
    if (totalLimitClaimed && counts.attempts !== limits.max_total_attempts) throw storageError();
    if (total > extracted || pending > (unreported?.record_count ?? 0)) throw storageError();
    // Active runs are already protected from removal. Their retention check
    // and live writer summaries need no reconstruction of duplicate edges.
    const checkEdges = mode === 'resume' || mode === 'snapshot' || (mode === 'retention' && !lifecycle.resumable);
    const graph = this.verifyQueue(source, seeds, queue, parents, checkEdges);
    if (mode === 'resume') {
      this.pagination = graph;
      this.artifactSizes = artifactSizes;
      this.requiredRequests = required;
      this.invocationRequests = counts.network_requests;
    }
    return { counts, discovery, errors, unreported, pending, extracted, required };
  }
  inspect(mode: Inspection = 'summary'): RunSummary {
    return this.readJournal(() => this.inspectState(mode), mode === 'resume' ? 'resume' : 'summary');
  }
  private inspectState(mode: Inspection): RunSummary {
    // Existing v4 journals can predate this optional identity field.
    const storedId = this.meta<unknown>('run_id');
    if (storedId !== undefined && storedId !== this.run_id) throw storageError();
    const config = this.meta<FrozenRun>('config'); if (!config) throw storageError();
    const lifecycle = this.meta<Partial<RunSummary>>('lifecycle')!;
    if (lifecycle.lifecycle_state === 'running' && !isDeepStrictEqual(lifecycle, runningLifecycle)) throw storageError();
    const seq = this.seq;
    const { counts, discovery, errors, unreported, pending, extracted, required } = this.inspectJobs(config, lifecycle, seq, mode);
    // The warning commits before the ending. A crash in between can leave
    // it as the last event of a running journal. Early cooldown recovery
    // stays in that same epoch, whereas run_resumed starts a fresh one.
    if (seq && lifecycle.lifecycle_state === 'running') {
      // Preserve the actual envelope, including duplicate keys, for the same
      // parser used by replay. Keep large record payloads out of JS on reads.
      const row = this.db!.prepare(`SELECT json_extract(json,'$.type') AS type,
        CASE WHEN json_extract(json,'$.type')='record_committed' THEN
          CASE WHEN json_type(json,'$.data.payload')='object' THEN json_remove(json,'$.data.payload') END
        ELSE json END AS body FROM events WHERE seq=? AND json_valid(json)`).get(seq);
      const body = journalValue(row?.body);
      const event = row?.type === 'record_committed' ? recordDeliverySchema.parse(body) : eventSchema.parse(body);
      if (event.run_id !== this.run_id || event.seq !== seq || (event.type === 'run_started') !== (seq === 1) ||
          event.type === 'run_finished' || event.type === 'run_paused') throw storageError();
      if (event.type === 'run_resumed') {
        const { pause, since, warning } = this.beforeTransition(seq, config);
        if (event.data.config_hash !== config.config_hash || this.pauseClock(true) !== 0 ||
            event.data.previous_state !== (pause ? 'paused' : 'running') || event.data.elapsed_ms > this.elapsed ||
            (pause && (event.data.elapsed_ms !== pause.elapsed_ms ||
              this.paused !== pause.paused_ms + pauseDuration(since, event.timestamp)))) throw storageError();
        if (pause || warning) this.checkResumeProgress(pause, warning, counts, discovery, errors, required, unreported);
      }
      if (event.type === 'warning') {
        this.beforeTransition(seq, config, this.notBefore, event.data);
        if (!isRunTimeout(event.data) && this.meta('run_timeout') === true) throw storageError();
        addWarning(errors, event.data);
      }
      // Immediately after P1, only earlier pages can account for acknowledged
      // records. Their combined count is an upper bound because of deduplication.
      if (event.type === 'attempt_result' && unreported &&
          counts.records - pending > extracted - unreported.record_count) throw storageError();
      // P2 sends records before acknowledging their page in page_result.
      if (event.type === 'record_committed') {
        if (unreported?.page_status !== 'success' || pending >= unreported.record_count ||
            event.data.url !== unreported.final_url) throw storageError();
        this.verifyRecordDelivery(counts.records - pending, event.data, config.source.source_id);
      }
      if (event.type === 'attempt_started' || event.type === 'attempt_result' || event.type === 'page_result') {
        const row = this.db!.prepare('SELECT * FROM jobs WHERE id=?').get(event.data.request_id);
        if (!row) throw storageError();
        const job = this.decodeJob(row);
        if (event.type === 'page_result') {
          if (row.reported !== 1 || !isDeepStrictEqual(event.data, job.result)) throw storageError();
        } else if (row.reported !== 0 || job.attempts !== event.data.attempt_count || job.backend !== event.data.backend ||
            !isDeepStrictEqual(job.last_attempt, event.type === 'attempt_result' ? event : null)) throw storageError();
      }
    }
    const state = summarySchema.parse({ ...lifecycle, schema_version: '4', run_id: this.run_id,
      counts, discovery, errors, resumable: ['running','paused'].includes(lifecycle.lifecycle_state!), next_cursor: null,
      elapsed_ms: this.elapsed, paused_ms: this.paused, seq, not_before: this.notBefore ? new Date(this.notBefore).toISOString() : null,
      output: this.output, finished_at: lifecycle.finished_at ?? null });
    // Recovery rejects terminal runs before checking the ending, as it did
    // before short reads began reconstructing the last warning.
    if (mode === 'resume' && !state.resumable)
      throw new CollectorError('RESUME_INCOMPATIBLE', 'recovery', 'A terminal run cannot be resumed. Start a new run explicitly.');
    // A missing ending is rejected by verifyEnding. Never interpret the
    // surviving event as the transition that was lost.
    if (state.lifecycle_state !== 'running' && lifecycle.seq === seq) {
      const { pause, since, warning, rateLimited } = this.beforeTransition(seq, config, this.notBefore);
      if (rateLimited) checkRateLimitedEnding(state);
      if (warning) addWarning(state.errors, warning);
      if (pause) this.checkCooldown(pause, state);
      if (state.lifecycle_state === 'paused' && this.pauseClock(true) !== (since || this.pauseTimestamp(seq))) throw storageError();
      const timeout = this.recordedTimeout(config, state);
      if (!matchesEnding(state, config.source.limits, warning, timeout)) throw storageError();
    }
    return state;
  }
  async openForExport(dataDir: string): Promise<void> {
    return this.opening(dataDir, 'export', async root => {
      this.directory = await runDirectory(root, this.run_id);
      const journal = await singleFileState(join(this.directory, 'run.sqlite'));
      if (!journal) throw storageError();
      await this.lock.acquire(join(this.directory, 'writer.sqlite'), false);
      this.db = this.ownDatabase(journal, 'read');
      this.db.exec('PRAGMA busy_timeout=250; BEGIN;');
      if (this.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      if (this.db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok') throw storageError();
    });
  }
  exportSnapshot(): RunSummary {
    const state = this.inspect('snapshot');
    this.verifySnapshot(this.meta<FrozenRun>('config')!, state);
    return state;
  }
  private checkedRecord(sourceId: string, value: unknown, row?: Record<string, unknown>): CollectedRecord {
    const record = recordSchema.parse(value);
    if (record.run_id !== this.run_id || record.source_id !== sourceId || record.content_hash !== hash(record.payload) ||
        (row && (record.record_key !== row.record_key || record.content_hash !== row.content_hash))) throw storageError();
    return record;
  }
  *committedRecords(): Generator<CollectedRecord> {
    const sourceId = this.meta<FrozenRun>('config')!.source.source_id;
    for (const row of this.db!.prepare('SELECT record_key, content_hash, json FROM records ORDER BY id').iterate()) {
      try { yield this.checkedRecord(sourceId, journalValue(row.json), row); } catch { throw storageError(); }
    }
  }
  async snapshot(name: 'state.json', data: unknown): Promise<void> {
    this.requireWriter();
    if (name !== 'state.json') throw storageError();
    return this.writeSnapshot(name, data);
  }
  private async writeSnapshot(name: 'config.json' | 'state.json', data: unknown): Promise<void> {
    return this.owner.run(async () => {
      this.checkWriter();
      const path = join(this.directory, name + '.' + randomUUID() + '.tmp');
      try {
        const text = JSON.stringify(data);
        await writeAtomicFile(path, join(this.directory, name), file => file.writeFile(text + '\n'),
          name === 'state.json' ? this.stateRevision : { current: undefined },
          undefined, () => this.checkOutputs(name === 'state.json' ? 'state' : 'config'));
        this.checkWriter();
        // Only the live writer stages an ending. Retain the published
        // values, not an alias that could change during the next await.
        if (name === 'state.json' && this.phase === 'writer') this.pendingState = journalValue(text);
      }
      catch (error) { if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error; throw storageError(); }
    });
  }

  private async append(file: FileHandle | undefined, data: unknown, progress?: WriteProgress): Promise<void> {
    try {
      if (!file) throw storageError();
      const name = file === this.records ? 'records' : 'events';
      const before = this.logs[name].current;
      const writer = new CheckedWriter(file);
      await this.checkLog(name);
      await writer.writeFile(JSON.stringify(data) + '\n');
      const after = await file.stat({ bigint: true });
      if (!before || !sameFile(before, after)) throw storageError();
      await file.sync();
      await writer.verify(after, before.size);
      if (!unchanged(after, await singleFileState(join(this.directory, name + '.jsonl')))) throw storageError();
      this.checkWriter();
      this.logs[name].current = after;
      if (progress) progress.derived++;
    }
    catch { throw storageError(); }
  }
  close(): Promise<void> { return this.owner.close(); }
  static async read(runId: string, dataDir: string): Promise<RunSummary> {
    const store = new RunStore(runId);
    let result: RunSummary;
    try {
      store.directory = await runDirectory(dataDir, runId); const path = join(store.directory, 'run.sqlite');
      const journal = await singleFileState(path);
      if (!journal) throw storageError();
      store.db = store.ownDatabase(journal, 'read');
      store.db.exec('PRAGMA busy_timeout=250; BEGIN;');
      if (store.meta('format') !== 4) throw new CollectorError('RESUME_INCOMPATIBLE', 'storage', 'This version requires a v4 journal; use the matching reader for older runs.');
      result = store.inspect('snapshot');
      store.verifyReadSummary(result);
      checkDatabaseFile(path, journal);
    } catch (error) { return store.owner.fail(error); }
    await store.close();
    return result;
  }
  // P1 commits pages and records. P2 acknowledges each once, in record ID
  // order. An interrupted P1 may have a pending suffix without P2 events.
  // Keep only per-job facts in memory and stream the two large tables.
  private verifyHistory(config: FrozenRun, ledger: RecordLedger, state: RunSummary): CollectEvent | undefined {
    const progress = new JournalProgress(config.request, this.output);
    const jobs = new Map<string, { position: number; attempts: number; started: number; backend: BackendName | null;
      origins: string[]; responseAttempt: number; responseRequests: number;
      next: BackendName | undefined; last: string | null; page: string | null }>();
    const first = attemptBackend(config.source, null);
    const policies = new Set<string>();
    const robots = config.source.mode === 'http' && config.source.respect_robots_txt;
    for (const row of this.db!.prepare('SELECT id, url, position, attempts, result FROM jobs ORDER BY position').iterate()) {
      const page = row.result === null ? null : journalValue<PageResult>(row.result);
      if (page) ledger.include(page);
      jobs.set(String(row.id), { position: Number(row.position), attempts: 0, started: 0, backend: null,
        origins: robots && row.attempts ? policyOrigins(String(row.url), page?.final_url) : [],
        responseAttempt: page?.attempt_count ?? 0, responseRequests: page ? minimumPageRequests(config.source, page) : 0,
        next: first, last: null, page: null });
    }
    // P2 publishes one page at a time. Validate the unacknowledged suffix
    // against the same attempt as the already delivered prefix, even if a
    // run_resumed event separates the two.
    let validated: { id: string; url?: string; fresh: number } | undefined;
    const read = (row: Record<string, unknown>) => {
      const record = this.checkedRecord(config.source.source_id, journalValue(row.json), row);
      if (!validated || (validated.fresh && validated.url !== record.url)) throw storageError();
      ledger.accept(row.id, record);
      progress.records++;
      validated.url = record.url;
      validated.fresh++;
      return record;
    };
    // Older journals may stop after a failed attempt or page, before the
    // warning or even before page_result delivery. Require the full time charge too.
    let timeoutEvidence = false;
    let lastResumeWithTimeSeq = 0;
    // Each run processes one request at a time, even in a concurrent batch.
    // A failed attempt may retry that request before its page is committed.
    let activeRequest: string | undefined;
    // A rate limit ends dispatch even if the deadline has already passed.
    // Only a new invocation may retry, or settle an exhausted attempt budget.
    let rateLimited = false;
    const checkPage = (page: PageResult) => {
      if (rateLimited) throw storageError();
      const job = jobs.get(page.request_id)!;
      if (activeRequest !== undefined && (activeRequest !== page.request_id || job.last === null ||
          (page.page_status === 'success') !== !!validated)) throw storageError();
      activeRequest = undefined;
      // Recovery may deliver a page or rethrow an older attempt's error.
      // Its delivery sequence alone cannot prove a new deadline.
      if (isRunTimeout(page.error) && (!lastResumeWithTimeSeq || job.started > lastResumeWithTimeSeq))
        timeoutEvidence = true;
      // Deduplication can reuse earlier records, never records from a later page.
      if (page.page_status === 'success') {
        if (validated?.id !== page.request_id || !page.final_url ||
            (validated.fresh && validated.url !== page.final_url)) throw storageError();
        ledger.completePage(page);
      } else if (validated?.fresh) throw storageError();
      progress.page(page, config.source.limits);
    };
    let seq = 0, last: CollectEvent | undefined;
    let pausedAt = 0, pausedMs = 0, cooldown = 0;
    // TimeBudget can refund an active reservation at shutdown. Only compare
    // durable pause/resume boundaries, never wall time or attempt durations.
    let elapsed = 0, requests = 0;
    let warning: ErrorInfo | undefined;
    const timeout = this.recordedTimeout(config, state);
    const atLimit = state.elapsed_ms === config.source.limits.run_timeout_ms;
    const records = this.db!.prepare('SELECT id, record_key, content_hash, json, acknowledged FROM records ORDER BY id').iterate();
    try {
      for (const row of this.db!.prepare('SELECT seq, json FROM events ORDER BY seq').iterate()) {
        const event = eventSchema.parse(journalValue(row.json));
        if (last?.type === 'run_finished' || ++seq !== row.seq || event.seq !== seq || event.run_id !== this.run_id ||
            (event.type === 'run_started') !== (seq === 1)) throw storageError();
        const paused = last?.type === 'run_paused';
        // RF1 emits at most one run warning, after page processing. A
        // crash may lead straight to run_resumed without a prior ending.
        if (last?.type === 'warning' && event.type !== 'run_resumed' &&
            event.type !== 'run_paused' && event.type !== 'run_finished') throw storageError();
        if (paused && event.type !== 'run_resumed' && event.type !== 'run_paused' &&
            !(event.type === 'run_finished' && event.data.status === 'cancelled')) throw storageError();
        if (event.type === 'run_resumed') {
          if (event.data.config_hash !== config.config_hash || event.data.previous_state !== (paused ? 'paused' : 'running') ||
              event.data.elapsed_ms < elapsed || (paused && event.data.elapsed_ms !== elapsed)) throw storageError();
          elapsed = event.data.elapsed_ms;
          // Attempts cannot cross this boundary. Keep the validated page
          // for any record and page acknowledgements still due on replay.
          activeRequest = undefined;
          rateLimited = false;
          policies.clear();
          // A resume with time left rules out an earlier, unmarked timeout.
          // A resume at the limit must preserve evidence through further cuts.
          if (elapsed < config.source.limits.run_timeout_ms) {
            timeoutEvidence = false;
            lastResumeWithTimeSeq = seq;
          }
          pausedMs += pauseDuration(pausedAt, event.timestamp);
          pausedAt = cooldown = 0;
          warning = undefined;
        } else if (event.type === 'run_paused' || event.type === 'run_finished') {
          const data = event.data;
          const until = data.not_before ? Date.parse(data.not_before) : 0;
          // A second pause or cancellation without run_resumed can only
          // observe the same cooldown. No timer or backend has been started.
          // The settlement only describes the current epoch, never an earlier pause.
          if (rateLimited) checkRateLimitedEnding(data);
          if (!matchesEnding(data, config.source.limits, warning, seq === state.seq && timeout) ||
              data.seq !== seq || data.run_id !== this.run_id || data.paused_ms !== pausedMs || until < cooldown ||
              data.elapsed_ms < elapsed || data.counts.network_requests < requests ||
              (paused && (!cooldown || until !== cooldown || data.elapsed_ms !== elapsed || data.counts.network_requests !== requests)))
            throw storageError();
          if (event.type === 'run_paused') progress.pause(data, warning);
          if (event.type === 'run_paused' && !progress.awaitingPage) {
            // No committed page awaits delivery. An interrupted validation
            // without P1 cannot authorize records in the next epoch.
            if (validated?.fresh) throw storageError();
            validated = undefined;
          }
          elapsed = data.elapsed_ms;
          requests = data.counts.network_requests;
          cooldown = until;
          pausedAt = event.type === 'run_paused' ? pausedAt || Date.parse(event.timestamp) : 0;
        } else if (event.type === 'warning') {
          warning = event.data;
          if (isRunTimeout(warning)) timeoutEvidence = true;
          // A crash may leave the warning without an ending to validate it.
          else if (seq === state.seq && timeout) throw storageError();
          progress.warning(warning);
        }
        last = event;
        if (event.type === 'record_committed') {
          const record = records.next().value;
          if (!record || record.acknowledged !== 1 || !isDeepStrictEqual(event.data, read(record))) throw storageError();
        } else if (event.type === 'attempt_started' || event.type === 'attempt_result' || event.type === 'page_result') {
          const job = jobs.get(event.data.request_id);
          if (!job || job.page !== null) throw storageError();
          if (event.type === 'attempt_started') {
            // At the limit only previously committed output can be replayed.
            if (rateLimited || elapsed >= config.source.limits.run_timeout_ms) throw storageError();
            if (activeRequest !== undefined && (activeRequest !== event.data.request_id ||
                job.last === null || validated)) throw storageError();
            progress.attempt(job.position);
            if (validated?.fresh || event.data.attempt_count !== ++job.attempts || event.data.backend !== job.next) throw storageError();
            validated = undefined;
            activeRequest = event.data.request_id;
            job.started = seq;
            job.backend = event.data.backend;
            job.last = null;
          } else if (event.type === 'attempt_result') {
            const { error, outcome } = event.data;
            // Only records and pages are redelivered on resume. An attempt
            // result must have a start in the same invocation.
            if (activeRequest !== event.data.request_id || progress.awaitingPage || validated || job.last !== null ||
                event.data.attempt_count !== job.attempts || event.data.backend !== job.backend)
              throw storageError();
            const until = checkAttemptResult(config.source, event);
            // Count each attempt in its own interval, even if its result
            // was later overwritten by a retry or its page was delivered late.
            const final = event.data.attempt_count === job.responseAttempt;
            const pageRequests = final ? job.responseRequests : 0;
            progress.requiredRequests += Math.max(minimumAttemptRequests(config.source, event), pageRequests);
            // Earlier attempts can prove only the starting origin. Charge
            // the final origin here even when the page is delivered later.
            if (robots && (pageRequests || checkedPolicy(event))) {
              const prior = policies.size;
              if (pageRequests) for (const origin of job.origins) policies.add(origin);
              else policies.add(job.origins[0]!);
              progress.requiredRequests += policies.size - prior;
            }
            if (until) {
              rateLimited = true;
              cooldown = Math.max(cooldown, until);
            }
            if (isRunTimeout(error)) timeoutEvidence = true;
            // Keep the decision across run_resumed, even when the next
            // attempt has since replaced the original error in jobs.
            job.next = attemptBackend(config.source, job.backend, error);
            job.last = hash(event);
            if (outcome === 'valid') validated = { id: event.data.request_id, fresh: 0 };
          } else {
            checkPage(event.data);
            validated = undefined;
            job.page = hash(event.data);
          }
        }
      }
      for (const row of records) {
        if (row.acknowledged !== 0 || (last?.type === 'run_finished' && last.data.status !== 'cancelled')) throw storageError();
        read(row);
      }
    } finally { records.return?.(); }
    // The response can extend the deadline before its attempt is journaled,
    // so the event history is a lower bound, unlike the exact pause clock.
    if (this.pauseClock(state.lifecycle_state !== 'running') !== pausedAt || state.paused_ms !== pausedMs ||
        this.notBefore < cooldown || state.counts.network_requests < requests ||
        state.elapsed_ms < elapsed) throw storageError();
    ledger.finish(this.db!.prepare("SELECT seq FROM sqlite_sequence WHERE name='records'").get()?.seq);
    let unreported: PageResult | undefined;
    for (const row of this.db!.prepare('SELECT * FROM jobs').iterate()) {
      const job = this.decodeJob(row), history = jobs.get(job.id)!;
      if (job.attempts !== history.attempts || job.backend !== history.backend ||
          (job.last_attempt ? hash(job.last_attempt) : null) !== history.last ||
          row.reported !== Number(history.page !== null)) throw storageError();
      if (history.page !== null && (!job.result || history.page !== hash(job.result))) throw storageError();
      if (job.result && history.page === null) {
        if (unreported) throw storageError();
        unreported = job.result;
      }
    }
    // A validated attempt alone may still be waiting for P1. Once a record
    // exists, P1 must have committed its page in the very same transaction.
    if (unreported) checkPage(unreported);
    else if (validated?.fresh) throw storageError();
    progress.finish(state, warning);
    this.priorTimeout = timeout || (timeoutEvidence && atLimit);
    return last;
  }
  private duplicatePagination(): Map<string, string> {
    const duplicates = new Map<string, string>();
    const prefix = 'pagination_next:';
    for (const row of this.db!.prepare('SELECT key,value FROM meta WHERE key GLOB ?').iterate(prefix + '*')) {
      const id = String(row.key).slice(prefix.length);
      const edge = journalValue<{ target: string; checksum: string }>(row.value);
      if (typeof edge?.target !== 'string' || edge.checksum !== hash([id, edge.target])) throw storageError();
      duplicates.set(id, edge.target);
    }
    const count = this.meta<number>('pagination_next_count');
    if (duplicates.size !== (count === undefined ? 0 : count)) throw storageError();
    return duplicates;
  }

  private verifyQueue(source: FrozenRun['source'], seeds: readonly string[], queue: QueueEntry[], parents: QueueParent[], checkEdges: boolean): Pagination {
    const graph = new Pagination(), extraEdges: PaginationEdge[] = [];
    const duplicates = checkEdges ? this.duplicatePagination() : new Map<string, string>();
    const positions = new Map<string, number>();
    if (duplicates.size) queue.forEach(({ id }, i) => positions.set(id, i));
    // One handler per run. Each valid attempt commits one contiguous slice
    // before the next request starts, even when its P2 delivery is interrupted.
    // The scheduler need not visit jobs in their insertion order.
    let end = seeds.length, prior = 0;
    for (const parent of parents.sort((a, b) => a.seq - b.seq)) {
      const { seq, position, id, finalKey, discovery: d } = parent;
      const start = end;
      end += d.enqueued;
      if (seq <= prior || position >= start || end > queue.length ||
          (d.queue_limited && end !== source.limits.max_queued_urls)) throw storageError();
      prior = seq;
      const target = duplicates.get(id);
      if (target !== undefined) {
        // A duplicate next can refer to a later seed, but never to a job
        // first inserted by this page or a future page.
        const index = positions.get(target);
        if (index === undefined || index >= start || !discoveryKinds(source).pagination ||
            !d.duplicates || d.pagination_loops || d.pagination_rejected) throw storageError();
        // Seeds need no discovery prefix on admission. When reused as next,
        // they must meet the same rule as the other targets in inspectJobs.
        if (index < seeds.length) checkDiscoveredTarget(source, seeds[index]!, 'next');
        extraEdges.push({ id, finalKey, target });
        duplicates.delete(id);
      }
      const depth = queue[position]!.depth;
      for (let i = start; i < end; i++) {
        const child = queue[i]!;
        if (child.lastSeq !== undefined && child.lastSeq <= seq) throw storageError();
        if (child.prefix === undefined) {
          if (child.depth !== depth + 1) throw storageError();
          continue;
        }
        // Historical plugins could count repeated next controls past the cap.
        const repeated = source.extraction.adapter === 'plugin' && d.link_limited >= d.pagination_rejected;
        if (i !== start || child.depth !== depth || child.prefix !== parent.prefix || target !== undefined ||
            d.pagination_loops || (d.pagination_rejected && !repeated)) throw storageError();
        if (checkEdges) graph.add({ id, finalKey, target: child.id });
      }
    }
    if (duplicates.size) throw storageError();
    // A duplicate can point forward in queue order. Validate against all
    // original chains, including the jobs encountered after its source.
    for (const edge of extraEdges) {
      if (graph.closesLoop(edge)) throw storageError();
      graph.add(edge);
    }
    return graph;
  }
  // Hash the frozen values without applying defaults from a newer schema.
  // A crash before run_started leaves only the configuration as a reference.
  private verifyStart(config: FrozenRun, state: RunSummary): string | undefined {
    const { source, request, source_adapter } = config;
    // S3.1 and S3.2 predate source adapters. Absence and explicit null
    // have different digests; never retry a failed digest with fewer fields.
    const frozen = source_adapter === undefined ? { source, request } : { source, request, source_adapter };
    if (config.config_hash !== hash(frozen)) throw storageError();
    if (!state.seq) {
      if (this.db!.prepare('SELECT 1 FROM events LIMIT 1').get()) throw storageError();
      this.verifyInitial(config, state);
      return;
    }
    return this.startedAt(source.source_id, config);
  }
  private recordedTimeout(config: FrozenRun, state: RunSummary): boolean {
    const marker = this.meta<unknown>('run_timeout');
    const limit = config.source.limits.run_timeout_ms;
    // Rounding and reservations can reach the limit without a timeout.
    if (state.elapsed_ms > limit || (marker !== undefined &&
        (marker !== true || state.elapsed_ms !== limit || state.status === 'success'))) throw storageError();
    return marker === true;
  }
  private pauseClock(required = false): number {
    const value = this.meta<unknown>('paused_at');
    if (!required && value === undefined) return 0; // Before the first transition.
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw storageError();
    return value;
  }
  private checkCooldown(previous: RunSummary, next: RunSummary): void {
    // Without a resume, only an early retry or cancellation can follow a pause.
    if ((next.status !== null && next.status !== 'cancelled') || !previous.not_before ||
        previous.not_before !== next.not_before || previous.elapsed_ms !== next.elapsed_ms ||
        previous.paused_ms !== next.paused_ms || !isDeepStrictEqual(previous.counts, next.counts) ||
        !isDeepStrictEqual(previous.discovery, next.discovery) || !isDeepStrictEqual(previous.errors, next.errors) ||
        !isDeepStrictEqual(previous.output, next.output)) throw storageError();
  }
  private checkResumeProgress(pause: RunSummary | undefined, warning: ErrorInfo | undefined,
    counts: RunSummary['counts'], discovery: RunSummary['discovery'], errors: RunSummary['errors'],
    requiredRequests: number, unreported?: PageResult): void {
    const previousCounts = { ...counts }, previousErrors = { ...errors };
    // Before the next event, recovery can commit a failed page from an old
    // attempt. A pause tells us whether it already included that page. With
    // only a warning, count just the delivered pages for the collision check.
    if (unreported && unreported.page_status !== 'success' && (!pause || pause.counts.failed_pages < counts.failed_pages)) {
      previousCounts.failed_pages--;
      previousCounts.pending_pages++;
      const code = unreported.error?.code;
      if (code) {
        const total = previousErrors[code];
        if (!total) throw storageError();
        if (total === 1) delete previousErrors[code];
        else previousErrors[code] = total - 1;
      }
    }
    if (warning) addWarning(previousErrors, warning);
    if (!pause) return;
    // Reservations may advance after resume, but before the next attempt
    // all pages with responses must already be covered by the pause.
    const requests = pause.counts.network_requests;
    if (requests < requiredRequests || requests > counts.network_requests ||
        !isDeepStrictEqual(pause.counts, { ...previousCounts, network_requests: requests }) ||
        !isDeepStrictEqual(pause.errors, previousErrors) || !isDeepStrictEqual(pause.discovery, discovery) ||
        !isDeepStrictEqual(pause.output, this.output)) throw storageError();
  }
  private pauseTimestamp(seq: number): number {
    const last = this.db!.prepare("SELECT json_extract(json,'$.timestamp') AS timestamp FROM events WHERE seq=?").get(seq);
    if (typeof last?.timestamp !== 'string') throw storageError();
    return Date.parse(last.timestamp);
  }
  // Early retries during a cooldown retain the first pause timestamp and
  // any warning immediately before it. Inspect at most one preceding attempt.
  private beforeTransition(seq: number, config: FrozenRun, deadline?: number, warning?: ErrorInfo) {
    if (warning) checkRunWarning(warning);
    const prior = this.db!.prepare(`SELECT json_extract(json,'$.type') AS type,
      CASE WHEN json_extract(json,'$.type') IN ('run_paused','warning','attempt_result') THEN json END AS body
      FROM events WHERE seq=? AND json_valid(json)`);
    let pause: RunSummary | undefined, since = 0, rateLimited = false;
    while (--seq > 0) {
      const row = prior.get(seq);
      if (!row || row.type === 'run_finished' ||
          (warning && (row.type === 'warning' || row.type === 'run_paused'))) throw storageError();
      if (row.body === null) break;
      const event = eventSchema.parse(journalValue(row.body));
      if (event.seq !== seq || event.run_id !== this.run_id) throw storageError();
      if (event.type === 'warning') {
        checkRunWarning(event.data);
        warning = event.data;
        continue;
      }
      if (event.type === 'attempt_result') {
        const until = checkAttemptResult(config.source, event);
        rateLimited = until > 0;
        if (!isDeepStrictEqual(this.job(event.data.request_id).last_attempt, event)) throw storageError();
        // run_resumed has already reset the live deadline. A preceding pause
        // still describes the old epoch, even across multiple early retries.
        const bound = pause ? (pause.not_before ? Date.parse(pause.not_before) : 0) : deadline;
        if (bound !== undefined && until > bound) throw storageError();
        break;
      }
      if (event.type !== 'run_paused' || event.data.seq !== seq || event.data.run_id !== this.run_id ||
          !matchesEnding(event.data, config.source.limits)) throw storageError();
      if (pause) this.checkCooldown(event.data, pause);
      pause = event.data;
      since = Date.parse(event.timestamp) || since;
    }
    return { pause, since, warning, rateLimited };
  }
  // Short reads check the two journal boundaries in the existing transaction.
  // Full replay (resume, export, destructive cleanup) also checks every row.
  private verifyReadSummary(state: RunSummary, config = this.meta<FrozenRun>('config')!): string | undefined {
    const started = this.verifyStart(config, state);
    if (state.lifecycle_state === 'running') this.recordedTimeout(config, state);
    if (state.lifecycle_state !== 'paused' && this.pauseClock(state.lifecycle_state !== 'running') !== 0) throw storageError();
    if (state.lifecycle_state !== 'running') {
      const row = this.db!.prepare('SELECT json FROM events WHERE seq=?').get(state.seq);
      const last = eventSchema.parse(journalValue(row?.json));
      this.verifyEnding(state, last);
    }
    return started;
  }
  private verifyInitial(config: FrozenRun, state: RunSummary): void {
    // Only a freshly initialized journal may have no events.
    if (state.discovery.enqueued || state.lifecycle_state !== 'running' || state.elapsed_ms ||
        state.paused_ms || state.not_before || state.counts.attempts || state.counts.network_requests ||
        state.counts.records || state.counts.succeeded_pages || state.counts.failed_pages ||
        state.counts.pending_pages !== new Set(config.request.seed_urls).size) throw storageError();
  }
  private verifyEnding(state: RunSummary, last: CollectEvent): void {
    // The ending transaction stores the same summary in both places. Compare
    // it also to the reconstructed counts, output paths and budget clocks.
    if ((last.type !== 'run_finished' && last.type !== 'run_paused') || last.run_id !== this.run_id ||
        last.seq !== state.seq || !isDeepStrictEqual(last.data, this.meta('lifecycle')) ||
        !isDeepStrictEqual(last.data, state)) throw storageError();
  }
  private verifySnapshot(config: FrozenRun, state: RunSummary): string | undefined {
    const started = this.verifyStart(config, state);
    const ledger = new RecordLedger(config.source, state.counts.records);
    const last = this.verifyHistory(config, ledger, state);
    if (state.seq === 0) {
      if (last) throw storageError();
      return;
    }
    if (!last || last.seq !== state.seq) throw storageError();
    if (last.type !== 'run_finished' && last.type !== 'run_paused') {
      if (state.lifecycle_state !== 'running') throw storageError();
    } else this.verifyEnding(state, last);
    return started;
  }
  static async retentionInfo(runId:string,dataDir:string){
    const store=new RunStore(runId);
    let result;
    try{
      store.directory=await runDirectory(dataDir,runId);const path=join(store.directory,'run.sqlite');
      const journal = await singleFileState(path);
      if (!journal) throw storageError();
      store.db=store.ownDatabase(journal, 'read');store.db.exec('PRAGMA busy_timeout=0; BEGIN;');
      if(store.meta('format')!==4)throw storageError();
      const config=store.meta<FrozenRun>('config');if(!config)throw storageError();
      const source=sourceSchema.parse(config.source),state=store.inspect('retention');
      const started = state.resumable ? store.verifyReadSummary(state,config) : store.verifySnapshot(config,state);
      if(!started)throw storageError();
      const requestIds = state.resumable ? [] :
        store.db.prepare('SELECT id FROM jobs ORDER BY position').all().map(row => String(row.id));
      result = {state,requestIds,source_id:source.source_id,retention:source.retention??{retain_days:7},
        started_at:started,evidence:source.evidence};
      checkDatabaseFile(path, journal);
    }catch(error){return store.owner.fail(error);}
    await store.close();
    return result;
  }
}
function validateRunId(runId: string): void {
  if (!runIdSchema.safeParse(runId).success) throw new CollectorError('CONFIG_INVALID', 'storage', 'Invalid run_id.');
}
async function runDirectory(dataDir: string, runId: string): Promise<string> {
  validateRunId(runId); const root = await safeDirectory(dataDir, false);
  for (const path of [join(root, 'runs'), join(root, 'runs', runId)]) await noSymlink(path);
  return join(root, 'runs', runId);
}
export async function readRun(run_id: string, options: { data_dir: string }): Promise<RunSummary> {
  // Callers can reuse their collection options. Only inspect data_dir.
  let directory: unknown;
  try { directory = dataField(options, 'data_dir'); }
  catch { directory = undefined; }
  if (typeof directory !== 'string') throw new CollectorError('CONFIG_INVALID', 'storage', 'Expected an explicit data_dir string.');
  return RunStore.read(run_id, directory);
}
