import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** A named pipe must not hang validation, and a growing file must not defeat
 * the input limit. Only parse complete regular files within the original size. */
export async function readJsonFile(path: string, maxBytes: number): Promise<unknown> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException).code;
    throw new Error('could not open JSON file' + (errno && /^[A-Z0-9_]+$/.test(errno) ? ' (' + errno + ')' : ''));
  }
  try {
    const stat = await file.stat();
    const size = stat.size;
    if (!stat.isFile() || size > maxBytes) throw new Error('expected a regular JSON file within ' + maxBytes + ' bytes');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('JSON file changed during read');
    try {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
        bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      return JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(0, size)));
    } catch {
      throw new Error('invalid JSON or incomplete file');
    }
  } finally {
    await file.close();
  }
}
