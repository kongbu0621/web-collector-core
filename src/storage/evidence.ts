import { parseUniqueJson } from '../adapters/plain-json.js';
import { explicitFields } from '../contracts/data-fields.js';
import { createHash, randomUUID } from 'node:crypto';
import { opendirSync, type BigIntStats } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { HttpPage } from '../backends/impit.js';
import { runIdSchema, type PageResult, type SourceConfig } from '../contracts/schemas.js';
import { CollectorError } from '../contracts/errors.js';
import { artifactName, directory, info, visitDirectory } from './cleanup-files.js';
import { assertFileRevision, singleFileState, syncDirectory, unchanged, writeAtomicFile, type FileRevision } from './file-resources.js';
import { readBoundedUtf8 } from './bounded-file.js';
import { LocalLock } from './local-lock.js';
import { assertRunAvailable, withMaintenanceLock } from './maintenance.js';
import { safeDirectory, type RunStore } from './run-store.js';
import { assertDirectory, classifyStorage, holdDirectoryForSync, StorageOwner, storageFailure } from './storage-owner.js';

type Evidence = NonNullable<PageResult['evidence']>;
type Item = { name: string; expires: number; stat: BigIntStats };
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function checkInventory(dir: string, identity: BigIntStats, files: Item[]): void {
  assertDirectory(dir, identity);
  for (const file of files) assertFileRevision(join(dir, file.name), file.stat);
  const current = assertDirectory(dir, identity);
  if (current.mtimeNs !== identity.mtimeNs || current.ctimeNs !== identity.ctimeNs) throw storageFailure();
}

// Our own renames and unlinks change the directory timestamps. Compare the
// exact names against the original inventory plus only our changes. Stop at
// the first unexpected name, even if the directory has grown beyond the cap.
function confirmArtifacts(dir: string, identity: BigIntStats, files: Item[], staging?: string): void {
  const before = assertDirectory(dir, identity);
  const expected = new Set(files.map(file => file.name));
  // writeAtomicFile verifies its own temporary file immediately before rename.
  if (staging) expected.add(staging);
  const entries = opendirSync(dir);
  try {
    for (let entry; (entry = entries.readSync()) !== null;)
      if (!expected.delete(entry.name)) throw storageFailure();
  } finally { entries.closeSync(); }
  if (expected.size) throw storageFailure();
  checkInventory(dir, before, files);
}

async function inventory(dir: string) {
  const files: Item[] = [];
  const before = await info(dir);
  if (!before) return { files, identity: null };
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
  checkInventory(dir, before, files);
  return { files, identity: before };
}

// The writer lock excludes pruning while we combine committed names with
// files still on disk, including uncommitted and staging files after a crash.
export async function retainEvidence(store: RunStore, source: SourceConfig, page: HttpPage): Promise<Evidence> {
  const policy = source.evidence!, dir = store.evidenceDirectory;
  const evidence: Evidence = { files: [], omitted: [] };
  try {
    store.checkWriter();
    // Inventory and an earlier raw capture can both yield before the PNG
    // writer opens. Bind the image to this page before either operation.
    const text = page.text, screenshot = policy.screenshot ? page.screenshot : undefined;
    const pngSize = screenshot?.length ?? 0;
    const pngDigest = screenshot && pngSize <= policy.max_bytes ? digest(screenshot) : undefined;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const prefix = 'runs/' + store.run_id + '/artifacts/';
    const sizes = store.committedEvidenceSizes();
    const { files, identity } = await inventory(dir);
    if (!identity) throw storageFailure();
    const check = () => { store.checkWriter(); assertDirectory(dir, identity); };
    const confirm = (staging?: string) => {
      store.checkWriter();
      confirmArtifacts(dir, identity, files, staging);
      store.checkWriter();
    };
    for (const file of files) {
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
      const bytes = kind === 'raw' ? Buffer.from(text, 'utf8') : screenshot;
      if (!bytes) { evidence.omitted.push({ kind, reason: 'not_applicable' }); continue; }
      const size = kind === 'png' ? pngSize : bytes.length;
      if (sizes.size + evidence.files.length >= policy.max_files || used + size > policy.max_bytes) {
        evidence.omitted.push({ kind, reason: 'capacity' }); continue;
      }
      const expires = Math.min(deadline, now + lifetime * 1000);
      const name = String(expires).padStart(13, '0') + '-' + randomUUID() + '.' + kind;
      if (!artifactName.test(name) || sizes.has(prefix + name)) throw storageFailure();
      const file = join(dir, name);
      // Flush the artifacts entry in its parent before writing the first
      // file on this page. A previous attempt may have created the directory
      // but failed to sync it, so existence alone is insufficient.
      if (!evidence.files.length) await syncDirectory(dirname(dir));
      // This is a new capture. An intervening file must never become the
      // accepted previous revision of a replaceable destination.
      check();
      const revision: FileRevision = { current: undefined };
      const sha256 = await writeAtomicFile(file + '.tmp', file, handle => {
        // Reject reuse before writing anything that would consume quota.
        if (kind === 'png' && (bytes.length !== size || digest(bytes) !== pngDigest)) throw storageFailure();
        return handle.writeFile(bytes);
      }, revision, undefined, () => { confirm(name + '.tmp'); });
      check();
      if (!revision.current || revision.current.size !== BigInt(size) ||
          (kind === 'png' && sha256 !== pngDigest)) throw storageFailure();
      files.push({ name, expires, stat: revision.current });
      used += size;
      evidence.files.push({ kind, path: prefix + name, bytes: size, sha256,
        expires_at: new Date(expires).toISOString() });
    }
    // attempt_result delivery can separate the last write from page COMMIT.
    // Even an omission depends on the files that consumed the allowance.
    store.stageEvidence(evidence, () => confirm());
    return evidence;
  } catch { throw storageFailure(); }
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/);
const selection = z.preprocess(explicitFields('run_id', 'source_id', 'backend', 'session_ref'), z.union([
  z.strictObject({ run_id: runIdSchema }),
  z.strictObject({ source_id: id, backend: z.enum(['impit', 'chromium', 'camoufox']), session_ref: id }),
]));
export type PruneTarget = z.infer<typeof selection>;
const pruneOptions = z.preprocess(explicitFields('data_dir', 'target', 'apply'),
  z.strictObject({ data_dir: z.string().min(1), target: selection, apply: z.boolean().default(false) }));

