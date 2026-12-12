#!/usr/bin/env node
// Explicit installation only. The collector never invokes this script.
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, mkdtemp, rm, realpath, lstat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join, isAbsolute, basename, resolve, relative, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: { 'cache-dir': { type: 'string' }, 'archive-dir': { type: 'string' }, chromium: { type: 'string', default: 'headless' } } });
const cache = values['cache-dir'];
const root = fileURLToPath(new URL('..', import.meta.url));
function outside(path) {
  const name = relative(root, path);
  return name === '..' || name.startsWith('..' + sep) || isAbsolute(name);
}
if (!cache || !isAbsolute(cache) || !outside(resolve(cache)) || (values['archive-dir'] && !isAbsolute(values['archive-dir'])) || !['headless', 'full'].includes(values.chromium))
  throw new Error('Use --cache-dir ABSOLUTE_DIRECTORY_OUTSIDE_PACKAGE [--chromium headless|full] [--archive-dir ABSOLUTE_DIRECTORY].');
const lock = JSON.parse(await readFile(new URL('../browsers.lock.json', import.meta.url), 'utf8'));
if (lock.platform !== `${process.platform}-${process.arch}`) throw new Error('This browser lock is verified for Linux x64 only.');
const sha = async path => { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); };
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
for (const backend of ['chromium', 'camoufox']) {
  const build = backend === 'camoufox' ? 'camoufox' : `chromium-${values.chromium}`;
  const entry = lock.builds[build];
  const destination = join(cache, `${build}-${entry.version}`);
  let exists = false;
  try {
    if (!(await lstat(destination)).isDirectory()) throw new Error('Unsafe browser cache entry.');
    exists = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!exists) {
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
      if (await sha(archive) !== entry.archive_sha256) throw new Error('Browser archive checksum mismatch.');
      const extracted = join(temporary, 'extracted'); await mkdir(extracted);
      await promisify(execFile)('unzip', ['-q', archive, '-d', extracted], { timeout: 120000 });
      const directory = backend === 'camoufox' ? extracted : join(extracted, values.chromium === 'headless' ? 'chrome-headless-shell-linux64' : 'chrome-linux64');
      if (backend === 'camoufox') await writeFile(join(directory, 'version.json'), JSON.stringify({ version: '152.0.4', release: 'beta.30' }) + '\n', { mode: 0o600 });
      await rename(directory, destination);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  for (const [file, expected] of Object.entries(entry.files)) if (!(await lstat(join(destination, file))).isFile() || await sha(join(destination, file)) !== expected) throw new Error('Installed browser file checksum mismatch.');
  manifest[backend] = { build, directory: destination };
}
const path = join(cache, 'manifest.json');
const staging = await mkdtemp(join(cache, '.manifest-'));
try {
  const file = join(staging, 'manifest.json');
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(file, path);
} finally { await rm(staging, { recursive: true, force: true }); }
console.log(JSON.stringify({ manifest: path, installed: Object.keys(manifest).filter(k => k !== 'schema_version'), runtime_downloads: false }));
