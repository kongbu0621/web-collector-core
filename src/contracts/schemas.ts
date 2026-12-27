import { z } from 'zod';
import { adapterBindingSchema } from '../adapters/plugin-contract.js';
import { seedUrlSchema } from './seed-url.js';
import { snapshotFields } from './data-fields.js';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
// Directory names are canonical lowercase UUIDs. A hex-shaped but invalid
// UUID must not turn an unknown directory into an invalid cleanup report.
export const runIdSchema = z.string().uuid().lowercase();
const fieldName = z.string().regex(/^(?!__proto__$|constructor$|prototype$)[a-zA-Z][a-zA-Z0-9_]{0,79}$/);
const fields = <T extends z.ZodType>(value: T) => z.record(fieldName, value);
const htmlField = z.strictObject({ selector: z.string().min(1).max(500), attribute: z.string().min(1).max(80).default('text') });
const path = z.array(z.string().max(200)).max(20);
export const backendSchema = z.enum(['impit', 'chromium', 'camoufox']);
export type BackendName = z.infer<typeof backendSchema>;
// Zod's object parser reads properties before refinements run. Intercept
// input in a Zod Core object constructor so shape, pick, extend, encode and
// nested/async parsing still use the same object contract.
function declaredObject<T extends z.core.$ZodShape>(shape: T, prepare?: (fields: Record<string, unknown>, shape: T) => void) {
  const Declared = z.core.$constructor<z.ZodObject<T, z.core.$strict>>('DeclaredObject', (schema, def) => {
    z.ZodObject.init(schema, def);
    const parse = schema._zod.parse;
    // A derived schema can refer to itself through a lazy shape getter.
    let keys: (string | symbol)[] | undefined;
    schema._zod.parse = (payload, ctx) => {
      if (!payload.value || typeof payload.value !== 'object' || Array.isArray(payload.value))
        return parse(payload, ctx);
      const fields = snapshotFields(payload.value, keys ??= Reflect.ownKeys(def.shape));
      if (!fields) {
        payload.issues.push({ code: 'custom', message: 'Expected own enumerable data fields.', input: payload.value });
        return payload;
      }
      prepare?.(fields, def.shape);
      payload.value = fields;
      return parse(payload, ctx);
    };
  });
  return new Declared({ type: 'object', shape, catchall: z.never() });
}

export const retentionSchema=declaredObject({retain_days:z.number().int().min(0).max(36500).default(7),source_max_days:z.number().int().min(0).max(36500).optional()});
const evidenceSchema = declaredObject({
  raw: z.boolean().default(false), screenshot: z.boolean().default(false),
  max_files: z.number().int().min(1).max(2000), max_bytes: z.number().int().min(1).max(1073741824),
  retain_seconds: z.number().int().min(1).max(31536000),
});
const evidenceKeys = Object.keys(evidenceSchema.shape);
const retentionKeys = Object.keys(retentionSchema.shape);

// partial() and required() wrap existing fields. An extension may replace
// the field entirely, in which case the new schema owns its parsing.
function policySchema(field: unknown) {
  while (field instanceof z.ZodOptional || field instanceof z.ZodExactOptional || field instanceof z.ZodNonOptional)
    field = field.unwrap();
  return field;
}

// Pin budgets and retention before any sibling (e.g. allowed_hosts) can be read.
export function snapshotPolicies(fields: Record<string, unknown>, shape: z.core.$ZodShape = sourceSchema.shape) {
  if (fields.limits !== undefined && policySchema(shape.limits) === sourceSchema.shape.limits)
    fields.limits = snapshotFields(fields.limits, limitKeys);
  if (fields.evidence !== undefined && policySchema(shape.evidence) === evidenceSchema)
    fields.evidence = snapshotFields(fields.evidence, evidenceKeys);
  if (fields.retention !== undefined && policySchema(shape.retention) === retentionSchema)
    fields.retention = snapshotFields(fields.retention, retentionKeys);
}

