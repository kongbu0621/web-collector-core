import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {adapterManifest,pluginSource} from '../tests/plugin-fixture.mjs';
import { feedFixture, feedSource } from '../tests/feed-fixture.mjs';
import { discoveryFixture, discoverySource } from '../tests/discovery-fixture.mjs';
import { fixture, source } from '../tests/fixture.mjs';
import { trustedFixture } from '../tests/tls/trusted-fixture.mjs';
import { browserInventory, json } from './dependency-inventory.mjs';
import { checkUninstalled, consumerVerifier, dataDigest } from './consumer-lifecycle.mjs';
import { cleanupVerifier } from './consumer-cleanup.mjs';
import { checkDelivery, checkPagedExport, checkReinstalledHistory, checkRun, pauseAfterRecord } from './cli-delivery.mjs';
import { checkBrowserRun, probeEvidence } from './browser-acceptance.mjs';
import { decodeJson } from './install-browsers.mjs';
import { verifyPackagedBuild, verifySdkConsumer } from './architecture.mjs';

const exec = promisify(execFile);
const npm = async args => exec(process.env.npm_execpath ? process.execPath : 'npm',
  process.env.npm_execpath ? [process.env.npm_execpath, ...args] : args,
  { maxBuffer: 4 * 1024 * 1024, timeout: 120000, encoding: 'utf8' });
{
  await using resources = new AsyncDisposableStack();
  const temporary = await mkdtemp(join(tmpdir(), 'collector-package-'));
  resources.defer(() => rm(temporary, { recursive: true, force: true }));
  const ownSite = site => resources.adopt(site, value => value.close());
  // Check the SDK's contract list, even if a schema disappeared from both
  // the source directory and the archive.
  await exec(process.execPath, ['scripts/generate-schemas.mjs', '--check']);
  const { stdout } = await npm(['pack', '--json', '--pack-destination', temporary]);
  const [pack] = JSON.parse(stdout);
  assert.ok(pack.files.some(file => file.path === 'dist/cli/index.js'));
  assert.ok(pack.files.some(file => file.path === 'dist/index.d.ts'));
  assert.ok(pack.files.every(file => /^(dist\/|schemas\/|examples\/|docs\/|README.md$|LICENSE$|package.json$|browsers\.lock\.json$|browser-locks\/(?:win32-x64|linux-arm64)\.json$|scripts\/install-browsers.mjs$)/.test(file.path)), 'Package contains unexpected runtime/test files');
  const consumer = join(temporary, 'consumer'); await mkdir(consumer);
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const tarball = await readFile(join(temporary, pack.filename));
  await npm(['install', '--prefix', consumer, '--package-lock=true', '--lockfile-version=3', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, pack.filename)]);
  const installed = join(consumer, 'node_modules', 'web-collector-core');
  const inspect = consumerVerifier(consumer, join(temporary, pack.filename), tarball);
  const installation = inspect();
  await browserInventory(join(installed, 'browsers.lock.json'));
  await browserInventory(join(installed, 'browser-locks/win32-x64.json'), 'win32-x64');
  await browserInventory(join(installed, 'browser-locks/linux-arm64.json'), 'linux-arm64');
  const cli = join(installed, 'dist', 'cli', 'index.js');
  const bin = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')).bin;
  assert.equal(bin?.['web-collector'], 'dist/cli/index.js', 'Missing or incorrect web-collector command');
  const command = join(consumer, 'node_modules', '.bin', 'web-collector');
  // A path allowlist alone also accepts an archive missing the installer
  // or a public contract. Check the bytes the new consumer actually got.
  const assets = ['scripts/install-browsers.mjs', 'browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json', 'examples/python-consumer.py',
    ...(await readdir('schemas')).filter(name => name.endsWith('.schema.json')).map(name => 'schemas/' + name)];
  for (const path of assets) {
    assert.ok(pack.files.some(file => file.path === path), 'Missing packaged file: ' + path);
    assert.ok((await readFile(join(installed, path))).equals(await readFile(path)), 'Installed file differs: ' + path);
  }
  const buildFiles = verifyPackagedBuild(process.cwd(), pack.files, installed);
  const rf4 = join(consumer, 'rf4-sdk-consumer.mts');
  await copyFile(new URL('../tests/rf4-sdk-consumer.mts', import.meta.url), rf4);
  verifySdkConsumer(rf4, join(installed, 'dist', 'index.d.ts'));
  const imported = await exec(process.execPath, ['--input-type=module', '-e', 'import {capabilities} from "web-collector-core"; console.log(JSON.stringify(await capabilities()));'], { cwd: consumer, encoding: 'utf8' });
  const capabilities = JSON.parse(imported.stdout);
  assert.equal(capabilities.milestone, 'v0.1');
  assert.equal(capabilities.backends.impit.available, true);
  const installedSdk = await import(pathToFileURL(join(installed, 'dist', 'index.js')).href);
  const site = ownSite(await fixture());
  const config = join(temporary, 'source.json'), request = join(temporary, 'request.json'), data_dir = join(temporary, 'data');
  await writeFile(config, JSON.stringify(source()));
  await writeFile(request, JSON.stringify({ schema_version: '1', source_id: 'fixture', seed_urls: [site.base + '/ok'] }));
  const collectArgs = ['collect', '--source', config, '--request', request, '--data-dir', data_dir];
  const invocation = process.platform === 'win32' ? [process.execPath, [cli, ...collectArgs]] : [command, collectArgs];
  const result = await exec(...invocation, { cwd: consumer, encoding: 'buffer', timeout: 10000 });
  const events = await checkDelivery(result.stdout, data_dir, installedSdk);
  // Keep the original deliveries, excluding the two tasks deliberately
  // removed by the CLI and SDK cleanup checks. Later fault cases edit copies.
  const history = [];
  function remember(events) {
    const { summary, records } = checkRun(events);
    history.push(structuredClone({ events, summary, records }));
  }
  function rememberPython(records, summaries) {
    for (const summary of summaries)
      history.push({ summary, records: records.filter(row => row.run_id === summary.run_id) });
  }
  remember(events);
  assert.equal(events.at(-1).data.status, 'success');
  const record = events.find(event => event.type === 'record_committed').data;
  assert.equal(record.payload.title, '测试项目 Café');
  // Exercise the public recovery API through the relocated CLI, not repository imports.
  await writeFile(config, JSON.stringify(source({ limits: { min_interval_ms: 250, http_timeout_ms: 5000 } })));
  await writeFile(request, JSON.stringify({ schema_version: '3', source_id: 'fixture', seed_urls: [site.base + '/ok', site.base + '/slow'] }));
  const pauseOutput = await pauseAfterRecord(exec(process.execPath, [cli, ...collectArgs],
    { cwd: consumer, encoding: 'buffer', timeout: 15000, killSignal: 'SIGKILL' }));
  const beforeResume = await checkDelivery(pauseOutput, data_dir, installedSdk, { paused: true });
  const paused = beforeResume.at(-1).data;
  assert.equal(paused.counts.records, 1);
  assert.equal(paused.counts.pending_pages, 1);
  const resumed = await exec(process.execPath, [cli, 'resume', '--run-id', paused.run_id, '--data-dir', data_dir],
    { cwd: consumer, encoding: 'buffer', timeout: 15000 });
  const completed = await checkDelivery(Buffer.concat([pauseOutput, resumed.stdout]), data_dir, installedSdk,
    { resumeAfter: beforeResume.length });
  assert.equal(completed.at(-1).data.status, 'success');
  assert.equal(completed.at(-1).data.counts.records, 2);
  remember(completed);
  const paginationSite = ownSite(await discoveryFixture());
  await writeFile(config, JSON.stringify(discoverySource({ discovery: { next_selector: '.next' } })));
  await writeFile(request, JSON.stringify({ schema_version: '4', source_id: 'discovery', seed_urls: [paginationSite.base + '/pages'] }));
  const paged = await exec(process.execPath, [cli, 'collect', '--source', config, '--request', request, '--data-dir', data_dir], { cwd: consumer, encoding: 'buffer', timeout: 15000 });
  const pagedEvents = await checkDelivery(paged.stdout, data_dir, installedSdk);
  assert.equal(pagedEvents[0].data.source_id, 'discovery');
  assert.equal(pagedEvents.at(-1).data.status, 'success'); assert.equal(pagedEvents.at(-1).data.counts.records, 3);
  const pagedRun = checkRun(pagedEvents);
  assert.deepEqual(pagedRun.records.map(row => row.payload.title), ['Page 1', 'Page 2', 'Page 3']);
  const pagedDir = join(data_dir, 'runs', pagedRun.id);
  const beforeExport = dataDigest(pagedDir);
  const exported = new Map();
  for (const format of ['jsonl', 'json', 'csv']) {
    const result = await exec(process.execPath, [cli, 'export', '--run-id', pagedEvents[0].run_id, '--data-dir', data_dir, '--format', format], { cwd: consumer, encoding: 'buffer', timeout: 10000 });
    const report = installedSdk.exportSchema.parse(decodeJson(result.stdout, 'export', false));
    const name = checkPagedExport(data_dir, pagedRun, format, report);
    exported.set(name, report.sha256);
    assert.ok(dataDigest(pagedDir) === beforeExport, 'Export changed the source run');
  }
  const feedSite = ownSite(await feedFixture());
  await writeFile(config, JSON.stringify(feedSource()));
  await writeFile(request, JSON.stringify({schema_version:'4',source_id:'feed-fixture',seed_urls:[feedSite.base+'/rss',feedSite.base+'/atom']}));
  const feed = await exec(process.execPath, [cli,'collect','--source',config,'--request',request,'--data-dir',data_dir], {cwd:consumer,encoding:'buffer',timeout:15000});
  const feedEvents = await checkDelivery(feed.stdout, data_dir, installedSdk);
  assert.equal(feedEvents[0].data.source_id, 'feed-fixture');
  assert.equal(feedEvents.at(-1).data.status,'success');assert.equal(feedEvents.at(-1).data.counts.records,2);
  assert.deepEqual(feedEvents.filter(e=>e.type==='record_committed').map(e=>e.data.source_record_id),['0','urn:job:1']);
  const cleanupTarget = feedEvents[0].run_id;
  const cleanups = cleanupVerifier(data_dir, [feedEvents, pagedEvents], exported, [events, completed]);
  const preview = await exec(process.execPath, [cli, 'cleanup', '--data-dir', data_dir, '--dry-run'],
    { cwd: consumer, encoding: 'buffer', timeout: 15000 });
  cleanups.preview(installedSdk.cleanupSchema.parse(decodeJson(preview.stdout, 'cleanup preview', false)));
  const preserved = await exec(process.execPath, [cli, 'inspect', '--run-id', cleanupTarget, '--data-dir', data_dir],
    { cwd: consumer, encoding: 'buffer', timeout: 10000 });
  assert.deepEqual(decodeJson(preserved.stdout, 'inspect', false), feedEvents.at(-1).data);
  cleanups.unchanged();
  function checkCleanup(output) {
    cleanups.applied(installedSdk.cleanupResultSchema.parse(decodeJson(output, 'cleanup result', false)));
  }
  const applied=await exec(process.execPath,[cli,'cleanup','--data-dir',data_dir,'--apply','--retain-days','0','--run-id',cleanupTarget],{cwd:consumer,encoding:'buffer',timeout:15000});
  checkCleanup(applied.stdout);
  await assert.rejects(()=>exec(process.execPath,[cli,'export','--data-dir',data_dir,'--run-id',cleanupTarget],{cwd:consumer,encoding:'utf8'}),e=>e.code===4&&JSON.parse(e.stdout).error.code==='RESUME_INCOMPATIBLE');
  cleanups.unchanged();
  const cleanupSdk=await exec(process.execPath,['--input-type=module','-e',`import {executeCleanup} from 'web-collector-core';const result=await executeCleanup({data_dir:process.argv[1],retain_days:0,run_ids:[process.argv[2]]});console.log(JSON.stringify(result));`,data_dir,pagedEvents[0].run_id],{cwd:consumer,encoding:'buffer',timeout:15000});
  checkCleanup(cleanupSdk.stdout);
  const manifestPath=await adapterManifest(join(temporary,'adapter-bundle'),{seeds:[paginationSite.base+'/plugin-list']});
  await writeFile(config,JSON.stringify(pluginSource()));
  const pluginCli=await exec(process.execPath,[cli,'collect','--source',config,'--adapters',manifestPath,'--data-dir',data_dir],{cwd:consumer,encoding:'utf8',timeout:20000});
  const pluginEvents=pluginCli.stdout.trim().split('\n').map(JSON.parse);assert.equal(pluginEvents.at(-1).data.counts.records,2);
  remember(pluginEvents);
  const comparable=records=>records.map(r=>({record_key:r.record_key,content_hash:r.content_hash,payload:r.payload})).sort((a,b)=>a.record_key.localeCompare(b.record_key));
  const expected=comparable(pluginEvents.filter(e=>e.type==='record_committed').map(e=>e.data));
  const sdkPath=join(consumer,'adapter-consumer.mjs');
  await writeFile(sdkPath,`import {readFile} from 'node:fs/promises';import {collect,loadAdapterRegistry} from 'web-collector-core';
    const registry=await loadAdapterRegistry(process.argv[2]);const source=JSON.parse(await readFile(process.argv[3],'utf8'));
    for await(const event of collect(undefined,{source,data_dir:process.argv[4],adapter_registry:registry}))console.log(JSON.stringify(event));`);
  const sdk=await exec(process.execPath,[sdkPath,manifestPath,config,data_dir],{cwd:consumer,encoding:'utf8',timeout:20000});
  const sdkEvents=sdk.stdout.trim().split('\n').map(JSON.parse);assert.equal(sdkEvents.at(-1).data.status,'success');
  remember(sdkEvents);
  assert.deepEqual(comparable(sdkEvents.filter(e=>e.type==='record_committed').map(e=>e.data)),expected);
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
  const python=join(consumer,'node_modules','web-collector-core','examples','python-consumer.py');
  const py=await exec(pythonBin,[python,'--cli',cli,'--source',config,'--adapters',manifestPath,'--data-dir',data_dir],{cwd:consumer,encoding:'utf8',timeout:20000});
  const pyRecords = py.stdout.trim().split('\n').map(JSON.parse);
  const pySummary = JSON.parse(py.stderr.trim().split('\n').at(-1));
  assert.deepEqual(comparable(pyRecords), expected);
  assert.equal(pySummary.status, 'success');
  rememberPython(pyRecords, [pySummary]);
  await writeFile(config,JSON.stringify(pluginSource({extraction:{adapter:'plugin',id:'missing',version:'1'}})));
  await assert.rejects(()=>exec(pythonBin,[python,'--cli',cli,'--source',config,'--adapters',manifestPath,'--data-dir',data_dir],{cwd:consumer,encoding:'utf8',timeout:15000}),error=>error.code===2&&error.stdout==='');
  const types=join(consumer,'adapter-types.ts');
  await writeFile(types,`import {loadAdapterRegistry, collect, executeCleanup, type CleanupResult, type SourceAdapter} from 'web-collector-core';
    const cleanup:Promise<CleanupResult>=executeCleanup({data_dir:'/temporary',retain_days:7,run_ids:['00000000-0000-0000-0000-000000000000']});void cleanup;
    const adapter: SourceAdapter={api_version:'1',id:'typed',version:'1',parse(context){const records=context.extract({adapter:'html',fields:{title:{selector:'h1'}},required_fields:['title']});return {api_version:'1',validation:'valid',records,links:[]};}};
    void adapter;void collect(undefined,{source:{},data_dir:'/temporary',adapter_registry:await loadAdapterRegistry('/temporary/adapters.json')});`);
  await exec(process.execPath,[fileURLToPath(new URL('../node_modules/typescript/bin/tsc',import.meta.url)),types,'--noEmit','--module','nodenext','--moduleResolution','nodenext','--target','es2023','--strict','--skipLibCheck'],{cwd:consumer,encoding:'utf8',timeout:20000});
  // Compile and execute the installed declarations from a fresh consumer.
  const batchFile = join(consumer, 'jobs.json');
  const finalUrl = site.base + '/ok';
  const headUrl = site.base + '/redirect';
  const jobs = ['GET', 'HEAD'].map(method => ({
    source: source({ source_id: method, http_request: { method },
      ...(method === 'HEAD' ? { extraction: { adapter: 'json', fields: { code: ['status'], mime: ['content_type'] },
        required_fields: ['code'], id_field: 'code' } } : {}) }),
    request: { schema_version: '4', source_id: method, seed_urls: [method === 'HEAD' ? headUrl : finalUrl] },
  }));
  await writeFile(batchFile, JSON.stringify({ jobs }));
  const typedBatch = join(consumer, 'batch.ts');
  const program = "import { collectMany } from 'web-collector-core';\n"
    + 'for await (const item of collectMany(' + JSON.stringify(jobs) + ', {data_dir:' + JSON.stringify(data_dir) +
    '})) console.log(JSON.stringify(item));';
  await writeFile(typedBatch, program);
  await exec(process.execPath, [fileURLToPath(new URL('../node_modules/typescript/bin/tsc',import.meta.url)), typedBatch,
    '--module','nodenext','--moduleResolution','nodenext','--target','es2023','--strict','--skipLibCheck'],
    { cwd:consumer, encoding:'utf8', timeout:20000 });
  const batchOptions = { cwd: consumer, encoding: 'utf8', timeout: 30000 };
  const normalize = records => records.map(r => [r.source_id, r.payload, r.content_hash, r.record_key])
    .sort((a,b) => a[0].localeCompare(b[0]));
  // Key tuples are arrays. Derive expectations independently of the SDK.
  const tupleHash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  function checkBatch(records, summaries) {
    assert.deepEqual(Object.keys(summaries).sort(), ['GET', 'HEAD']);
    assert.equal(records.length, 2);
    assert.notEqual(summaries.GET.run_id, summaries.HEAD.run_id);
    for (const [id, summary] of Object.entries(summaries)) {
      assert.equal(summary.status, 'success');
      assert.equal(summary.coverage, 'complete');
      assert.equal(summary.counts.records, 1);
      const record = records.find(r => r.source_id === id);
      assert.equal(record.run_id, summary.run_id);
      assert.equal(record.url, finalUrl);
      assert.equal(record.source_record_id, id === 'HEAD' ? '200' : null);
      assert.equal(record.record_key, id === 'HEAD'
        ? tupleHash(tupleHash(id, 'HEAD', finalUrl), 'id', '200')
        : tupleHash(id, 'url-position', finalUrl, 0));
    }
    return normalize(records);
  }
  function accepted(stdout) {
    const items = stdout.trim().split('\n').map(JSON.parse);
    const summaries = {}, records = [];
    for (const id of ['GET', 'HEAD']) {
      const stream = items.filter(item => item.source_id === id).map(item => item.event);
      remember(stream);
      assert.equal(stream[0].type, 'run_started');
      assert.equal(stream[0].data.source_id, id);
      assert.equal(stream.at(-1).type, 'run_finished');
      assert.equal(stream.filter(event => ['run_finished', 'run_paused'].includes(event.type)).length, 1);
      const pages = stream.filter(event => event.type === 'page_result');
      assert.equal(pages.length, 1);
      const page = pages[0].data;
      assert.equal(page.url, id === 'HEAD' ? headUrl : finalUrl);
      assert.equal(page.request_id, tupleHash(id, id, page.url));
      assert.equal(page.final_url, finalUrl);
      assert.equal(page.http_status, 200);
      assert.equal(page.record_count, 1);
      summaries[id] = stream.at(-1).data;
      assert.equal(summaries[id].seq, stream.length);
      for (const [index, event] of stream.entries()) {
        assert.equal(event.seq, index + 1);
        assert.equal(event.run_id, summaries[id].run_id);
        if (event.type === 'record_committed') {
          assert.equal(event.data.source_id, id);
          records.push(event.data);
        }
      }
    }
    assert.equal(items.length, summaries.GET.seq + summaries.HEAD.seq);
    return checkBatch(records, summaries);
  }
  const jsBatch = accepted((await exec(process.execPath, ['--input-type=module','-e',program], batchOptions)).stdout);
  assert.deepEqual(jsBatch.map(row => row.slice(0,2)),
    [['GET',{title:'测试项目 Café'}],['HEAD',{code:200, mime:'text/html; charset=utf-8'}]]);
  assert.deepEqual(accepted((await exec(process.execPath, [join(consumer,'batch.js')], batchOptions)).stdout), jsBatch);
  assert.deepEqual(accepted((await exec(process.execPath, [cli,'batch','--jobs',batchFile,'--data-dir',data_dir], batchOptions)).stdout), jsBatch);
  const pyBatch = await exec(pythonBin,[python,'--jobs',batchFile,'--data-dir',data_dir],batchOptions);
  const batchRecords = pyBatch.stdout.trim().split('\n').map(JSON.parse);
  const batchSummaries = JSON.parse(pyBatch.stderr.trim().split('\n').at(-1));
  assert.deepEqual(checkBatch(batchRecords, batchSummaries), jsBatch);
  rememberPython(batchRecords, Object.values(batchSummaries));
  jobs[1].request.seed_urls = [site.base + '/status/403'];
  await writeFile(batchFile, JSON.stringify({ jobs }));
  await assert.rejects(exec(pythonBin,[python,'--cli',cli,'--jobs',batchFile,'--data-dir',data_dir],batchOptions), error => {
    if (error.code !== 4 || !error.stdout) return false;
    const summaries = JSON.parse(error.stderr.trim().split('\n').at(-1));
    assert.equal(summaries.HEAD.errors.POLICY_DENIED, 1);
    assert.equal(summaries.GET.status, 'success');
    const row = JSON.parse(error.stdout.trim());
    rememberPython([row], [summaries.GET, summaries.HEAD]);
    return row.source_id === 'GET';
  });

  // Identical JSON on two URLs is one version for an ID and two separate
  // positional records. Replay only the local CLI output for the fault cases.
  const copies = ['identified', 'positional'].map(source_id => ({
    source: source({ schema_version: '4', source_id, respect_robots_txt: false,
      extraction: { adapter: 'json', records_path: ['items'], fields: { id: ['id'], amount: ['amount'] },
        required_fields: ['id'], ...(source_id === 'identified' ? { id_field: 'id' } : {}) } }),
    request: { schema_version: '4', source_id, seed_urls: [1, 2].map(n => site.base + '/json?copy=' + n) },
  }));
  await writeFile(batchFile, JSON.stringify({ jobs: copies }));
  const observed = (await exec(process.execPath, [cli, 'batch', '--jobs', batchFile, '--data-dir', data_dir], batchOptions))
    .stdout.trim().split('\n').map(JSON.parse);
  for (const { source } of copies)
    remember(observed.filter(item => item.source_id === source.source_id).map(item => item.event));
  const replayFile = join(consumer, 'replay.mjs');
  async function replay(text) {
    await writeFile(replayFile, 'process.stdout.write(' + JSON.stringify(text) + ');');
    return exec(pythonBin, [python, '--cli', replayFile, '--jobs', batchFile, '--data-dir', data_dir], batchOptions);
  }
  const ndjson = items => items.map(item => JSON.stringify(item)).join('\n') + '\n';
  const delivered = (await replay(ndjson(observed))).stdout.trim().split('\n').map(JSON.parse);
  assert.equal(delivered.filter(row => row.source_id === 'identified').length, 1);
  assert.equal(delivered.filter(row => row.source_id === 'positional').length, 2);
  assert.equal(new Set(delivered.map(row => row.content_hash)).size, 1);
  const altered = structuredClone(observed);
  const identified = item => item.source_id === 'identified';
  const duplicate = structuredClone(altered.find(item => identified(item) && item.event.type === 'record_committed'));
  const lastPage = altered.findLastIndex(item => identified(item) && item.event.type === 'page_result');
  assert.equal(altered[lastPage].event.data.record_count, 1);
  duplicate.event.data.url = altered[lastPage].event.data.final_url;
  altered.splice(lastPage, 0, duplicate);
  const stream = altered.filter(identified);
  stream.forEach(({ event }, i) => event.seq = i + 1);
  stream.at(-1).event.data.seq = stream.length;
  stream.at(-1).event.data.counts.records++;
  await assert.rejects(replay(ndjson(altered)), e => e.code === 1 && /version already delivered/.test(e.stderr)
    && e.stdout.trim().split('\n').map(JSON.parse).filter(identified).length === 1);
  await assert.rejects(replay(ndjson(observed).replace('"amount":0', '"amount":1e-400')),
    e => e.code === 1 && /precision/.test(e.stderr) && !e.stdout);
  const damaged = structuredClone(observed);
  delete damaged.find(item => item.event.type === 'record_committed').event.data.collected_at;
  await assert.rejects(replay(ndjson(damaged)), e => e.code === 1 && /Invalid record/.test(e.stderr) && !e.stdout);
  const failure = { schema_version: '4', type: 'error', run_id: null, seq: null,
    error: { code: 'STORAGE_ERROR', stage: 'storage', message: 'failure', retryable: false,
      attempt_count: 0, backend: null, retry_after_ms: null } };
  await assert.rejects(replay(ndjson([failure, ...observed])),
    e => e.code === 1 && /Unexpected output after CLI error/.test(e.stderr) && !e.stdout);

  const switched = structuredClone(observed);
  for (const { event } of switched) {
    if (['attempt_started', 'attempt_result', 'page_result'].includes(event.type)) event.data.backend = 'chromium';
  }
  await assert.rejects(replay(ndjson(switched)), e => e.code === 1 && /Invalid attempt backend/.test(e.stderr) && !e.stdout);

  // A genuine transient HTTP failure permits a second attempt. Make the
  // first failure permanent without changing the later successful record.
  const retryJob = {
    source: source({ schema_version: '4', respect_robots_txt: false,
      limits: { min_interval_ms: 0, retry_transient_errors: true, retry_base_ms: 1, http_timeout_ms: 10000 } }),
    request: { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + '/retry-once?package'] },
  };
  await writeFile(batchFile, JSON.stringify({ jobs: [retryJob] }));
  const retried = (await exec(process.execPath, [cli, 'batch', '--jobs', batchFile, '--data-dir', data_dir], batchOptions))
    .stdout.trim().split('\n').map(JSON.parse);
  remember(retried.map(item => item.event));
  assert.equal(JSON.parse((await replay(ndjson(retried))).stdout).payload.title, 'Retried');
  const firstFailure = retried.find(item => item.event.type === 'attempt_result').event.data;
  assert.equal(firstFailure.error.code, 'HTTP_ERROR');
  assert.equal(firstFailure.error.retryable, true);
  firstFailure.error.retryable = false;
  firstFailure.not_before = null;
  await assert.rejects(replay(ndjson(retried)), e => e.code === 1 && /Invalid attempt backend/.test(e.stderr) && !e.stdout);

  const browserChecks = [];
  let browserProbes;
  if (process.env.COLLECTOR_TEST_BROWSER_MANIFEST) {
    await npm(['rebuild', '--prefix', consumer, 'better-sqlite3', '--no-audit', '--no-fund']);
    const manifestPath = await realpath(process.env.COLLECTOR_TEST_BROWSER_MANIFEST);
    const manifest = json(manifestPath);
    for (const name of ['chromium', 'camoufox']) manifest[name].directory = await realpath(manifest[name].directory);
    const doctor = await exec(process.execPath, [cli, 'doctor', '--browser-manifest', manifestPath],
      { cwd: consumer, encoding: 'buffer', timeout: 45000 });
    const platform = process.platform + '-' + process.arch;
    const lockFile = platform === 'linux-x64' ? 'browsers.lock.json' : 'browser-locks/' + platform + '.json';
    browserProbes = probeEvidence(decodeJson(doctor.stdout, 'doctor report', false), manifest,
      json(join(installed, lockFile)), manifest.chromium.build, platform);
    browserChecks.push('relocated-native-request-guards');
    const runBrowser = async (mode, fixture, timeout) => {
      const start = fixture.hits.length;
      let stdout, exitCode = 0;
      try {
        ({ stdout } = await exec(process.execPath, [cli, ...collectArgs, '--browser-manifest', manifestPath],
          { cwd: consumer, encoding: 'buffer', timeout }));
      } catch (error) {
        if (error.code !== 3) throw error;
        ({ stdout, code: exitCode } = error);
      }
      const events = await checkDelivery(stdout, data_dir, installedSdk);
      checkBrowserRun({ mode, probes: browserProbes, base: fixture.base, hits: fixture.hits.slice(start), events, exitCode });
      remember(events);
    };
    for (const mode of ['browser', 'stealth']) {
      await writeFile(config, JSON.stringify(source({ mode, browser: { wait_selector: 'h1' }, limits: { min_interval_ms: 0, browser_timeout_ms: 20000, run_timeout_ms: 45000 } })));
      await writeFile(request, JSON.stringify({ schema_version: '2', source_id: 'fixture', seed_urls: [site.base + '/dynamic'] }));
      await runBrowser(mode, site, 45000);
      browserChecks.push('relocated-' + mode + '-dynamic-page');
    }
    const tlsSite = ownSite(await trustedFixture());
    const seed=join(consumer,'test-only-trust.mjs');
    await writeFile(seed,`import {readFile} from 'node:fs/promises';import {validateConfig} from 'web-collector-core';
      import {SessionStore} from './node_modules/web-collector-core/dist/storage/session-store.js';
      const source=validateConfig(JSON.parse(await readFile(process.argv[2],'utf8'))),s=new SessionStore();
      await s.open(process.argv[3],source,'camoufox','152.0.4-beta.30');s.state.config={certificates:[await readFile(process.argv[4],'utf8')]};await s.save();await s.close();`);
    for(const mode of ['browser','stealth']){
      await writeFile(config,JSON.stringify(source({mode,session_ref:'package-tls-test',limits:{min_interval_ms:0,http_timeout_ms:5000,browser_timeout_ms:20000,run_timeout_ms:60000}})));
      await writeFile(request,JSON.stringify({schema_version:'4',source_id:'fixture',seed_urls:[tlsSite.base+'/ok',tlsSite.base+'/redirect?to=/denied']}));
      if(mode==='stealth')await exec(process.execPath,[seed,config,data_dir,join(tlsSite.root,'ca.pem')],{cwd:consumer,encoding:'utf8',timeout:15000});
      await runBrowser(mode, tlsSite, 60000);
      browserChecks.push('relocated-'+mode+'-https-policy');
    }
  }
  // Keep all data and the original package outside the disposable application.
  const saved = dataDigest(data_dir);
  assert.deepEqual(inspect(), installation);
  const options = ['--prefix', consumer, '--ignore-scripts', '--offline', '--no-audit', '--no-fund'];
  async function uninstall() {
    await npm(['uninstall', ...options, 'web-collector-core']);
    checkUninstalled(consumer);
    assert.equal(dataDigest(data_dir), saved, 'Uninstall changed consumer data');
  }
  await uninstall();
  await npm(['install', ...options, '--package-lock=true', '--lockfile-version=3', join(temporary, pack.filename)]);
  assert.deepEqual(inspect(), installation);
  assert.equal(dataDigest(data_dir), saved, 'Offline reinstall changed consumer data');
  verifyPackagedBuild(process.cwd(), pack.files, installed);
  cleanups.reinstalled();
  // Run through the reinstalled command. On Windows avoid invoking a batch shim through a shell.
  const inspectedRuns = await checkReinstalledHistory(data_dir, history, async id => {
    const args = ['inspect', '--run-id', id, '--data-dir', data_dir];
    const reinstalled = process.platform === 'win32' ? [process.execPath, [cli, ...args]] : [command, args];
    return (await exec(...reinstalled, { cwd: consumer, encoding: 'buffer', timeout: 15000 })).stdout;
  });
  assert.equal(inspectedRuns, browserProbes ? 22 : 18);
  assert.equal(dataDigest(data_dir), saved, 'Inspect changed consumer data');
  assert.deepEqual(inspect(), installation);
  await uninstall();
  console.log(JSON.stringify({ status: 'PASS', package: pack.filename, sha256: createHash('sha256').update(tarball).digest('hex'), browserProbes, inspectedRuns,
    ...installation, files: pack.files.length, buildFiles, assets: assets.length, checks: ['package-allowlist', 'fresh-consumer-install', 'installed-dependency-inventory', 'installed-browser-lock', 'installed-assets-match-source', 'installed-dist-matches-build', 'public-package-import', 'relocated-cli', 'real-HTTP', 'persisted-record-readback', 'relocated-pause-resume', 'relocated-pagination', 'relocated-jsonl-json-csv-export', 'relocated-export-records-match', 'relocated-rss-atom', 'relocated-cleanup-preview','relocated-cleanup-apply','relocated-cleanup-sdk','relocated-cleanup-protected-data', 'relocated-plugin-cli', 'relocated-plugin-sdk-equivalence', 'relocated-plugin-python-equivalence', 'relocated-plugin-python-error', 'relocated-plugin-types',
      'generated-schema-contracts','installed-cli-entry','redirected-head-identity','relocated-batch-js','relocated-batch-typescript-runtime','relocated-batch-cli',
      'relocated-batch-python','relocated-batch-python-error','relocated-python-version-dedup','relocated-python-number-precision',
      'relocated-python-record-envelope','relocated-python-terminal-error','relocated-python-backend-order',
      'relocated-python-retry-eligibility','relocated-rf4-sdk-types', 'uninstall-preserves-run', 'offline-reinstall-inspect',
      'consumer-lock-consistency', 'uninstall-clears-dependencies', 'consumer-data-preserved',
      'offline-reinstall-all-runs', 'offline-reinstall-cleanup-receipts', 'reinstalled-consumer-uninstall', ...browserChecks] }));
}
