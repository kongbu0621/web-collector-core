import { parseUniqueJson } from '../adapters/plain-json.js';
import { realpath, lstat, access } from 'node:fs/promises';
import { readBoundedFile, readBoundedUtf8 } from '../storage/bounded-file.js';
import { sameFile, unchanged } from '../storage/file-resources.js';
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { debuglog } from 'node:util';
import { isAbsolute, join, parse, sep } from 'node:path';
import { z } from 'zod';
import { CollectorError } from '../contracts/errors.js';

const debug = debuglog('collector-doctor');

const location = z.strictObject({ build: z.string(), directory: z.string() });
const manifestSchema = z.strictObject({ schema_version: z.literal('1'), chromium: location.optional(), camoufox: location.optional() });
// Validate one build at a time so a missing digest in one entry does not
// suppress a valid diagnostic for the other browser.
const lockSchema = z.object({
  schema_version: z.literal('1'), platform: z.string(), builds: z.record(z.string(), z.unknown()),
});
const inventoryPath = (name: string) => !isAbsolute(name) && !name.includes('\\') &&
  name.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const buildSchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/),
  executable: z.string().refine(name => name.trim().length > 0 && inventoryPath(name)),
  // z.record drops the legal filename "__proto__". Check the parsed JSON
  // object in place so every pin reaches hashing, collision checks and recheck.
  files: z.custom<Record<string, string>>(files => files !== null && typeof files === 'object' &&
    !Array.isArray(files) && Object.entries(files).every(([name, digest]) =>
      inventoryPath(name) && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))),
});

// A single leading separator on Windows still depends on the current drive.
function absoluteLocation(path: string): boolean {
  return isAbsolute(path) && (sep !== '\\' || parse(path).root.length > 1);
}
export interface BrowserFiles {
  backend: 'chromium' | 'camoufox'; build: string; version: string; executable: string; directory: string;
  recheck?: (phase?: 'after-launch') => void;
}

