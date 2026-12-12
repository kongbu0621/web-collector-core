import { createHash, randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { HttpPage } from '../backends/impit.js';
import type { PageResult, SourceConfig } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { directory, info, runIdPattern, visitDirectory } from './cleanup-files.js';
import { syncDirectory, writeAtomicFile } from './file-resources.js';
import { readBoundedUtf8 } from './bounded-file.js';
import { LocalLock } from './local-lock.js';
import { assertRunAvailable, withMaintenanceLock } from './maintenance.js';
import { safeDirectory, type RunStore } from './run-store.js';
import { classifyStorage, StorageOwner, storageFailure } from './storage-owner.js';

type Evidence = NonNullable<PageResult['evidence']>;
const filename = /^(\d{13})-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.(raw|png)(?:\.tmp)?$/;
type Item = { name: string; bytes: number; expires: number; dev: bigint; ino: bigint };

async function inventory(dir: string): Promise<Item[]> {
  const files: Item[] = [];
  if (!await info(dir)) return files;
  await directory(dir);
  await visitDirectory(dir, async entry => {
    const stat = await info(join(dir, entry.name)), match = filename.exec(entry.name);
    if (!match || files.length >= 2000 || !stat?.isFile() || stat.nlink !== 1n || stat.size > 1073741824n)
      throw storageFailure();
    files.push({ name: entry.name, bytes: Number(stat.size), expires: Number(match[1]), dev: stat.dev, ino: stat.ino });
  });
  return files;
}

// Runs already hold the writer lock. A crash may leave a private orphan, so count
// every file (including staging files) after recovery, regardless of the journal.
export async function retainEvidence(store: RunStore, source: SourceConfig, page: HttpPage): Promise<Evidence> {
  const policy = source.evidence!, dir = store.evidenceDirectory;
  const evidence: Evidence = { files: [], omitted: [] };
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const files = await inventory(dir);
    let used = files.reduce((sum, file) => sum + file.bytes, 0);
    const lifetime = Math.min(policy.retain_seconds, (source.retention?.retain_days ?? 7) * 86400,
      (source.retention?.source_max_days ?? Infinity) * 86400);
    for (const kind of ['raw', 'png'] as const) {
      if (kind === 'raw' ? !policy.raw : !policy.screenshot) continue;
      const bytes = kind === 'raw' ? Buffer.from(page.text, 'utf8') : page.screenshot;
      if (!bytes) { evidence.omitted.push({ kind, reason: 'not_applicable' }); continue; }
      if (files.length + evidence.files.length >= policy.max_files || used + bytes.length > policy.max_bytes) {
        evidence.omitted.push({ kind, reason: 'capacity' }); continue;
      }
      const expires = Date.now() + lifetime * 1000;
      const name = expires + '-' + randomUUID() + '.' + kind;
      const file = join(dir, name);
      if (await info(file)) throw storageFailure();
      await writeAtomicFile(file + '.tmp', file, handle => handle.writeFile(bytes));
      used += bytes.length;
      evidence.files.push({ kind, path: 'runs/' + store.run_id + '/artifacts/' + name, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), expires_at: new Date(expires).toISOString() });
    }
    return evidence;
  } catch { throw storageFailure(); }
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const selection = z.union([
  z.strictObject({ run_id: z.string().regex(runIdPattern) }),
  z.strictObject({ source_id: id, backend: z.enum(['impit', 'chromium', 'camoufox']), session_ref: id }),
]);
export type PruneTarget = z.infer<typeof selection>;

// Only expired optional files. No access to run.sqlite, outputs or live browser state.
export async function pruneLocal(options: { data_dir: string; target: PruneTarget; apply?: boolean }) {
  const parsed = selection.safeParse(options.target);
  if (!parsed.success || (options.apply !== undefined && typeof options.apply !== 'boolean'))
    throw new CollectorError('CONFIG_INVALID', 'prune', 'Expected one run or one scoped session.');
  const target = parsed.data, apply = options.apply === true;
  const owner = new StorageOwner();
  try {
    const root = await safeDirectory(options.data_dir, false);
    const parts = 'run_id' in target ? ['runs', target.run_id] : ['sessions', target.source_id, target.backend, target.session_ref];
    const dir = join(root, ...parts);
    const acquire = async () => {
      let path = root;
      for (const part of parts) { path = join(path, part); await directory(path); }
      const lock = owner.resources.own('writer', new LocalLock(), lock => lock.close());
      await lock.acquire(join(dir, 'writer.sqlite'), false);
    };
    if ('run_id' in target) await withMaintenanceLock(root, async () => {
      await assertRunAvailable(root, target.run_id); await acquire();
    });
    else {
      if (await info(join(dir, 'writer.lock'))) throw storageFailure();
      await acquire();
    }
    const now = Date.now(), run = 'run_id' in target, area = run ? join(dir, 'artifacts') : dir;
    const expired: Item[] = [];
    if (run) {
      for (const item of await inventory(area)) if (item.expires <= now) expired.push(item);
    } else {
      const path = join(dir, 'state.json'), stat = await info(path);
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1n) throw storageFailure();
        const state = JSON.parse(await readBoundedUtf8(path, 8388608));
        if (state?.schema_version !== '1' || typeof state.binding !== 'string' ||
            (state.expires_at !== undefined && !Number.isSafeInteger(state.expires_at))) throw storageFailure();
        if (state.expires_at <= now) expired.push({ name: 'state.json', bytes: Number(stat.size),
          expires: state.expires_at, dev: stat.dev, ino: stat.ino });
      }
    }
    if (apply && expired.length) {
      for (const item of expired) {
        const path = join(area, item.name), stat = await info(path);
        if (!stat?.isFile() || stat.nlink !== 1n || stat.dev !== item.dev || stat.ino !== item.ino ||
            Number(stat.size) !== item.bytes) throw storageFailure();
        await unlink(path);
      }
      await syncDirectory(area);
    }
    const report = { schema_version: '4', operation: 'prune', dry_run: !apply, target,
      expired_files: expired.length, bytes: expired.reduce((sum, item) => sum + item.bytes, 0),
      removed: apply ? expired.length : 0 };
    await owner.close();
    return report;
  } catch (error) { return owner.fail(classifyStorage(error)); }
}
