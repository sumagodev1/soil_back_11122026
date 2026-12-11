import { z } from 'zod';
import { PURPOSE_CODES } from './files.catalog';

export const presignSchema = z.strictObject({
  purpose: z.enum(PURPOSE_CODES),
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(3).max(100),
  sizeBytes: z.number().int().positive(),
});

export const fileUrlQuery = z.object({ fileKey: z.string().trim().min(5).max(200) });

export type PresignInput = z.infer<typeof presignSchema>;
