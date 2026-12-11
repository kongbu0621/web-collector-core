// Isolated process: camoufox-js resolves its install directory at import time.
// Avoid mutating the caller's environment or sharing fingerprints between runs.
import { launchOptions } from 'camoufox-js';
try {
  let input = '';
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 1048576) throw new Error(); }
  const { executable, headless, config, prefs } = JSON.parse(input);
  const options = await launchOptions({ executable_path: executable, ff_version: 152,
    i_know_what_im_doing: true, headless, os: 'linux', geoip: false, block_webrtc: true,
    exclude_addons: ['UBO'], addons: [], env: {}, config: config ?? {}, firefox_user_prefs: prefs ?? {} });
  const chunks = Object.entries(options.env ?? {}).filter(([key]) => /^CAMOU_CONFIG_\d+$/.test(key))
    .sort(([a], [b]) => Number(a.slice(13)) - Number(b.slice(13))).map(([, value]) => value);
  process.stdout.write(JSON.stringify({ options, config: JSON.parse(chunks.join('')) }));
} catch { process.stderr.write('Camoufox local configuration failed.\n'); process.exitCode = 1; }
