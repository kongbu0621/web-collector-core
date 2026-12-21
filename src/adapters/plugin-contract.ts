import { z } from 'zod';
import type { sourceSchema } from '../contracts/schemas.js';
import { seedUrlSchema } from '../contracts/seed-url.js';
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
export const adapterBindingSchema = z.strictObject({ api_version: z.literal('1'), id: identifier, version: identifier,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), seeds_hash: z.string().regex(/^[a-f0-9]{64}$/) });
export const adapterManifestSchema = z.strictObject({ schema_version: z.literal('1'), adapters: z.array(z.strictObject({
  id: identifier, version: identifier, module: z.string().min(1).max(500), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  seed_urls: z.array(seedUrlSchema).max(1000).default([]),
})).min(1).max(32) });
export const adapterResultSchema = z.strictObject({ api_version: z.literal('1'), validation: z.enum(['valid','valid_empty']),
  records: z.array(z.strictObject({ id: z.union([z.string().min(1).max(8192), z.number().finite(), z.null()]), payload: z.record(z.string(), z.json()) })).max(10000),
  links: z.array(z.strictObject({ url: z.string().max(8192), kind: z.enum(['next','link']) })).max(10000).default([]),
});
export type AdapterBinding = z.infer<typeof adapterBindingSchema>;
export type AdapterResult = z.infer<typeof adapterResultSchema>;
export type AdapterRecord = AdapterResult['records'][number];
export type BuiltinExtraction = Exclude<z.input<typeof sourceSchema>['extraction'], {adapter:'plugin'}>;
export interface SourceAdapterContext {
  readonly page: Readonly<{url:string;status:number;media_type:string;text:string}>;
  readonly options: Readonly<Record<string, z.infer<ReturnType<typeof z.json>>>>;
  readonly limits: Readonly<{max_records_per_page:number;max_links_per_page:number}>;
  extract(rule: BuiltinExtraction): AdapterRecord[];
}
export interface SourceAdapter { api_version:'1'; id:string; version:string; parse(context:SourceAdapterContext): AdapterResult | Promise<AdapterResult> }