// Hold the scanned directory through removal. A later unlink can fail, and a
// retry after a failed sync can find no expired files at all. In both cases
// flush this same directory before closing the handle and releasing the lock.
async function pruneExpired(owner: StorageOwner, checkWriter: () => void, area: string, identity: BigIntStats,
  files: Item[], expired: Item[], run: boolean) {
  const check = () => { checkWriter(); assertDirectory(area, identity); };
  await holdDirectoryForSync(owner, area, identity);
  for (const [index, item] of expired.entries()) {
    const path = join(area, item.name), stat = await info(path);
    if (!stat || stat.nlink !== 1n || !unchanged(item.stat, stat)) throw storageFailure();
    check();
    // Directory acquisition and the first asynchronous lookup both yield.
    // Revalidate live and temporary files too before the first removal.
    if (index === 0) checkInventory(area, identity, files);
    else assertFileRevision(path, stat);
    await unlink(path);
  }
  owner.resources.defer('prune-confirm', () => {
    try {
      check();
      // An empty retry still yields during directory sync. Confirm the
      // snapshot used to report zero removals, including in-place changes.
      if (!expired.length) checkInventory(area, identity, files);
      else if (run) {
        const removed = new Set(expired);
        confirmArtifacts(area, identity, files.filter(item => !removed.has(item)));
      } else assertFileRevision(join(area, 'state.json'), undefined);
      checkWriter();
    } catch { throw storageFailure(); }
  }, 15);
}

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
      const lock = owner.resources.own('writer', new LocalLock(), lock => lock.close(), 20);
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
    let files: Item[];
    let identity: BigIntStats | null;
    if (run) {
      const snapshot = await inventory(area);
      identity = snapshot.identity;
      files = snapshot.files;
    } else {
      files = [];
      identity = await directory(area);
      const path = join(dir, 'state.json'), stat = await info(path);
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1n) throw storageFailure();
        const state = parseUniqueJson(await readBoundedUtf8(path, 8388608)) as Record<string, unknown> | null;
        if (!unchanged(stat, await singleFileState(path))) throw storageFailure();
        if (state?.schema_version !== '1' || typeof state.binding !== 'string' || !/^[a-f0-9]{64}$/.test(state.binding) ||
            !state.state || typeof state.state !== 'object' || Array.isArray(state.state) ||
            (state.expires_at !== undefined && !Number.isSafeInteger(state.expires_at))) throw storageFailure();
        files.push({ name: 'state.json', expires: typeof state.expires_at === 'number' ? state.expires_at : Infinity, stat });
      }
    }
    const checkWriter = () => {
      lock.assertHeld();
      if (!run) {
        assertFileRevision(join(dir, 'writer.lock'), undefined);
        if (!files.length) assertFileRevision(join(dir, 'state.json'), undefined);
      }
    };
    checkWriter();
    // The final async lookup can already be stale when its promise settles.
    // Preview and a live session must get the same check as a deletion.
    if (!identity) assertFileRevision(area, undefined);
    else if (!run) checkInventory(area, identity, files);
    const expired = files.filter(item => item.expires <= now);
    if (apply && identity) await pruneExpired(owner, checkWriter, area, identity, files, expired, run);
    report = { schema_version: '4', operation: 'prune', dry_run: !apply, target,
      expired_files: expired.length, bytes: expired.reduce((sum, item) => sum + Number(item.stat.size), 0),
      removed: apply ? expired.length : 0 };
  } catch (error) { return owner.fail(classifyStorage(error)); }
  // Do not feed the same release failure back to its owner as a primary.
  await owner.close();
  return report;
}