export const sourceSchema = declaredObject({
  schema_version: z.enum(['1', '2', '3', '4']),
  source_id: identifier,
  source_version: identifier.default('1'),
  retention: retentionSchema.optional(),
  allowed_hosts: z.array(z.string().min(1).max(253)).min(1).max(100),
  allowed_private_addresses: z.array(z.string().min(1).max(45)).max(32).default([]),
  mode: z.enum(['http', 'browser', 'stealth', 'auto']).default('http'),
  resource_hosts: z.array(z.string().min(1).max(253)).max(100).default([]),
  identify_collector: z.boolean().optional(),
  allowed_backends: z.array(backendSchema).min(1).max(3).default(['impit', 'chromium', 'camoufox']),
  session_ref: identifier.optional(),
  session_clear_on_auth_failure: z.boolean().optional(),
  session_idle_seconds: z.number().int().min(1).max(31536000).optional(),
  evidence: evidenceSchema.optional(),
  credential_ref: z.strictObject({ id: identifier, version: identifier }).optional(),
  http_request: z.discriminatedUnion('method', [
    z.strictObject({ method: z.literal('GET') }),
    z.strictObject({ method: z.literal('HEAD') }),
    z.strictObject({ method: z.literal('POST'), read_only: z.literal(true), idempotent: z.literal(true),
      endpoint: z.string().max(4096), json: fields(z.union([z.string().max(2048), z.number(), z.boolean(), z.null()])) }),
  ]).optional(),
  read_only_post_endpoints: z.array(z.strictObject({ host: z.string().min(1).max(253), path_prefix: z.string().regex(/^\/[^?#]+$/).max(500) })).max(20).default([]),
  browser: z.strictObject({
    headless: z.boolean().default(true),
    omit_assets: z.array(z.enum(['external', 'images'])).min(1).max(2).optional(),
    wait_selector: z.string().min(1).max(500).optional(),
    auth_selector: z.string().min(1).max(500).optional(),
    challenge_selector: z.string().min(1).max(500).optional(),
    actions: z.array(z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('click'), selector: z.string().min(1).max(500) }),
      z.strictObject({ type: z.literal('scroll'), pixels: z.number().int().min(-2000).max(2000) }),
    ])).max(20).default([]),
  }).default({ headless: true, actions: [] }),
  respect_robots_txt: z.boolean().default(true),
  http: z.strictObject({ browser: z.enum(['chrome', 'firefox']).default('chrome') }).default({ browser: 'chrome' }),
  extraction: z.discriminatedUnion('adapter', [
    z.strictObject({ adapter: z.literal('plugin'), id: identifier, version: identifier, options: z.record(z.string(), z.json()).default({}), required_fields: z.array(fieldName).max(100).default([]) }),
    z.strictObject({ adapter: z.literal('html'), item_selector: z.string().min(1).max(500).optional(),
      empty_selector: z.string().min(1).max(500).optional(), fields: fields(htmlField),
      required_fields: z.array(fieldName).min(1), id_field: fieldName.optional() }),
    z.strictObject({ adapter: z.literal('feed'),
      fields: fields(z.enum(['id','link','title','summary','content','content_type','content_url','published','updated','authors','categories'])).default({id:'id',link:'link',title:'title',summary:'summary',content:'content',content_type:'content_type',content_url:'content_url',published:'published',updated:'updated',authors:'authors',categories:'categories'}),
      required_fields: z.array(fieldName).max(100).default([]), id_field: fieldName.optional() }),
    z.strictObject({ adapter: z.literal('json'), records_path: path.default([]), fields: fields(path),
      required_fields: z.array(fieldName).min(1), id_field: fieldName.optional() }),
  ]),
  discovery: z.strictObject({
    link_selectors: z.array(z.string().min(1).max(500)).max(20).default([]),
    next_selector: z.string().min(1).max(500).optional(),
    json_links_path: path.min(1).optional(),
    json_next_path: path.min(1).optional(),
    json_cursor: z.strictObject({ path: path.min(1), parameter: fieldName }).optional(),
    include_path_prefixes: z.array(z.string().min(1).max(500)).min(1).max(20).default(['/']),
  }).optional(),
  limits: declaredObject({
    adapter_timeout_ms: z.number().int().min(10).max(60000).default(5000),
    max_adapter_output_bytes: z.number().int().min(1).max(16777216).default(4194304),
    max_pages: z.number().int().min(1).max(1000).default(100),
    max_depth: z.number().int().min(0).max(20).default(2),
    max_links_per_page: z.number().int().min(1).max(1000).default(100),
    max_queued_urls: z.number().int().min(1).max(10000).default(5000),
    concurrency: z.literal(1).default(1),
    max_attempts_per_request: z.number().int().min(1).max(10).default(3),
    retry_transient_errors: z.boolean().default(false),
    retry_base_ms: z.number().int().min(1).max(60000).default(1000),
    max_retry_delay_ms: z.number().int().min(1).max(300000).default(30000),
    max_total_attempts: z.number().int().min(1).max(3000).default(300),
    browser_timeout_ms: z.number().int().min(100).max(120000).default(30000),
    challenge_wait_ms: z.number().int().min(0).max(30000).default(3000),
    max_browser_requests: z.number().int().min(1).max(1000).default(200),
    http_timeout_ms: z.number().int().min(10).max(120000).default(30000),
    run_timeout_ms: z.number().int().min(10).max(3600000).default(900000),
    min_interval_ms: z.number().int().min(0).max(60000).default(1000),
    max_response_bytes: z.number().int().min(1).max(20971520).default(20971520),
    max_redirects: z.number().int().min(0).max(10).default(5),
    max_records_per_page: z.number().int().min(1).max(10000).default(1000),
  }).default({ adapter_timeout_ms: 5000, max_adapter_output_bytes: 4194304, max_pages: 100, max_depth: 2, max_links_per_page: 100, max_queued_urls: 5000, concurrency: 1, max_attempts_per_request: 3, retry_transient_errors: false, retry_base_ms: 1000, max_retry_delay_ms: 30000, max_total_attempts: 300, browser_timeout_ms: 30000, challenge_wait_ms: 3000, max_browser_requests: 200, http_timeout_ms: 30000,
    run_timeout_ms: 900000, min_interval_ms: 1000, max_response_bytes: 20971520, max_redirects: 5, max_records_per_page: 1000 }),
  output: z.strictObject({ format: z.literal('jsonl').default('jsonl'), retain_raw: z.literal(false).default(false) })
    .default({ format: 'jsonl', retain_raw: false }),
}, snapshotPolicies);
const limitKeys = Object.keys(sourceSchema.shape.limits.unwrap().shape);
export const requestSchema = z.strictObject({
  schema_version: z.enum(['1', '2', '3', '4']), source_id: identifier,
  seed_urls: z.array(seedUrlSchema).min(1).max(1000),
});
export const errorCodeSchema = z.enum(['CONFIG_INVALID', 'CAPABILITY_UNAVAILABLE', 'POLICY_DENIED',
  'AUTH_REQUIRED', 'RATE_LIMITED', 'BLOCKED', 'HUMAN_REQUIRED', 'NETWORK_ERROR', 'TLS_ERROR', 'TIMEOUT',
  'REDIRECT_LIMIT', 'CONTENT_TOO_LARGE', 'CONTENT_INVALID', 'PARSE_ERROR', 'BROWSER_CRASH',
  'BUDGET_EXCEEDED', 'STORAGE_ERROR', 'RESUME_INCOMPATIBLE', 'PAUSED', 'CANCELLED', 'HTTP_ERROR', 'INTERNAL_ERROR']);
export const errorSchema = z.strictObject({ code: errorCodeSchema, stage: z.string(), retryable: z.boolean(),
  attempt_count: z.number().int().nonnegative(), backend: backendSchema.nullable(),
  message: z.string(), retry_after_ms: z.number().nonnegative().nullable() });
export const recordSchema = z.strictObject({ schema_version: z.literal('4'), run_id: z.string().uuid(),
  record_key: z.string().regex(/^[a-f0-9]{64}$/), source_id: identifier, source_record_id: z.string().nullable(),
  url: z.string(), collected_at: z.string().datetime(), published_at: z.null(),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/), payload: z.record(z.string(), z.json()) });
