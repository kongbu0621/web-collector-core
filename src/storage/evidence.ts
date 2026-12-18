import { parseUniqueJson } from '../adapters/plain-json.js';
import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { HttpPage } from '../backends/impit.js';
import { runIdSchema, type PageResult, type SourceConfig } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { artifactName, directory, info, visitDirectory } from './cleanup-files.js';
import { assertFileRevision, singleFileState, syncDirectory, unchanged, writeAtomicFile } from './file-resources.js';
import { readBoundedUtf8 } from './bounded-file.js';
import { LocalLock } from './local-lock.js';
import { assertRunAvailable, withMaintenanceLock } from './maintenance.js';
import { safeDirectory, type RunStore } from './run-store.js';
import { classifyStorage, StorageOwner, storageFailure } from './storage-owner.js';

type Evidence = NonNullable<PageResult['evidence']>;
type Item = { name: string; expires: number; stat: BigIntStats };

async function inventory(dir: string): Promise<Item[]> {
  const files: Item[] = [];
  const before = await info(dir);
  if (!before) return files;
  if (!before.isDirectory()) throw storageFailure();
  await visitDirectory(dir, async entry => {
    const stat = await info(join(dir, entry.name)), match = artifactName.exec(entry.name);
    if (!match || files.length >= 2000 || !stat?.isFile() || stat.nlink !== 1n || stat.size > 1073741824n)
      throw storageFailure();
    files.push({ name: entry.name, expires: Number(match[1]), stat });
  });
  // A directory revision detects entries added or removed during traversal.
  // In-place writes need a separate check, including live and staging files.
  // Check the entire list before spending capacity or removing the first file.
  const after = await directory(dir);
  if (before.dev !== after.dev || before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw storageFailure();
  for (const file of files) assertFileRevision(join(dir, file.name), file.stat);
  return files;
}

// The writer lock excludes pruning while we combine committed names with
// files still on disk, including uncommitted and staging files after a crash.
export async function retainEvidence(store: RunStore, source: SourceConfig, page: HttpPage): Promise<Evidence> {
  const policy = source.evidence!, dir = store.evidenceDirectory;
  const evidence: Evidence = { files: [], omitted: [] };
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const prefix = 'runs/' + store.run_id + '/artifacts/';
    const sizes = store.committedEvidenceSizes();
    for (const file of await inventory(dir)) {
      const path = prefix + file.name;
      sizes.set(path, Math.max(sizes.get(path) ?? 0, Number(file.stat.size)));
    }
    let used = 0;
    for (const size of sizes.values()) used += size;
    const lifetime = Math.min(policy.retain_seconds, (source.retention?.retain_days ?? 7) * 86400);
    const deadline = store.evidenceDeadline(source);
    for (const kind of ['raw', 'png'] as const) {
      if (kind === 'raw' ? !policy.raw : !policy.screenshot) continue;
      const now = Date.now();
      if (now >= deadline) { evidence.omitted.push({ kind, reason: 'not_applicable' }); continue; }
      const bytes = kind === 'raw' ? Buffer.from(page.text, 'utf8') : page.screenshot;
      if (!bytes) { evidence.omitted.push({ kind, reason: 'not_applicable' }); continue; }
      if (sizes.size + evidence.files.length >= policy.max_files || used + bytes.length > policy.max_bytes) {
        evidence.omitted.push({ kind, reason: 'capacity' }); continue;
      }
      const expires = Math.min(deadline, now + lifetime * 1000);
      const name = expires + '-' + randomUUID() + '.' + kind;
      const file = join(dir, name);
      if (await info(file)) throw storageFailure();
      await writeAtomicFile(file + '.tmp', file, handle => handle.writeFile(bytes));
      used += bytes.length;
      evidence.files.push({ kind, path: prefix + name, bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), expires_at: new Date(expires).toISOString() });
    }
    return evidence;
  } catch { throw storageFailure(); }
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const selection = z.union([
  z.strictObject({ run_id: runIdSchema }),
  z.strictObject({ source_id: id, backend: z.enum(['impit', 'chromium', 'camoufox']), session_ref: id }),
]);
export type PruneTarget = z.infer<typeof selection>;
const pruneOptions = z.strictObject({ data_dir: z.string().min(1), target: selection, apply: z.boolean().default(false) });

// Only expired optional files. No access to run.sqlite, outputs or live browser state.
export async function pruneLocal(options: { data_dir: string; target: PruneTarget; apply?: boolean }) {
  const parsed = pruneOptions.safeParse(options);
  if (!parsed.success)
    throw new CollectorError('CONFIG_INVALID', 'prune', 'Expected one run or one scoped session.');
  const { data_dir, target, apply } = parsed.data;
  const owner = new StorageOwner();
  let report;
  try {
    const root = await safeDirectory(data_dir, false);
    const parts = 'run_id' in target ? ['runs', target.run_id] : ['sessions', target.source_id, target.backend, target.session_ref];
    const dir = join(root, ...parts);
    const acquire = async () => {
      let path = root;
      for (const part of parts) { path = join(path, part); await directory(path); }
      const lock = owner.resources.own('writer', new LocalLock(), lock => lock.close());
      await lock.acquire(join(dir, 'writer.sqlite'), false);
      return lock;
    };
    let lock: LocalLock;
    if ('run_id' in target) lock = await withMaintenanceLock(root, async () => {
      await assertRunAvailable(root, target.run_id); return acquire();
    });
    else {
      if (await info(join(dir, 'writer.lock'))) throw storageFailure();
      lock = await acquire();
    }
    const now = Date.now(), run = 'run_id' in target, area = run ? join(dir, 'artifacts') : dir;
    const expired: Item[] = [];
    if (run) {
      for (const item of await inventory(area)) if (item.expires <= now) expired.push(item);
    } else {
      const path = join(dir, 'state.json'), stat = await info(path);
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1n) throw storageFailure();
        const state = parseUniqueJson(await readBoundedUtf8(path, 8388608)) as Record<string, unknown> | null;
        if (!unchanged(stat, await singleFileState(path))) throw storageFailure();
        if (state?.schema_version !== '1' || typeof state.binding !== 'string' || !/^[a-f0-9]{64}$/.test(state.binding) ||
            !state.state || typeof state.state !== 'object' || Array.isArray(state.state) ||
            (state.expires_at !== undefined && !Number.isSafeInteger(state.expires_at))) throw storageFailure();
        if (typeof state.expires_at === 'number' && state.expires_at <= now)
          expired.push({ name: 'state.json', expires: state.expires_at, stat });
      }
    }
    lock.assertHeld();
    if (apply && expired.length) {
      for (const item of expired) {
        const path = join(area, item.name), stat = await info(path);
        if (!stat || stat.nlink !== 1n || !unchanged(item.stat, stat)) throw storageFailure();
        lock.assertHeld();
        assertFileRevision(path, stat);
        await unlink(path);
      }
      await syncDirectory(area);
    }
    report = { schema_version: '4', operation: 'prune', dry_run: !apply, target,
      expired_files: expired.length, bytes: expired.reduce((sum, item) => sum + Number(item.stat.size), 0),
      removed: apply ? expired.length : 0 };
  } catch (error) { return owner.fail(classifyStorage(error)); }
  // Do not feed the same release failure back to its owner as a primary.
  await owner.close();
  return report;
}
