#!/usr/bin/env node
// Explicit installation only. The collector never invokes this script.
import assert from 'node:assert/strict';
import { parseArgs, promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, createReadStream, createWriteStream, existsSync, lstatSync, realpathSync, renameSync, statSync } from 'node:fs';
import { mkdir, open, writeFile, mkdtemp, rm, realpath, lstat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join, isAbsolute, basename, resolve, relative, dirname, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

// Keep this standalone installer usable before tsc or npm install. The
// offline checks import the same decoder without running the CLI.
export function decodeJson(bytes, label, allowBom = true, checkNumber) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: !allowBom }).decode(bytes);
  let members = 0, quoted = false;
  const parsed = JSON.parse(text, (key, value, context) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length;
    if (typeof value === 'number' && (!Number.isFinite(value) ||
        (context.source !== String(value) && decimalForm(context.source) !== decimalForm(String(value)))))
      throw new Error(label + ' number would lose precision.');
    // Only the reviver can still distinguish an integer from e.g. 12.0.
    if (typeof value === 'number') checkNumber?.(key, context.source);
    return value;
  });
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members--;
  }
  if (members !== 0) throw new Error('Duplicate ' + label + ' member.');
  return parsed;
}

export async function readMetadata(path, label = 'Browser lock', allowBom = true) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size > 1048576n) throw new Error('Expected a regular file up to 1 MiB for ' + label);
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const remaining = bytes.length - offset;
      const { bytesRead } = await file.read(bytes, offset, remaining, null);
      if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > remaining)
        throw new Error('Incomplete ' + label);
      offset += bytesRead;
    }
    const recheck = () => {
      if (!unchanged(info, statSync(path, { bigint: true }))) throw new Error(label + ' changed during installation.');
    };
    recheck();
    return { value: decodeJson(bytes, label, allowBom), bytes, recheck };
  } finally { await file.close(); }
}

const sha = async path => { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); };

export function validateBuild(lock, build) {
  const entry = lock.builds?.[build];
  if (lock.schema_version !== '1' || typeof entry?.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(entry.version) ||
      typeof entry.executable !== 'string' || !entry.executable.trim() || !entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files) ||
      !Object.hasOwn(entry.files, entry.executable))
    assert.fail(`Invalid browser inventory for ${build}.`);
  if (lock.platform === 'win32-x64') {
    const paths = Object.keys(entry.files);
    // Include generated metadata. A trailing separator puts a file before
    // all its would-be children, even if another filename shares its stem.
    if (build === 'camoufox' && entry.version.includes('-') && !Object.hasOwn(entry.files, 'version.json'))
      paths.push('version.json');
    const folded = paths.map(name => name.toLowerCase() + '/').sort();
    const required = build === 'camoufox' ? ['camoufox.exe', 'xul.dll', 'mozglue.dll']
      : build === 'chromium-full' ? ['chrome.exe', 'chrome.dll', 'chrome_elf.dll']
      : build === 'chromium-headless' ? ['chrome-headless-shell.exe', 'libEGL.dll', 'libGLESv2.dll'] : undefined;
    if (!required || entry.version.endsWith('.') || entry.executable !== required[0] ||
        required.some(name => !Object.hasOwn(entry.files, name)) ||
        folded.some((name, i) => folded[i + 1]?.startsWith(name)) ||
        paths.some(name => name.split('/').some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part.endsWith('.') ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))))
      throw new Error('Invalid Windows browser inventory.');
  }
  for (const [file, digest] of Object.entries(entry.files)) {
    if (isAbsolute(file) || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..') ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
      assert.fail(`Invalid browser file entry for ${build}.`);
  }
}

function camoufoxRelease(version) {
  // The flat cache stores <version>-<release>. Preserve the entire suffix.
  const split = version.indexOf('-');
  return split < 0 ? undefined : { version: version.slice(0, split), release: version.slice(split + 1) };
}

