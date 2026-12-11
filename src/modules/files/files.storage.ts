import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

/**
 * Where file bytes are kept. The local-disk driver is used until SCT chooses cloud storage (S3 or similar);
 * a cloud driver only has to implement these three methods. Folder: SCT_STORAGE_DIR (default ./storage).
 */
export interface FileStorage {
  put(key: string, bytes: Buffer): Promise<void>;
  read(key: string): Promise<{ stream: Readable; size: number } | null>;
  remove(key: string): Promise<void>;
}

const root = path.resolve(process.env.SCT_STORAGE_DIR || 'storage');

function full(key: string): string {
  const p = path.resolve(root, key);
  if (!p.startsWith(root + path.sep)) throw new Error('Bad file key');
  return p;
}

export const localStorage: FileStorage = {
  async put(key, bytes) {
    const p = full(key);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, bytes);
  },
  async read(key) {
    const p = full(key);
    try {
      const s = await stat(p);
      return { stream: createReadStream(p), size: s.size };
    } catch {
      return null;
    }
  },
  async remove(key) {
    await rm(full(key), { force: true });
  },
};

export const storage: FileStorage = localStorage;
