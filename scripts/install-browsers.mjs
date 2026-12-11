#!/usr/bin/env node
// Explicit installation only. The collector never invokes this script.
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rename, mkdtemp, rm, access } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join, isAbsolute, basename, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: { 'cache-dir': { type: 'string' }, 'archive-dir': { type: 'string' }, chromium: { type: 'string', default: 'headless' } } });
const cache = values['cache-dir'];
const root = fileURLToPath(new URL('..', import.meta.url));
if (!cache || !isAbsolute(cache) || !relative(root, resolve(cache)).startsWith('..') || !['headless', 'full'].includes(values.chromium))
  throw new Error('Use --cache-dir ABSOLUTE_DIRECTORY_OUTSIDE_PACKAGE [--chromium headless|full] [--archive-dir ABSOLUTE_DIRECTORY].');
const lock = JSON.parse(await readFile(new URL('../browsers.lock.json', import.meta.url), 'utf8'));
if (lock.platform !== `${process.platform}-${process.arch}`) throw new Error('This browser lock is verified for Linux x64 only.');
const sha = async path => { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); };
await mkdir(cache, { recursive: true, mode: 0o700 });
const manifest = { schema_version: '1' };
for (const backend of ['chromium', 'camoufox']) {
  const build = backend === 'camoufox' ? 'camoufox' : `chromium-${values.chromium}`;
  const entry = lock.builds[build];
  const destination = join(cache, `${build}-${entry.version}`);
  let exists = false; try { await access(destination); exists = true; } catch {}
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
  for (const [file, expected] of Object.entries(entry.files)) if (await sha(join(destination, file)) !== expected) throw new Error('Installed browser file checksum mismatch.');
  manifest[backend] = { build, directory: destination };
}
const path = join(cache, 'manifest.json');
await writeFile(path + '.tmp', JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 }); await rename(path + '.tmp', path);
console.log(JSON.stringify({ manifest: path, installed: Object.keys(manifest).filter(k => k !== 'schema_version'), runtime_downloads: false }));
