import { parseUniqueJson } from '../adapters/plain-json.js';
import { mkdir, unlink } from 'node:fs/promises';
import { readBoundedUtf8 } from './bounded-file.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CookieJar } from 'tough-cookie';
import { safeDirectory, noSymlink } from './run-store.js';
import { CollectorError } from '../contracts/errors.js';
import { LocalLock } from './local-lock.js';
import { hash } from '../contracts/hash.js';
import type { BackendName, SourceConfig } from '../contracts/schemas.js';
import { assertFileRevision, singleFileState, unchanged, writeAtomicFile, syncDirectory, type FileRevision } from './file-resources.js';
import { StorageOwner, storageFailure } from './storage-owner.js';

// Cookie jars and fingerprint state are private local data, never public events.
export class SessionStore {
  state: Record<string, unknown> = {};
  private directory = '';
  private lock?: LocalLock;
  private invalidated = false;
  private invalidation?: Promise<void>;
  private restored = false;
  private idle?: number;
  private binding = '';
  private owner?: StorageOwner;
  private opening = false;
  private readonly revision: FileRevision = { current: undefined };
  private updates = Promise.resolve();
  async open(dataDir: string, source: SourceConfig, backend: BackendName, version: string): Promise<void> {
    const sessionRef = source.session_ref;
    if (this.opening || (this.owner && !this.owner.closed)) throw storageFailure();
    this.invalidated = false;
    this.invalidation = undefined;
    this.restored = false;
    this.revision.current = undefined;
    this.idle = source.session_idle_seconds;
    this.state = {};
    if (!sessionRef) return;
    const owner = this.owner = new StorageOwner();
    this.opening = true;
    try { await owner.run(async () => {
      this.binding = hash({ source_id: source.source_id, source_version: source.source_version,
        hosts: source.allowed_hosts, resources: source.resource_hosts, private_addresses: source.allowed_private_addresses,
        backend, version, post_endpoints: source.read_only_post_endpoints, http: source.http, browser: source.browser });
      const root = await safeDirectory(dataDir, true);
      let directory = root;
      for (const part of ['sessions', source.source_id, backend, sessionRef]) {
        directory = join(directory, part); await mkdir(directory, { recursive: true, mode: 0o700 }); await noSymlink(directory);
      }
      this.directory = directory;
      // Old exclusive-file locks are not silently removed during migration.
      try { await noSymlink(join(directory, 'writer.lock')); throw new CollectorError('RESUME_INCOMPATIBLE', 'session', 'Legacy session lock exists; stop its writer and migrate explicitly.'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      this.lock = owner.resources.own('session-lock', new LocalLock(), lock => { this.lock = undefined; return lock.close(); });
      await this.lock.acquire(join(directory, 'writer.sqlite'));
      const file = join(directory, 'state.json');
      // Only the initial lookup can establish that there is no saved session.
      const before = await singleFileState(file);
      this.lock.assertHeld();
      if (!before) return;
      const text = await readBoundedUtf8(file, 8 * 1024 * 1024);
      // Do not restore or expire a different generation using the old bytes.
      if (!unchanged(before, await singleFileState(file))) throw storageFailure();
      this.lock.assertHeld();
      const saved = parseUniqueJson(text) as Record<string, unknown> | null;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error();
      if (saved.schema_version !== '1' || saved.binding !== this.binding)
        throw new CollectorError('RESUME_INCOMPATIBLE', 'session', 'Session configuration or browser build changed; use a new session_ref.');
      if (!saved.state || typeof saved.state !== 'object' || Array.isArray(saved.state)) throw new Error();
      if (saved.expires_at !== undefined && !Number.isSafeInteger(saved.expires_at)) throw storageFailure();
      const expiry = Math.min(typeof saved.expires_at === 'number' ? saved.expires_at : Infinity,
        this.idle ? Number(before.mtimeNs) / 1e6 + this.idle * 1000 : Infinity);
      assertFileRevision(file, before);
      if (Date.now() >= expiry) {
        await unlink(file); await syncDirectory(directory);
      } else {
        this.revision.current = before;
        this.state = saved.state as Record<string, unknown>;
        this.restored = true;
      }
    });
      owner.assertAccepting();
    } catch (error) {
      return owner.fail(error instanceof CollectorError ? error : new CollectorError('STORAGE_ERROR', 'session', 'Cannot read the private session state.'));
    } finally { this.opening = false; }
  }
  async restoreHttpCookies(): Promise<CookieJar> {
    const empty = new CookieJar();
    if (!this.restored || this.invalidated) return empty;
    try {
      const saved = this.state.cookies;
      if (!saved || typeof saved !== 'object' || !('cookies' in saved) || !Array.isArray(saved.cookies))
        throw storageFailure();
      // deserialize() can silently omit unreadable entries or merge duplicates.
      // Only accept the lossless format written by our default in-memory jar.
      if (!isDeepStrictEqual({ ...saved, cookies: [] }, await empty.serialize())) throw storageFailure();
      const jar = await CookieJar.deserialize(saved);
      if (!isDeepStrictEqual(saved, await jar.serialize())) throw storageFailure();
      return jar;
    } catch { throw storageFailure(); }
  }
  saveHttpCookies(jar: CookieJar): Promise<void> {
    return this.save(jar);
  }
  // The writer lock excludes other stores. Order operations within this
  // store too, so an in-flight rename cannot recreate an invalidated file.
  private update(action: () => Promise<void>): Promise<void> {
    if (!this.lock || this.invalidated) return Promise.resolve();
    return this.owner!.run(() => {
      const result = this.updates.then(() => this.invalidated ? undefined : action());
      // Each caller receives its own failure. Later cleanup must still run.
      this.updates = result.catch(() => {});
      return result;
    });
  }
  invalidate(): Promise<void> {
    // Do not cache a premature invalidation for the session being loaded.
    if (this.opening) return Promise.reject(storageFailure());
    if (!this.lock) return Promise.resolve();
    // The in-memory flag blocks further saves immediately during removal.
    // All callers still need the result of unlink and directory sync.
    return this.invalidation ??= this.update(async () => {
      this.invalidated = true; this.state = {};
      try {
        const path = join(this.directory, 'state.json');
        const current = await singleFileState(path);
        if (!unchanged(this.revision.current, current)) throw storageFailure();
        this.lock!.assertHeld();
        if (current) {
          assertFileRevision(path, current);
          await unlink(path);
        }
        this.revision.current = undefined;
        await syncDirectory(this.directory);
      } catch { throw storageFailure(); }
    });
  }
  save(jar?: CookieJar): Promise<void> {
    if (this.opening) return Promise.reject(storageFailure());
    return this.update(async () => {
      const temp = join(this.directory, randomUUID() + '.tmp');
      try {
        // Serialization belongs to the same lifetime as publication.
        // close() must join it before releasing the lock for another open.
        if (jar) this.state.cookies = await jar.serialize();
        if (!this.state || typeof this.state !== 'object' || Array.isArray(this.state)) throw new Error();
        const content = JSON.stringify({ schema_version: '1', binding: this.binding, state: this.state,
          ...(this.idle ? { expires_at: Date.now() + this.idle * 1000 } : {}) }) + '\n';
        if (Buffer.byteLength(content) > 8 * 1024 * 1024) throw new Error();
        await writeAtomicFile(temp, join(this.directory, 'state.json'), file => file.writeFile(content),
          this.revision, undefined, () => { this.lock!.assertHeld(); });
        this.lock!.assertHeld();
      } catch (error) { if (error instanceof CollectorError && error.code === 'STORAGE_ERROR') throw error; throw new CollectorError('STORAGE_ERROR', 'session', 'Cannot commit private session state.'); }
    });
  }
  close(): Promise<void> { return this.owner?.close() ?? Promise.resolve(); }
}