// On Windows the first Camoufox run may advance the change time of
// private_browsing.exe. Require the original file and pinned bytes again.
// Never waive a preflight change or apply this rule to other files.
function confirmHelper(path: string, before: BigIntStats, current: BigIntStats, expected: string): boolean {
  if (!sameFile(before, current) || current.nlink !== 1n || current.size > 1048576n ||
      current.ctimeNs <= before.ctimeNs || before.size !== current.size || before.mtimeNs !== current.mtimeNs ||
      before.birthtimeNs !== current.birthtimeNs || before.nlink !== current.nlink ||
      before.mode !== current.mode || before.uid !== current.uid || before.gid !== current.gid) return false;
  const fd = openSync(path, 'r');
  try {
    if (!unchanged(current, fstatSync(fd, { bigint: true }))) return false;
    const bytes = Buffer.alloc(Number(current.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return false;
      offset += count;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== expected ||
        !unchanged(current, fstatSync(fd, { bigint: true }))) return false;
  } finally { closeSync(fd); }
  return unchanged(current, lstatSync(path, { bigint: true }));
}

// The v4 binding includes the lock text even for HTTP-only runs. A matching
// browser build is required only when selecting that browser.
export async function readBrowserLock(selectBrowser = true, common?: Promise<string>): Promise<string> {
  try {
    const platform = process.platform + '-' + process.arch;
    // A standalone, single-lock installation must still match the actual
    // platform. Once a platform directory exists, never fall back on errors.
    const native = selectBrowser && (platform === 'win32-x64' || (platform === 'linux-arm64' &&
      lstatSync(new URL('../../browser-locks', import.meta.url), { throwIfNoEntry: false })));
    if (selectBrowser && !native && common) return common;
    const path = native ? '../../browser-locks/' + platform + '.json' : '../../browsers.lock.json';
    return await readBoundedUtf8(new URL(path, import.meta.url), 1048576);
  }
  catch (error) {
    if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error;
    throw new CollectorError('CAPABILITY_UNAVAILABLE', 'preflight', 'Browser build lock must be a regular UTF-8 file no larger than 1 MiB.');
  }
}

async function readBrowserInputs(manifestPath: string | undefined, lockText?: string) {
  if (!manifestPath || !absoluteLocation(manifestPath)) throw new Error();
  const manifest = manifestSchema.parse(parseUniqueJson(await readBoundedUtf8(manifestPath, 1048576)));
  if (!manifest.chromium && !manifest.camoufox) throw new Error();
  const lock = lockSchema.parse(parseUniqueJson(lockText ?? await readBrowserLock()));
  return { manifest, lock };
}

// Both probes in a single diagnostic must use the same inputs, even if
// the first launch takes a long time. File checks remain per backend.
export function browserFileResolver(manifestPath: string | undefined, lockText?: string) {
  let inputs: ReturnType<typeof readBrowserInputs> | undefined;
  return (backend: BrowserFiles['backend']) => checkBrowserFiles(inputs ??= readBrowserInputs(manifestPath, lockText), backend);
}

export function browserFiles(manifestPath: string | undefined, backend: BrowserFiles['backend'], lockText?: string): Promise<BrowserFiles> {
  return browserFileResolver(manifestPath, lockText)(backend);
}

async function checkBrowserFiles(inputs: ReturnType<typeof readBrowserInputs>, backend: BrowserFiles['backend']): Promise<BrowserFiles> {
  try {
    const { manifest, lock } = await inputs;
    const selected = manifest[backend];
    if (!selected || !absoluteLocation(selected.directory)) throw new Error();
    if (lock.platform !== `${process.platform}-${process.arch}` || !selected.build.startsWith(backend)) throw new Error();
    const build = buildSchema.parse(lock.builds[selected.build]);
    if (!Object.hasOwn(build.files, build.executable)) throw new Error();
    if (lock.platform === 'win32-x64') {
      const paths = Object.keys(build.files);
      // Include generated metadata. A trailing separator puts a file before
      // all its would-be children, even if another filename shares its stem.
      if (selected.build === 'camoufox' && build.version.includes('-') && !Object.hasOwn(build.files, 'version.json'))
        paths.push('version.json');
      const folded = paths.map(name => name.toLowerCase() + '/').sort();
      const required = selected.build === 'camoufox' ? ['camoufox.exe', 'xul.dll', 'mozglue.dll']
        : selected.build === 'chromium-full' ? ['chrome.exe', 'chrome.dll', 'chrome_elf.dll']
        : selected.build === 'chromium-headless' ? ['chrome-headless-shell.exe', 'libEGL.dll', 'libGLESv2.dll'] : undefined;
      if (!required || build.version.endsWith('.') || build.executable !== required[0] ||
          required.some(name => !Object.hasOwn(build.files, name)) ||
          folded.some((name, i) => folded[i + 1]?.startsWith(name)) ||
          paths.some(name => name.split('/').some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part.endsWith('.') ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))))
        throw new Error('Invalid Windows browser inventory.');
    }
    // Check the manifest location before resolving it. A linked build or
    // resource directory can preserve every pinned file's identity and hash.
    const root = join(selected.directory, '.');
    const initial = await lstat(root, { bigint: true });
    if (!initial.isDirectory()) throw new Error();
    const directory = await realpath(root);
    const directories = new Map([[root, initial], [directory, initial]]);
    const revisions = new Map<string, BigIntStats>();
    for (const [name, expected] of Object.entries(build.files)) {
      for (let end = name.indexOf('/'); end >= 0; end = name.indexOf('/', end + 1)) {
        const parent = join(directory, name.slice(0, end));
        if (directories.has(parent)) continue;
        const info = await lstat(parent, { bigint: true });
        if (!info.isDirectory()) throw new Error();
        directories.set(parent, info);
      }
      const path = join(directory, name);
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) throw new Error();
      revisions.set(path, info);
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(path)) digest.update(chunk);
      if (digest.digest('hex') !== expected) throw new Error();
    }
    // The installer generates this file for version-release builds. On Linux
    // camoufox-js reads it to locate resources even with an explicit binary.
    const split = build.version.indexOf('-');
    if (backend === 'camoufox' && split >= 0) {
      const path = join(directory, 'version.json');
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) throw new Error();
      if (!revisions.has(path)) revisions.set(path, info);
      // Match JSON.parse in camoufox-js: retain a leading BOM so it fails
      // parsing. Newer layouts use build in preference to the flat release.
      const bytes = await readBoundedFile(path, 1048576);
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      const metadata = z.object({ version: z.string(), build: z.unknown().optional(), release: z.unknown().optional() })
        .parse(parseUniqueJson(text));
      if (metadata.version !== build.version.slice(0, split) ||
          (metadata.build ?? metadata.release) !== build.version.slice(split + 1)) throw new Error();
    }
    const executable = join(directory, build.executable); await access(executable, constants.X_OK);
    // An earlier file may have changed while a later one was being hashed.
    // Recheck the same inventory without yielding or rereading large binaries.
    const recheck = (phase?: 'after-launch') => {
      for (const [path, before] of directories) {
        const now = lstatSync(path, { bigint: true });
        if (!now.isDirectory() || before.dev !== now.dev || before.ino !== now.ino)
          throw new Error('Browser directory changed.');
      }
      let index = 0;
      for (const [path, info] of revisions) {
        let current: BigIntStats;
        try { current = lstatSync(path, { bigint: true }); }
        catch (error) {
          debug('%s inventory[%d] stat failed', backend, index);
          throw error;
        }
        if (!unchanged(info, current)) {
          if (phase === 'after-launch' && lock.platform === 'win32-x64' && selected.build === 'camoufox' &&
              path === join(directory, 'private_browsing.exe') &&
              confirmHelper(path, info, current, build.files['private_browsing.exe']!)) {
            debug('camoufox private helper revision and digest confirmed');
            revisions.set(path, current);
            index++;
            continue;
          }
          const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs', 'nlink', 'mode'] as const;
          debug('%s inventory[%d] revision changed: %s', backend, index,
            fields.filter(key => info[key] !== current[key]).join(','));
          throw new Error('Browser installation changed.');
        }
        index++;
      }
    };
    recheck();
    // Keep the per-resolution callback out of the comparable metadata.
    const files: BrowserFiles = { backend, build: selected.build, version: build.version, executable, directory };
    return Object.defineProperty(files, 'recheck', { value: recheck });
  } catch (error) {
    if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error;
    throw new CollectorError('CAPABILITY_UNAVAILABLE', 'browser_preflight', `Pinned ${backend} files are missing, altered, or unsupported on this platform. Install explicitly and provide a browser manifest.`);
  }
}
