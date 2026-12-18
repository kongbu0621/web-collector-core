#!/usr/bin/env node
// Explicit installation only. The collector never invokes this script.
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, createReadStream, createWriteStream, lstatSync, renameSync, statSync } from 'node:fs';
import { mkdir, open, writeFile, mkdtemp, rm, realpath, lstat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join, isAbsolute, basename, resolve, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values, tokens } = parseArgs({ tokens: true, options: { 'cache-dir': { type: 'string' }, 'archive-dir': { type: 'string' }, chromium: { type: 'string', default: 'headless' } } });
const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
if (new Set(flags).size !== flags.length) throw new Error('Specify each installer option only once.');
const cache = values['cache-dir'];
const root = fileURLToPath(new URL('..', import.meta.url));
function outside(path) {
  const name = relative(root, path);
  return name === '..' || name.startsWith('..' + sep) || isAbsolute(name);
}
if (!cache || !isAbsolute(cache) || !outside(resolve(cache)) ||
    (values['archive-dir'] !== undefined && !isAbsolute(values['archive-dir'])) || !['headless', 'full'].includes(values.chromium))
  throw new Error('Use --cache-dir ABSOLUTE_DIRECTORY_OUTSIDE_PACKAGE [--chromium headless|full] [--archive-dir ABSOLUTE_DIRECTORY].');
function unchanged(before, now) {
  return before.dev === now.dev && before.ino === now.ino && before.size === now.size &&
    before.mtimeNs === now.mtimeNs && before.ctimeNs === now.ctimeNs;
}

// Same decimal comparison as parseUniqueJson in src/adapters/plain-json.ts.
// Normalize the coefficient, never expand an exponent supplied in the lock.
function decimalForm(token) {
  const [mantissa, power = '0'] = token.replace(/^-/, '').split(/[eE]/);
  const digits = mantissa.replace('.', '');
  let end = digits.length;
  while (end && digits[end - 1] === '0') end--;
  if (!end) return '0';
  const point = mantissa.indexOf('.');
  const exponent = Number(power) + (point < 0 ? digits.length : point) - end;
  return digits.slice(0, end).replace(/^0+/, '') + 'e' + exponent;
}

// Standalone, including before tsc runs. Match the runtime's UTF-8 byte
// limit and plain-json's duplicate check, including escaped member names.
async function readLock(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size > 1048576n) throw new Error('Expected a regular browser lock up to 1 MiB.');
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) throw new Error('Incomplete browser lock.');
      offset += bytesRead;
    }
    const recheck = () => {
      if (!unchanged(info, statSync(path, { bigint: true }))) throw new Error('Browser lock changed during installation.');
    };
    recheck();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let members = 0, quoted = false;
    const lock = JSON.parse(text, (_, value, context) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length;
      if (typeof value === 'number' && (!Number.isFinite(value) ||
          (context.source !== String(value) && decimalForm(context.source) !== decimalForm(String(value)))))
        throw new Error('Browser lock number would lose precision.');
      return value;
    });
    for (let i = 0; i < text.length; i++) {
      if (quoted && text[i] === '\\') i++;
      else if (text[i] === '"') quoted = !quoted;
      else if (!quoted && text[i] === ':') members--;
    }
    if (members !== 0) throw new Error('Duplicate browser lock member.');
    return { lock, recheck };
  } finally { await file.close(); }
}
const { lock, recheck: recheckLock } = await readLock(new URL('../browsers.lock.json', import.meta.url));
if (lock.platform !== `${process.platform}-${process.arch}`) throw new Error('This browser lock is verified for Linux x64 only.');
const sha = async path => { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); };

// Check both selected inventories before touching either cache entry.
const builds = { chromium: `chromium-${values.chromium}`, camoufox: 'camoufox' };
for (const build of Object.values(builds)) {
  const entry = lock.builds?.[build];
  if (lock.schema_version !== '1' || typeof entry?.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(entry.version) ||
      typeof entry.executable !== 'string' || !entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files) ||
      !Object.hasOwn(entry.files, entry.executable))
    throw new Error(`Invalid browser inventory for ${build}.`);
  for (const [file, digest] of Object.entries(entry.files)) {
    if (isAbsolute(file) || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..') ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error(`Invalid browser file entry for ${build}.`);
  }
}

