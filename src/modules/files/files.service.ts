import { createHmac, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { safeEqual } from '../../utils/crypto';
import { getSetting } from '../settings/settings.service';
import { bytesMatch, kindOf, PURPOSE_BY_CODE, type FileKind, type Purpose } from './files.catalog';
import { storage } from './files.storage';
import type { PresignInput } from './files.validator';

/**
 * File uploads (Development Plan §13.1.5): presign → PUT the bytes to the returned URL → send the
 * fileKey in the business API, which attaches the file to its record. Downloads go through a
 * short-lived signed URL after an access check.
 */
export const UPLOAD_URL_TTL_SEC = 600;
export const DOWNLOAD_URL_TTL_SEC = 300;
const SECRET = `${env.JWT_ACCESS_SECRET}:sct-files`;

// ── Signed tokens: base64url(JSON).signature ────────────────────────────────
type TokenBody = { k: string; u?: string; e: number; t: 'up' | 'down' };
function sign(body: TokenBody): string {
  const data = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${data}.${createHmac('sha256', SECRET).update(data).digest('base64url')}`;
}
function verify(token: string, type: TokenBody['t']): TokenBody {
  const [data, sig] = token.split('.');
  if (!data || !sig || !safeEqual(sig, createHmac('sha256', SECRET).update(data).digest('base64url')))
    throw new ForbiddenError('This link is not valid');
  const body = JSON.parse(Buffer.from(data, 'base64url').toString()) as TokenBody;
  if (body.t !== type) throw new ForbiddenError('This link is not valid');
  if (body.e < Date.now() / 1000) throw new ForbiddenError('This link has expired. Ask for a new one.');
  return body;
}

export async function maxBytes(p: Purpose): Promise<number> {
  const mb = typeof p.maxMb === 'number' ? p.maxMb : await getSetting<number>(p.maxMb.setting);
  return mb * 1024 * 1024;
}

function mayUpload(access: AccessContext, p: Purpose): boolean {
  if (access.isSuperAdmin) return true;
  if (p.roles?.some((r) => access.roles.some((x) => x.code === r))) return true;
  return !!p.permissions?.some((k) => access.can(k));
}

/**
 * Who may open an attached file, by what it is attached to. A module registers a rule for its record
 * type; otherwise only the uploader and Super Admin may open it.
 */
type FileRule = (access: AccessContext, refId: string) => Promise<boolean>;
const rules = new Map<string, FileRule>();
export function registerFileAccess(refType: string, rule: FileRule) {
  rules.set(refType, rule);
}

const EXT: Record<FileKind, string> = {
  jpg: 'jpg',
  png: 'png',
  pdf: 'pdf',
  doc: 'doc',
  docx: 'docx',
  xls: 'xls',
  xlsx: 'xlsx',
  aac: 'aac',
  m4a: 'm4a',
  mp4: 'mp4',
  csv: 'csv',
};

/**
 * Short-lived download URL of an attached file WITHOUT an access check: only for files every caller of a role-based
 * app API may see (step 17: product images in the Distributor app catalogue). The caller decides that.
 */
export function signedDownloadUrl(key: string, baseUrl: string) {
  const token = sign({ k: key, e: Math.floor(Date.now() / 1000) + DOWNLOAD_URL_TTL_SEC, t: 'down' });
  return `${baseUrl}/files/download/${token}`;
}

export const filesService = {
  purposes() {
    return [...PURPOSE_BY_CODE.values()];
  },

  async presign(access: AccessContext, input: PresignInput, baseUrl: string) {
    const p = PURPOSE_BY_CODE.get(input.purpose)!;
    if (p.serverOnly) throw new BadRequestError(`Files for ${p.label} are created by the server.`);
    if (!mayUpload(access, p)) throw new ForbiddenError(`You cannot upload files for ${p.label}`);
    const kind = kindOf(input.fileName, input.mimeType);
    const max = await maxBytes(p);
    const refusal = p.refusal?.replace('{mb}', String(max / 1024 / 1024));
    if (!kind || !p.kinds.includes(kind))
      throw new BadRequestError(refusal ?? `${p.label}: only ${p.kinds.map((k) => k.toUpperCase()).join(', ')} files`);
    if (input.sizeBytes > max) throw new BadRequestError(refusal ?? `${p.label}: the file must be ${max / 1024 / 1024} MB or smaller`);
    const now = new Date();
    const key = `uploads/${p.folder}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.${EXT[kind]}`;
    await prisma.storedFile.create({
      data: {
        key,
        purpose: p.code,
        originalName: input.fileName,
        mimeType: MIME_OF(kind, input.mimeType),
        sizeBytes: input.sizeBytes,
        uploadedById: access.userId,
      },
    });
    const token = sign({ k: key, u: access.userId, e: Math.floor(Date.now() / 1000) + UPLOAD_URL_TTL_SEC, t: 'up' });
    return { fileKey: key, uploadUrl: `${baseUrl}/uploads/${token}`, method: 'PUT', expiresInSec: UPLOAD_URL_TTL_SEC };
  },

  /** Receives the bytes for a presigned upload. The token is the credential. */
  async receive(token: string, bytes: Buffer) {
    const { k } = verify(token, 'up');
    const f = await prisma.storedFile.findUnique({ where: { key: k } });
    if (!f) throw new NotFoundError('Upload');
    if (f.status !== 'PENDING') throw new BadRequestError('This file was already uploaded');
    if (!bytes.length) throw new BadRequestError('The request body is empty');
    if (bytes.length > f.sizeBytes) throw new BadRequestError(`The file is larger than the ${f.sizeBytes} bytes declared`);
    const kind = k.split('.').pop() as FileKind;
    if (!bytesMatch(kind, bytes)) throw new BadRequestError(`The file is not a real ${kind.toUpperCase()} file`);
    await storage.put(k, bytes);
    await prisma.storedFile.update({ where: { key: k }, data: { status: 'UPLOADED', sizeBytes: bytes.length, uploadedAt: new Date() } });
    return { fileKey: k, sizeBytes: bytes.length };
  },

  /**
   * Called by a business API with the fileKeys it was sent: each must be the caller's own uploaded,
   * unused file of an allowed purpose. Marks them attached to the record.
   */
  async attach(
    access: AccessContext,
    keys: string[],
    purposes: string[],
    ref: { type: string; id: string },
    tx: Prisma.TransactionClient = prisma,
  ) {
    if (!keys.length) return [];
    const unique = [...new Set(keys)];
    const files = await tx.storedFile.findMany({ where: { key: { in: unique } } });
    for (const k of unique) {
      const f = files.find((x) => x.key === k);
      if (!f || f.uploadedById !== access.userId) throw new BadRequestError(`File ${k} was not found among your uploads`);
      if (f.status === 'PENDING') throw new BadRequestError(`File ${f.originalName} has not finished uploading`);
      if (f.status === 'ATTACHED') throw new BadRequestError(`File ${f.originalName} is already used`);
      if (!purposes.includes(f.purpose)) throw new BadRequestError(`File ${f.originalName} was uploaded for another purpose`);
    }
    // Atomic claim: only rows still UPLOADED by the caller (and of an allowed purpose) are taken. Under READ
    // COMMITTED a concurrent request that attached the same key first makes this match fewer rows (the row is
    // re-checked after its lock is released), so the loser throws and its whole transaction rolls back.
    const { count } = await tx.storedFile.updateMany({
      where: { key: { in: unique }, status: 'UPLOADED', uploadedById: access.userId, purpose: { in: purposes } },
      data: { status: 'ATTACHED', refType: ref.type, refId: ref.id },
    });
    if (count !== unique.length) throw new BadRequestError('A file is already used');
    return files.map((f) => ({ fileKey: f.key, name: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes }));
  },

  async canOpen(access: AccessContext, key: string) {
    const f = await prisma.storedFile.findUnique({ where: { key } });
    if (!f || f.status === 'PENDING') return null;
    if (access.isSuperAdmin || f.uploadedById === access.userId) return f;
    const rule = f.refType && f.refId ? rules.get(f.refType) : undefined;
    return rule && (await rule(access, f.refId!)) ? f : null;
  },

  /** Short-lived download URL for a file the caller may open (C15). */
  async url(access: AccessContext, key: string, baseUrl: string) {
    const f = await filesService.canOpen(access, key);
    if (!f) throw new NotFoundError('File');
    const token = sign({ k: f.key, e: Math.floor(Date.now() / 1000) + DOWNLOAD_URL_TTL_SEC, t: 'down' });
    return { url: `${baseUrl}/files/download/${token}`, name: f.originalName, mimeType: f.mimeType, expiresInSec: DOWNLOAD_URL_TTL_SEC };
  },

  async open(token: string) {
    const { k } = verify(token, 'down');
    const f = await prisma.storedFile.findUnique({ where: { key: k } });
    const bytes = f ? await storage.read(k) : null;
    if (!f || !bytes) throw new NotFoundError('File');
    return { file: f, ...bytes };
  },

  /** Daily: removes uploads never used by a record within a day. */
  async cleanupUnused(olderThanHours = 24) {
    const cutoff = new Date(Date.now() - olderThanHours * 3600_000);
    const stale = await prisma.storedFile.findMany({
      where: { status: { in: ['PENDING', 'UPLOADED'] }, createdAt: { lt: cutoff } },
      select: { id: true, key: true },
      take: 5000,
    });
    for (const f of stale) await storage.remove(f.key);
    await prisma.storedFile.deleteMany({ where: { id: { in: stale.map((f) => f.id) } } });
    return stale.length;
  },
};

function MIME_OF(kind: FileKind, declared: string) {
  return kind === 'jpg' ? 'image/jpeg' : declared.toLowerCase();
}