async function verifyBuild(directory, entry, release) {
  // lstat on a leaf follows links in all its parent components. Pin those
  // directories too, using relative names so the staged build can be moved.
  const directories = new Map();
  function rememberDirectory(name) {
    if (directories.has(name)) return;
    const info = lstatSync(join(directory, name), { bigint: true });
    if (!info.isDirectory()) throw new Error('Unsafe browser cache entry.');
    directories.set(name, info);
  }
  rememberDirectory('');
  const revisions = new Map();
  for (const [file, expected] of Object.entries(entry.files)) {
    for (let end = file.indexOf('/'); end >= 0; end = file.indexOf('/', end + 1))
      rememberDirectory(file.slice(0, end));
    const path = join(directory, file);
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || await sha(path) !== expected) throw new Error('Installed browser file checksum mismatch.');
    revisions.set(file, info);
  }
  if (release) {
    const path = join(directory, 'version.json');
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile()) throw new Error('Expected regular Camoufox version.json.');
    // camoufox-js reads JSON.parse directly and prefers build over release.
    const { value } = await readMetadata(path, 'Camoufox version.json', false);
    if (value?.version !== release.version || (value.build ?? value.release) !== release.release)
      throw new Error('Camoufox version.json does not match the browser lock.');
    if (!revisions.has('version.json')) revisions.set('version.json', info);
  }
  // A later hash or the other browser's download can take minutes. Recheck
  // the same files immediately before each rename, including after a move.
  return location => {
    for (const [name, before] of directories) {
      const now = lstatSync(join(location, name), { bigint: true });
      if (!now.isDirectory() || before.dev !== now.dev || before.ino !== now.ino)
        throw new Error('Unsafe browser cache entry.');
    }
    for (const [file, before] of revisions) {
      const now = lstatSync(join(location, file), { bigint: true });
      if (!unchanged(before, now))
        throw new Error('Browser installation changed during verification.');
    }
    accessSync(join(location, entry.executable), constants.X_OK);
  };
}
async function install() {
  const { values, tokens } = parseArgs({ tokens: true, options: { 'cache-dir': { type: 'string' }, 'archive-dir': { type: 'string' }, chromium: { type: 'string', default: 'headless' } } });
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(flags).size !== flags.length) throw new Error('Specify each installer option only once.');
  const cache = values['cache-dir'];
  const root = fileURLToPath(new URL('..', import.meta.url));
  function outside(path) {
    const name = relative(root, path);
    return name === '..' || name.startsWith('..' + sep) || isAbsolute(name);
  }
  // A path rooted on the current drive would give a different manifest
  // location if the collector later starts from another Windows drive.
  const absoluteLocation = path => isAbsolute(path) && (sep !== '\\' || parse(path).root.length > 1);
  if (!cache || !absoluteLocation(cache) || !outside(resolve(cache)) ||
      (values['archive-dir'] !== undefined && !absoluteLocation(values['archive-dir'])) || !['headless', 'full'].includes(values.chromium))
    throw new Error('Use --cache-dir ABSOLUTE_DIRECTORY_OUTSIDE_PACKAGE [--chromium headless|full] [--archive-dir ABSOLUTE_DIRECTORY].');
  const platform = process.platform + '-' + process.arch;
  const arm = platform === 'linux-arm64' &&
    lstatSync(new URL('../browser-locks', import.meta.url), { throwIfNoEntry: false });
  const filename = platform === 'win32-x64' || arm ? '../browser-locks/' + platform + '.json' : '../browsers.lock.json';
  const { value: lock, recheck: recheckLock } = await readMetadata(new URL(filename, import.meta.url));
  if (lock.platform !== platform) throw new Error('No matching browser builds for ' + platform + '.');
  // Check both selected inventories before touching either cache entry.
  const builds = { chromium: `chromium-${values.chromium}`, camoufox: 'camoufox' };
  for (const build of Object.values(builds)) validateBuild(lock, build);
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
    const release = backend === 'camoufox' && camoufoxRelease(entry.version);
    const destination = join(cache, `${build}-${entry.version}`);
    let recheck;
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      recheck = await verifyBuild(destination, entry, release);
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
        if (process.platform === 'win32') {
          // Windows tar can lose non-ANSI characters in argv. Pass the
          // verified file as stdin and let CreateProcess set the Unicode cwd.
          const input = await open(archive, 'r');
          try {
            if (!unchanged(archiveInfo, await input.stat({ bigint: true })))
              throw new Error('Browser archive changed before extraction.');
            execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', '-'], {
              cwd: extracted, stdio: [input.fd, 'ignore', 'pipe'], timeout: 120000, windowsHide: true,
            });
          } finally { await input.close(); }
        } else await promisify(execFile)('unzip', ['-q', archive, '-d', extracted], { timeout: 120000 });
        const prefix = values.chromium === 'headless' ? 'chrome-headless-shell-' : 'chrome-';
        const directory = backend === 'camoufox' ? extracted :
          join(extracted, arm ? 'chrome-linux' : prefix + (process.platform === 'win32' ? 'win64' : 'linux64'));
        // An explicit file pin covers the original bytes in the archive.
        if (release && !Object.hasOwn(entry.files, 'version.json'))
          await writeFile(join(directory, 'version.json'), JSON.stringify(release) + '\n', { mode: 0o600 });
        recheck = await verifyBuild(directory, entry, release);
        recheck(directory);
        recheckLock();
        try {
          renameSync(directory, destination);
        } catch (error) {
          // Another installer may have published the same build while we
          // extracted it. Its files have different identities from ours.
          if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
          recheck = await verifyBuild(destination, entry, release);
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
}

// Node 24.0 and 24.1 predate import.meta.main.
if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) await install();