async function verifyBuild(directory, entry) {
  if (!lstatSync(directory).isDirectory()) throw new Error('Unsafe browser cache entry.');
  const revisions = new Map();
  for (const [file, expected] of Object.entries(entry.files)) {
    const path = join(directory, file);
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || await sha(path) !== expected) throw new Error('Installed browser file checksum mismatch.');
    revisions.set(file, info);
  }
  // A later hash or the other browser's download can take minutes. Recheck
  // the same files immediately before each rename, including after a move.
  return location => {
    if (!lstatSync(location).isDirectory()) throw new Error('Unsafe browser cache entry.');
    for (const [file, before] of revisions) {
      const now = lstatSync(join(location, file), { bigint: true });
      if (!unchanged(before, now))
        throw new Error('Browser installation changed during verification.');
    }
    accessSync(join(location, entry.executable), constants.X_OK);
  };
}
// Resolve the nearest existing ancestor before creating any cache directories.
let existing = resolve(cache);
while (true) {
  try { await lstat(existing); break; }
  catch (error) { if (error.code !== 'ENOENT' || dirname(existing) === existing) throw error; existing = dirname(existing); }
}
if (!outside(resolve(await realpath(existing), relative(existing, resolve(cache)))))
  throw new Error('Cache resolves inside the package.');
await mkdir(cache, { recursive: true, mode: 0o700 });
if (!outside(await realpath(cache))) throw new Error('Cache resolves inside the package.');
const manifest = { schema_version: '1' };
const rechecks = [];
for (const [backend, build] of Object.entries(builds)) {
  const entry = lock.builds[build];
  const destination = join(cache, `${build}-${entry.version}`);
  let recheck;
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    recheck = await verifyBuild(destination, entry);
    recheck(destination);
  } else {
    const temporary = await mkdtemp(join(cache, '.install-'));
    try {
      const archiveName = basename(new URL(entry.url).pathname);
      const archive = values['archive-dir'] ? join(values['archive-dir'], archiveName) : join(temporary, archiveName);
      if (!values['archive-dir']) {
        process.stderr.write(`Downloading pinned ${build} into ${cache}\n`);
        const response = await fetch(entry.url, { signal: AbortSignal.timeout(1200000) });
        if (!response.ok || !response.body) throw new Error(`Browser download failed: ${response.status}`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
      }
      const archiveInfo = statSync(archive, { bigint: true });
      if (!archiveInfo.isFile()) throw new Error('Browser archive must be a regular file.');
      if (await sha(archive) !== entry.archive_sha256 || !unchanged(archiveInfo, statSync(archive, { bigint: true })))
        throw new Error('Browser archive checksum mismatch or archive changed.');
      const extracted = join(temporary, 'extracted'); await mkdir(extracted);
      await promisify(execFile)('unzip', ['-q', archive, '-d', extracted], { timeout: 120000 });
      const directory = backend === 'camoufox' ? extracted : join(extracted, values.chromium === 'headless' ? 'chrome-headless-shell-linux64' : 'chrome-linux64');
      if (backend === 'camoufox') await writeFile(join(directory, 'version.json'), JSON.stringify({ version: '152.0.4', release: 'beta.30' }) + '\n', { mode: 0o600 });
      recheck = await verifyBuild(directory, entry);
      recheck(directory);
      recheckLock();
      try {
        renameSync(directory, destination);
      } catch (error) {
        // Another installer may have published the same build while we
        // extracted it. Its files have different identities from ours.
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        recheck = await verifyBuild(destination, entry);
        recheck(destination);
        recheckLock();
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  rechecks.push(() => recheck(destination));
  manifest[backend] = { build, directory: destination };
}
const path = join(cache, 'manifest.json');
const staging = await mkdtemp(join(cache, '.manifest-'));
try {
  const file = join(staging, 'manifest.json');
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  for (const recheck of rechecks) recheck();
  recheckLock();
  renameSync(file, path);
} finally { await rm(staging, { recursive: true, force: true }); }
console.log(JSON.stringify({ manifest: path, installed: Object.keys(manifest).filter(k => k !== 'schema_version'), runtime_downloads: false }));
