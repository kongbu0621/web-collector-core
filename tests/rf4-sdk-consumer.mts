// Compile only. Keep this consumer usable with the RF4 package as well as
// the current one. Import through the published entry, never through src/.
import * as sdk from 'web-collector-core';

declare const data_dir: string, id: string, input: unknown, signal: AbortSignal;
const source: sdk.SourceConfig = sdk.validateConfig(input);
const request: sdk.CollectRequest = sdk.validateRequest(input, source);
const versions: Record<string, string> = sdk.versions();
const canonical: string = sdk.canonicalJson(input);
const digest: string = sdk.hash(input);

async function consume() {
  const registry: sdk.AdapterRegistry = await sdk.loadAdapterRegistry('adapters.json');
  const options: sdk.CollectOptions = { data_dir, source, signal, pause_signal: signal,
    browser_manifest: 'browsers.json', adapter_registry: registry };
  const minimal: sdk.ResumeOptions = { data_dir };
  const events: AsyncGenerator<sdk.CollectEvent> = sdk.collect(input, { data_dir, source: input });
  const resumed: AsyncGenerator<sdk.CollectEvent> = sdk.resume(id, minimal);
  sdk.collect(undefined, { source: {}, data_dir, adapter_registry: registry });
  sdk.collect(request, options);
  sdk.resume(id, options);
  for await (const event of events) {
    const seq: number = event.seq;
    // @ts-expect-error Delivery receipts stay internal to the channel.
    event.accepted;
    if (event.type === 'record_committed') {
      const record: sdk.CollectedRecord = event.data;
      const key: string = record.record_key;
    } else if (event.type === 'page_result') {
      const page: sdk.PageResult = event.data;
      const discovery: sdk.DiscoveryStats = page.discovery;
    } else if (event.type === 'run_finished' || event.type === 'run_paused') {
      const end: sdk.RunSummary = event.data;
    }
  }
  const snapshot: Promise<sdk.RunSummary> = sdk.readRun(id, minimal);
  const formats: sdk.ExportOptions['format'][] = ['jsonl', 'json', 'csv'];
  for (const format of formats) {
    const report: Promise<sdk.ExportReport> = sdk.exportRun(id, { data_dir, format });
    sdk.exportRun(id, { data_dir, format, signal, max_bytes: 1024 });
  }
  const cleanup: sdk.CleanupOptions = { data_dir, retain_days: 7, max_entries: 4, run_ids: [id], signal };
  sdk.planCleanup(cleanup);
  sdk.executeCleanup({ data_dir });
  const plan: sdk.CleanupReport = await sdk.planCleanup({ data_dir });
  const entries: sdk.CleanupEntry[] = plan.entries;
  const result: Promise<sdk.CleanupResult> = sdk.executeCleanup(cleanup);
  const caps = await sdk.capabilities();
  const resumeSupported: boolean = caps.features.resume;
  const browserAvailable: boolean = caps.backends.chromium.available;
}

const error = new sdk.CollectorError('STORAGE_ERROR', 'fixture', 'fixture');
const code: sdk.ErrorCode = error.code;
const detail: sdk.ErrorInfo = error.toJSON();

function parse(context: sdk.SourceAdapterContext): sdk.AdapterResult {
  const rule: sdk.BuiltinExtraction = { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] };
  const records: sdk.AdapterRecord[] = context.extract(rule);
  return { api_version: '1', validation: 'valid', records, links: [] };
}
const adapter: sdk.SourceAdapter = { api_version: '1', id: 'typed', version: '1', parse };
const asyncAdapter: sdk.SourceAdapter = { ...adapter, async parse(context) { return parse(context); } };
const binding: sdk.AdapterBinding = sdk.adapterBindingSchema.parse(input);

// Invalid calls must stay invalid even if the source and declarations change together.
// @ts-expect-error A new run requires a source.
sdk.collect(input, { data_dir });
// @ts-expect-error A resumed run still needs the data directory.
sdk.resume(id, {});
// @ts-expect-error Internal delivery state is not a public option.
sdk.resume(id, { data_dir, callerStopped: true });
// @ts-expect-error Only the supported export formats are accepted.
sdk.exportRun(id, { data_dir, format: 'xml' });
