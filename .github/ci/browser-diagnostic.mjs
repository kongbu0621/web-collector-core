// Failure-only diagnostic for the installed package. No navigation, profile,
// raw environment, proxy credentials or launch arguments in logs. A probe
// here cannot change the result of the original CLI command.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, path] = process.argv.slice(2);
const local = module => import(pathToFileURL(join(root, 'dist', module + '.js')).href);
const { browserFiles } = await local('backends/browser-files');
const { camoufoxOptions } = await local('backends/browser-launch');
const { BrowserRequestGate } = await local('backends/request-gate');
const { GuardProxy } = await local('backends/guard-proxy');
const { validateConfig } = await local('index');
const { firefox } = createRequire(join(root, 'package.json'))('playwright');
const gate = new BrowserRequestGate('camoufox', async () => { throw Error('No source'); }, () => {});
const proxy = new GuardProxy(validateConfig({ schema_version: '4', source_id: 'diagnostic',
  allowed_hosts: ['localhost'], extraction: { adapter: 'html', fields: { title: { selector: 'h1' } }, required_fields: ['title'] } }), undefined, gate);
let files, phase = 'files';
try {
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => proxy.close());
  cleanup.defer(() => gate.close());
  files = await browserFiles(path, 'camoufox');
  phase = 'prepare';
  await gate.prepare();
  await proxy.start();
  const url = new URL(proxy.url);
  phase = 'options';
  const { options } = await camoufoxOptions(files, true, AbortSignal.timeout(20000), undefined, gate.addonDirectory);
  phase = 'launch';
  files.recheck();
  const browser = await firefox.launch({ ...options, env: { ...process.env, ...options.env },
    proxy: { server: url.origin, username: url.username, password: url.password }, timeout: 20000 });
  cleanup.defer(() => browser.close());
  phase = 'version';
  console.error('Camoufox version matches:', browser.version() === files.version);
  files.recheck();
  phase = 'attach';
  await gate.attach(browser);
  phase = 'context';
  const context = await browser.newContext();
  cleanup.defer(() => context.close());
  phase = 'page';
  const page = await context.newPage();
  cleanup.defer(() => page.close());
  phase = 'bind';
  await gate.bind(page, AbortSignal.timeout(15000));
  phase = 'cleanup';
} catch (error) {
  const detail = String(error);
  const markers = ['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'ETIMEDOUT', 'timeout', 'exitCode=',
    'closed', 'not found', 'DLL', 'denied', 'configuration', 'protocol', 'process did exit', 'crash'];
  console.error('Camoufox diagnostic', phase, markers.filter(m => detail.toLowerCase().includes(m.toLowerCase())),
    detail.match(/exitCode=-?\d+/)?.[0], /^[A-Z_]+$/.test(error.code) ? error.code : 'unclassified');
  if (phase === 'options') {
    process.env.CAMOUFOX_INSTALL_DIR = files.directory;
    delete process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
    try {
      const { launchOptions } = await import(pathToFileURL(createRequire(join(root, 'package.json')).resolve('camoufox-js')).href);
      const opts = await launchOptions({ executable_path: files.executable, ff_version: 152, headless: true,
        os: 'windows', i_know_what_im_doing: true, geoip: false, block_webrtc: true,
        exclude_addons: ['UBO'], addons: [], env: {}, config: {}, firefox_user_prefs: {} });
      console.error('Windows options generated. Exact executable:', opts.executablePath === files.executable);
    } catch (cause) {
      console.error('Windows options failure', String(cause).match(/^[a-zA-Z]+Error/)?.[0],
        markers.filter(m => String(cause).toLowerCase().includes(m.toLowerCase())));
    }
  }
  process.exitCode = 1;
}
if (!process.exitCode) {
  files.recheck();
  console.error('Camoufox diagnostic reached page binding, cleanup and final file check');
}
