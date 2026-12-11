import { mkdir, open, rename } from 'node:fs/promises';
import { readBoundedUtf8 } from './bounded-file.js';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeDirectory, noSymlink, syncDirectory } from './run-store.js';
import { CollectorError } from '../contracts/errors.js';
import { LocalLock } from './local-lock.js';
import { hash } from '../contracts/hash.js';
import type { BackendName, SourceConfig } from '../contracts/schemas.js';
import { discardTemporaryFile } from './temporary-file.js';

// Cookie jars and fingerprint state are private local data, never public events.
export class SessionStore {
  state: Record<string, unknown> = {};
  private directory = '';
  private lock?: LocalLock;
  private binding = '';
  async open(dataDir: string, source: SourceConfig, backend: BackendName, version: string): Promise<void> {
    if (!source.session_ref) return;
    this.binding = hash({ source_id: source.source_id, source_version: source.source_version,
      hosts: source.allowed_hosts, resources: source.resource_hosts, private_addresses: source.allowed_private_addresses,
      backend, version, post_endpoints: source.read_only_post_endpoints, http: source.http, browser: source.browser });
    try {
      const root = await safeDirectory(dataDir, true);
      let directory = root;
      for (const part of ['sessions', source.source_id, backend, source.session_ref]) {
        directory = join(directory, part); await mkdir(directory, { recursive: true, mode: 0o700 }); await noSymlink(directory);
      }
      this.directory = directory;
      // Old exclusive-file locks are not silently removed during migration.
      try { await noSymlink(join(directory, 'writer.lock')); throw new CollectorError('RESUME_INCOMPATIBLE', 'session', 'Legacy session lock exists; stop its writer and migrate explicitly.'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      this.lock = new LocalLock(); await this.lock.acquire(join(directory, 'writer.sqlite'));
      const file = join(directory, 'state.json');
      try {
        await noSymlink(file);
        const saved = JSON.parse(await readBoundedUtf8(file, 8 * 1024 * 1024));
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error();
        if (saved.schema_version !== '1' || saved.binding !== this.binding)
          throw new CollectorError('RESUME_INCOMPATIBLE', 'session', 'Session configuration or browser build changed; use a new session_ref.');
        if (!saved.state || typeof saved.state !== 'object' || Array.isArray(saved.state)) throw new Error();
        this.state = saved.state;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } catch (error) {
      await this.close();
      if (error instanceof CollectorError) throw error;
      throw new CollectorError('STORAGE_ERROR', 'session', 'Cannot read the private session state.');
    }
  }
  async save(): Promise<void> {
    if (!this.lock) return;
    const temp = join(this.directory, randomUUID() + '.tmp'); let file: FileHandle | undefined, owned = false;
    try {
      if (!this.state || typeof this.state !== 'object' || Array.isArray(this.state)) throw new Error();
      const content = JSON.stringify({ schema_version: '1', binding: this.binding, state: this.state }) + '\n';
      if (Buffer.byteLength(content) > 8 * 1024 * 1024) throw new Error();
      file = await open(temp, 'wx', 0o600); owned = true; await file.writeFile(content); await file.sync(); await file.close(); file = undefined;
      await rename(temp, join(this.directory, 'state.json')); owned = false; await syncDirectory(this.directory);
    } catch { throw new CollectorError('STORAGE_ERROR', 'session', 'Cannot commit private session state.'); }
    finally { await discardTemporaryFile(file, temp, owned); }
  }
  async close(): Promise<void> {
    if (this.lock) { const lock = this.lock; this.lock = undefined; lock.close(); }
  }
}
