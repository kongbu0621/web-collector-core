export { collect, resume, type CollectOptions, type ResumeOptions } from './core/collect.js';
export { capabilities, versions } from './core/capabilities.js';
export { validateConfig, validateRequest } from './config/index.js';
export { readRun } from './storage/run-store.js';
export { CollectorError } from './contracts/errors.js';
export { canonicalJson, hash } from './contracts/hash.js';
export { sourceSchema, requestSchema, eventSchema, recordSchema, pageSchema, summarySchema } from './contracts/schemas.js';
export type { SourceConfig, CollectRequest, CollectedRecord, CollectEvent, PageResult, RunSummary, ErrorInfo, ErrorCode } from './contracts/schemas.js';
export { exportRun, type ExportOptions } from './storage/export.js';
export { exportSchema } from './contracts/schemas.js';
export type { ExportReport, DiscoveryStats } from './contracts/schemas.js';
export { planCleanup, type CleanupOptions } from './storage/cleanup.js';
export { executeCleanup } from './storage/cleanup-execute.js';
export { cleanupSchema, cleanupResultSchema } from './contracts/schemas.js';
export type { CleanupEntry, CleanupReport, CleanupResult } from './contracts/schemas.js';

export { AdapterRegistry, loadAdapterRegistry } from './adapters/registry.js';
export { adapterManifestSchema, adapterBindingSchema, adapterResultSchema } from './adapters/plugin-contract.js';
export type { AdapterBinding, AdapterResult, AdapterRecord, SourceAdapter, SourceAdapterContext, BuiltinExtraction } from './adapters/plugin-contract.js';