export const discoveryStatsSchema = z.strictObject({
  enqueued: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative(),
  excluded_scope: z.number().int().nonnegative(), invalid_urls: z.number().int().nonnegative(),
  depth_limited: z.number().int().nonnegative(), queue_limited: z.number().int().nonnegative(),
  pagination_rejected: z.number().int().nonnegative(),
  link_limited: z.number().int().nonnegative(), pagination_loops: z.number().int().nonnegative(),
});
export type DiscoveryStats = z.infer<typeof discoveryStatsSchema>;
export const pageSchema = z.strictObject({ request_id: z.string(), url: z.string(), final_url: z.string().nullable(),
  backend: backendSchema, attempt_count: z.number().int().nonnegative(), http_status: z.number().int().nullable(),
  page_status: z.enum(['success', 'failed', 'cancelled']), validation: z.enum(['valid', 'valid_empty', 'invalid', 'not_run']),
  depth: z.number().int().nonnegative(), discovery: discoveryStatsSchema,
  evidence: z.strictObject({
    files: z.array(z.strictObject({ kind: z.enum(['raw','png']), path: z.string(), bytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/), expires_at: z.string().datetime() })).max(2),
    omitted: z.array(z.strictObject({ kind: z.enum(['raw','png']), reason: z.enum(['capacity','not_applicable']) })).max(2),
  }).optional(),
  record_count: z.number().int().nonnegative(), error: errorSchema.nullable() });
