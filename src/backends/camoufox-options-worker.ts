// Isolated process: camoufox-js resolves its install directory at import time.
// Avoid mutating the caller's environment or sharing fingerprints between runs.
import { launchOptions } from 'camoufox-js';
import { parseUniqueJson } from '../adapters/plain-json.js';
try {
  // Pipe boundaries can split a UTF-8 sequence. Bound the bytes before decoding.
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1_048_576) throw new Error();
    parts.push(chunk);
  }
  const input = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size));
  const { executable, headless, config, prefs } = JSON.parse(input);
  const frozenConfig = config === undefined ? undefined : structuredClone(config);
  const frozenPrefs = prefs === undefined ? undefined : structuredClone(prefs);
  const options = await launchOptions({ executable_path: executable, ff_version: 152,
    i_know_what_im_doing: true, headless, os: process.platform === 'win32' ? 'windows' : 'linux', geoip: false, block_webrtc: true,
    exclude_addons: ['UBO'], addons: [], env: {}, config: config ?? {}, firefox_user_prefs: prefs ?? {} });
  // Upstream fills absent optional keys from a newly sampled fingerprint.
  // Return the saved object intact, or join the fresh slices before encoding.
  // The launcher alone splits the final configuration for the browser.
  options.env ??= {};
  const env = options.env;
  const keys = Object.keys(env).filter(key => key.startsWith('CAMOU_CONFIG_'));
  // Read exactly 1..N. Sorting and joining arbitrary keys can silently
  // discard a missing slice or coerce a non-string into valid JSON.
  const effective = frozenConfig === undefined ? parseUniqueJson(keys.map((_, index) => {
    const part = env['CAMOU_CONFIG_' + (index + 1)];
    if (typeof part !== 'string' || !part.length) throw new Error();
    return part;
  }).join('')) : frozenConfig;
  for (const key of keys) delete env[key];
  if (frozenConfig !== undefined && frozenPrefs !== undefined) options.firefoxUserPrefs = frozenPrefs;
  process.stdout.write(JSON.stringify({ options, config: effective }));
} catch { process.stderr.write('Camoufox local configuration failed.\n'); process.exitCode = 1; }
