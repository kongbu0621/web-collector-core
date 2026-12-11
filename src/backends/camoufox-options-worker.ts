// Isolated process: camoufox-js resolves its install directory at import time.
// Avoid mutating the caller's environment or sharing fingerprints between runs.
import { launchOptions } from 'camoufox-js';
try {
  let input = '';
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 1048576) throw new Error(); }
  const { executable, headless, config, prefs } = JSON.parse(input);
  const frozenConfig = config === undefined ? undefined : structuredClone(config);
  const frozenPrefs = prefs === undefined ? undefined : structuredClone(prefs);
  const options = await launchOptions({ executable_path: executable, ff_version: 152,
    i_know_what_im_doing: true, headless, os: 'linux', geoip: false, block_webrtc: true,
    exclude_addons: ['UBO'], addons: [], env: {}, config: config ?? {}, firefox_user_prefs: prefs ?? {} });
  if (frozenConfig !== undefined) {
    // Upstream fills absent optional keys from a newly sampled fingerprint.
    // Reuse the entire saved configuration, including deliberately absent keys.
    options.env ??= {};
    for (const key of Object.keys(options.env)) if (/^CAMOU_CONFIG_\d+$/.test(key)) delete options.env[key];
    const text = JSON.stringify(frozenConfig);
    for (let offset = 0; offset < text.length; offset += 2047) options.env[`CAMOU_CONFIG_${Math.floor(offset / 2047) + 1}`] = text.slice(offset, offset + 2047);
    if (frozenPrefs !== undefined) options.firefoxUserPrefs = frozenPrefs;
  }
  const chunks = Object.entries(options.env ?? {}).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key))
    .sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13))).map(([, value]) => value);
  process.stdout.write(JSON.stringify({ options, config: JSON.parse(chunks.join('')) }));
} catch { process.stderr.write('Camoufox local configuration failed.\n'); process.exitCode = 1; }