export const summarySchema = z.strictObject({ schema_version: z.literal('4'), run_id: z.string().uuid(),
  lifecycle_state: z.enum(['running', 'paused', 'completed', 'failed', 'cancelled']), status: z.enum(['success', 'partial', 'failed', 'cancelled']).nullable(),
  coverage: z.enum(['complete', 'capped', 'unknown']), stop_reason: z.string(),
  counts: z.strictObject({ requested_pages: z.number().int(), unique_pages: z.number().int(), succeeded_pages: z.number().int(),
    failed_pages: z.number().int(), pending_pages: z.number().int(), records: z.number().int(), attempts: z.number().int(), network_requests: z.number().int() }),
  discovery: discoveryStatsSchema,
  errors: z.record(z.string(), z.number().int()), resumable: z.boolean(), next_cursor: z.null(),
  elapsed_ms: z.number().int().nonnegative(), paused_ms: z.number().int().nonnegative(), seq: z.number().int().nonnegative(),
  not_before: z.string().datetime().nullable(),
  output: z.strictObject({ records: z.string(), events: z.string() }), finished_at: z.string().datetime().nullable() });
export const terminalSchema = summarySchema.extend({ lifecycle_state: z.enum(['completed', 'failed', 'cancelled']), status: z.enum(['success', 'partial', 'failed', 'cancelled']), resumable: z.literal(false), finished_at: z.string().datetime() });
export const pausedSchema = summarySchema.extend({ lifecycle_state: z.literal('paused'), status: z.null(), resumable: z.literal(true), finished_at: z.null() });
const envelope = { schema_version: z.literal('4'), run_id: z.string().uuid(), seq: z.number().int().positive(), timestamp: z.string().datetime() };
export const recordEnvelopeSchema = z.strictObject({ ...envelope, type: z.literal('record_committed') });
export const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...envelope, type: z.literal('run_started'), data: z.strictObject({ config_hash: z.string(), source_id: identifier,
    source_version: identifier, source_adapter: adapterBindingSchema.nullable().optional(), adapter_version: z.enum(['s3.1', 's3.2', 's4.0', 's4.1', 's4.2', 's4.3', 's4.3.1', 's4.3.2', 's4.3.3', 's4.3.4', 's4.3.5', 's4.3.6', 'rf1', 'rf2a', 'rf2b', 'rf2c', 'rf2d', 'rf2e', 'rf2f', 'rf3', 's52', 's53', 's54', 's54.1', 's54.2']), hash_algorithm: z.literal('sha256'),
    normalization_version: z.literal('sorted-json-v1'), versions: z.record(z.string(), z.string()),
    lifecycle_state: z.literal('running'), status: z.null() }) }),
  z.strictObject({ ...envelope, type: z.literal('run_resumed'), data: z.strictObject({ config_hash: z.string(), epoch: z.string().uuid(), previous_state: z.enum(['running', 'paused']), elapsed_ms: z.number().int().nonnegative() }) }),
  z.strictObject({ ...envelope, type: z.literal('attempt_started'), data: z.strictObject({ request_id: z.string(), backend: backendSchema, attempt_count: z.number().int().positive() }) }),
  z.strictObject({ ...envelope, type: z.literal('attempt_result'), data: z.strictObject({ request_id: z.string(), backend: backendSchema, attempt_count: z.number().int().positive(), duration_ms: z.number().int().nonnegative(), browser_version: z.string().nullable(), outcome: z.enum(['valid', 'failed']), error: errorSchema.nullable(), not_before: z.string().datetime().nullable() }) }),
  recordEnvelopeSchema.extend({ data: recordSchema }),
  z.strictObject({ ...envelope, type: z.literal('page_result'), data: pageSchema }),
  z.strictObject({ ...envelope, type: z.literal('warning'), data: errorSchema }),
  z.strictObject({ ...envelope, type: z.literal('run_paused'), data: pausedSchema }),
  z.strictObject({ ...envelope, type: z.literal('run_finished'), data: terminalSchema }),
]);
export type SourceConfig = z.infer<typeof sourceSchema>;
export type CollectRequest = z.infer<typeof requestSchema>;
export type ErrorCode = z.infer<typeof errorCodeSchema>;
export type ErrorInfo = z.infer<typeof errorSchema>;
export type CollectedRecord = z.infer<typeof recordSchema>;
export type PageResult = z.infer<typeof pageSchema>;
export type RunSummary = z.infer<typeof summarySchema>;
export type CollectEvent = z.infer<typeof eventSchema>;

