import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ResourceScope } from '../core/resource-scope.js';
import { decideCleanup } from '../core/cleanup-decision.js';
import { closeFile, unchanged } from './file-resources.js';

// A caller inspecting a collection of files can isolate an invalid input.
// An I/O failure instead means it could not complete the inspection.
export class InvalidLocalFile extends Error {}

// Local configuration/state inputs must be finite ordinary files. Nonblocking
// open prevents a FIFO from hanging before its type can be checked. Check the
// open handle, and enforce the byte ceiling again while reading a growing file.
export async function readBoundedFile(path: string | URL, maxBytes: number, privateFile = false): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid local file limit');
  const owner = new ResourceScope(); let primary: unknown;
  try {
    const file = await owner.acquire('input-file', () => open(path, constants.O_RDONLY | constants.O_NONBLOCK | (privateFile ? constants.O_NOFOLLOW : 0)), closeFile);
    const info = await file.stat({ bigint: true });
    if (privateFile && (!process.getuid || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n || (info.mode & 0o077n) !== 0n))
      throw new InvalidLocalFile('Expected owner-only private file');
    if (!info.isFile() || info.size > maxBytes) throw new InvalidLocalFile('Unsupported local input file');
    const chunks: Buffer[] = []; let size = 0;
    // A short read is not EOF. Fill the same allocation before reserving
    // another one, so a small slice never retains a whole chunk per read.
    let chunk = Buffer.alloc(Math.min(65536, maxBytes + 1)), offset = 0;
    while (true) {
      const remaining = chunk.length - offset;
      const { bytesRead } = await file.read(chunk, offset, remaining, null);
      // An invalid count is an I/O failure, even after a complete JSON value.
      // Only a numeric zero can end the read and authorize use of the bytes.
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > remaining)
        throw new Error('Invalid local file read count');
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > maxBytes) throw new InvalidLocalFile('Local file exceeds its byte limit');
      offset += bytesRead;
      if (offset === chunk.length) {
        chunks.push(chunk);
        chunk = Buffer.alloc(Math.min(65536, maxBytes - size + 1));
        offset = 0;
      }
    }
    // A prefix or a mixture of two revisions can itself be valid JSON.
    // Recheck the open handle before passing any bytes to a parser.
    if (!unchanged(info, await file.stat({ bigint: true })))
      throw new InvalidLocalFile('Local input changed during the read');
    if (size < info.size) throw new Error('Local input ended prematurely');
    if (offset) chunks.push(chunk.subarray(0, offset));
    return Buffer.concat(chunks, size);
  } catch (error) { primary = error; throw error; }
  finally { const failures = await owner.close(); if (failures.length) throw decideCleanup(primary, failures)!; }
}

export async function readBoundedUtf8(path: string | URL, maxBytes: number): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedFile(path, maxBytes));
}
