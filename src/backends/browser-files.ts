import { parseUniqueJson } from '../adapters/plain-json.js';
import { realpath, lstat, access } from 'node:fs/promises';
import { readBoundedUtf8 } from '../storage/bounded-file.js';
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CollectorError } from '../contracts/errors.js';

const location = z.strictObject({ build: z.string(), directory: z.string() });
const manifestSchema = z.strictObject({ schema_version: z.literal('1'), chromium: location.optional(), camoufox: location.optional() });
type Build = { version: string; executable: string; files: Record<string, string> };
export interface BrowserFiles { backend: 'chromium' | 'camoufox'; build: string; version: string; executable: string; directory: string }
export async function browserFiles(manifestPath: string | undefined, backend: 'chromium' | 'camoufox'): Promise<BrowserFiles> {
  try {
    if (!manifestPath || !isAbsolute(manifestPath)) throw new Error();
    const manifest = manifestSchema.parse(parseUniqueJson(await readBoundedUtf8(manifestPath, 1048576)));
    const selected = manifest[backend];
    if (!selected || !isAbsolute(selected.directory)) throw new Error();
    const lock = parseUniqueJson(await readBoundedUtf8(new URL('../../browsers.lock.json', import.meta.url), 1048576)) as { platform: string; builds: Record<string, Build> };
    if (lock.platform !== `${process.platform}-${process.arch}` || !selected.build.startsWith(backend)) throw new Error();
    const build = lock.builds[selected.build]; if (!build) throw new Error();
    const directory = await realpath(selected.directory);
    for (const [name, expected] of Object.entries(build.files)) {
      const path = join(directory, name);
      if (!(await lstat(path)).isFile()) throw new Error();
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(path)) digest.update(chunk);
      if (digest.digest('hex') !== expected) throw new Error();
    }
    const executable = join(directory, build.executable); await access(executable, constants.X_OK);
    return { backend, build: selected.build, version: build.version, executable, directory };
  } catch { throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_preflight', `Pinned ${backend} files are missing, altered, or unsupported on this platform. Install explicitly and provide a browser manifest.`); }
}