export const exportSchema = z.strictObject({
  schema_version: z.literal('4'), run_id: z.string().uuid(), export_id: z.string().uuid(),
  format: z.enum(['jsonl', 'json', 'csv']), path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(), records: z.number().int().nonnegative(), snapshot_seq: z.number().int().nonnegative(),
  run_state: summarySchema.shape.lifecycle_state, run_status: summarySchema.shape.status, coverage: summarySchema.shape.coverage,
  csv_formula_escaped: z.boolean(), created_at: z.string().datetime(),
});
export type ExportReport = z.infer<typeof exportSchema>;

export const cleanupEntrySchema = z.strictObject({
  run_id: z.string().uuid().nullable(), paths: z.array(z.string()), decision: z.enum(['candidate', 'protected']),
  reason: z.enum(['expired','not_expired','active_or_resumable','busy','invalid_journal','unsafe_entry','unknown_entry','scan_limit','out_of_scope','unreadable','not_selected','cleanup_pending','cleanup_completed','invalid_cleanup_record']),
  bytes: z.number().int().nonnegative().nullable(), files: z.number().int().nonnegative().nullable(), eligible_after: z.string().datetime().nullable(),
  lifecycle_state: summarySchema.shape.lifecycle_state.nullable(), snapshot_seq: z.number().int().nonnegative().nullable(),
  source_id: identifier.nullable().optional(), local_retain_days:z.number().int().nonnegative().nullable().optional(),source_max_days:z.number().int().nonnegative().nullable().optional(),
});
export const cleanupSchema = z.strictObject({
  schema_version: z.literal('4'), operation: z.literal('cleanup_preview'), dry_run: z.literal(true), execution_supported: z.boolean(), advisory: z.literal(true),
  generated_at: z.string().datetime(), retain_days: z.number().int().nonnegative(), max_entries: z.number().int().positive(), scanned_entries: z.number().int().nonnegative(), scan_complete: z.boolean(),
  totals: z.strictObject({candidates: z.number().int().nonnegative(), protected: z.number().int().nonnegative(), estimated_reclaimable_bytes: z.number().int().nonnegative()}),
  entries: z.array(cleanupEntrySchema),
});
export type CleanupEntry = z.infer<typeof cleanupEntrySchema>;
export type CleanupReport = z.infer<typeof cleanupSchema>;
export const cleanupResultSchema=z.strictObject({
  schema_version:z.literal('4'),operation:z.literal('cleanup_execute'),dry_run:z.literal(false),status:z.enum(['completed','partial','cancelled']),
  generated_at:z.string().datetime(),scan_complete:z.boolean(),
  totals:z.strictObject({deleted_runs:z.number().int().nonnegative(),protected:z.number().int().nonnegative(),pending:z.number().int().nonnegative(),failed:z.number().int().nonnegative(),deleted_bytes:z.number().int().nonnegative(),deleted_files:z.number().int().nonnegative()}),
  entries:z.array(z.strictObject({run_id:z.string().uuid().nullable(),paths:z.array(z.string()),outcome:z.enum(['deleted','protected','pending','failed']),reason:z.string(),receipt_path:z.string().nullable(),bytes:z.number().int().nonnegative(),files:z.number().int().nonnegative()})),
});
export type CleanupResult=z.infer<typeof cleanupResultSchema>;
