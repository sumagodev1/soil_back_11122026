import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import type { ErrorDetail } from '../../shared/errors/AppError';

/** Pieces shared by the Farmer App profile and My Documents services (contract "profile"). */

/** 409 when the farmer row changed between the read and the locked write. */
export const PROFILE_CHANGED = 'Your profile was changed meanwhile. Please reload and try again.';
/** `newValues.via` of audit rows written from the Farmer App. */
export const VIA = 'FARMER_APP';

export const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
export const asDate = (v: string | null | undefined) => (v ? new Date(`${v}T00:00:00Z`) : null);

/**
 * Pre-checks the fileKeys a farmer sent, with the same 4 tests as filesService.attach, so the app gets a 422 per key
 * (`<field>.<i>`, or `<field>` alone when `single`) instead of attach's 400. attach still runs inside the transaction
 * (a race then fails safely with 400).
 */
export async function fileKeyIssues(
  access: AccessContext,
  keys: string[],
  purpose: string,
  field: string,
  single = false,
): Promise<ErrorDetail[]> {
  if (!keys.length) return [];
  const files = await prisma.storedFile.findMany({
    where: { key: { in: keys } },
    select: { key: true, status: true, purpose: true, uploadedById: true },
  });
  const byKey = new Map(files.map((f) => [f.key, f]));
  const issues: ErrorDetail[] = [];
  keys.forEach((k, i) => {
    const f = byKey.get(k);
    const message =
      !f || f.uploadedById !== access.userId
        ? 'This file was not found among your uploads.'
        : f.status === 'PENDING'
          ? 'This file has not finished uploading.'
          : f.status !== 'UPLOADED'
            ? 'This file is already used.'
            : f.purpose !== purpose
              ? 'This file was uploaded for another purpose.'
              : null;
    if (message) issues.push({ field: single ? field : `${field}.${i}`, message });
  });
  return issues;
}
