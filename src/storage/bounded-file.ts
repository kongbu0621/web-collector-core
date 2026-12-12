import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { closeFile } from './file-resources.js';

// Local configuration/state inputs must be finite ordinary files. Nonblocking
// open prevents a FIFO from hanging before its type can be checked. Check the
// open handle, and enforce the byte ceiling again while reading a growing file.
export async function readBoundedFile(path: string | URL, maxBytes: number, privateFile = false): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid local file limit');
  const owner = new ResourceScope(); let primary: unknown;
  try {
    const file = await owner.acquire('input-file', () => open(path, constants.O_RDONLY | constants.O_NONBLOCK | (privateFile ? constants.O_NOFOLLOW : 0)), closeFile);
    const info = await file.stat();
    if (privateFile && (!process.getuid || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) !== 0))
      throw new Error('Expected owner-only private file');
    if (!info.isFile() || info.size > maxBytes) throw new Error('Unsupported local input file');
    const chunks: Buffer[] = []; let size = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, maxBytes - size + 1));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maxBytes) throw new Error('Local file exceeds its byte limit');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, size);
  } catch (error) { primary = error; throw error; }
  finally { const failures = await owner.close(); if (failures.length) throw decideCleanup(primary, failures)!; }
}

export async function readBoundedUtf8(path: string | URL, maxBytes: number): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedFile(path, maxBytes));
}
