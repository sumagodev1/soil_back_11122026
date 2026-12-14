import { z } from 'zod';

/** Farmer App content group (F7.1–F7.15): technology, products, calculator, crop guidance, Knowledge Centre, saved items. */
const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);

/** Optional search text: trimmed, empty = absent, min–max characters. */
const searchText = (min: number, max: number, minMsg: string) =>
  z
    .string()
    .trim()
    .max(max, `Search: at most ${max} characters`)
    .optional()
    .transform((v) => v || undefined)
    .refine((v) => v === undefined || v.length >= min, minMsg);
const knowledgeSearch = searchText(2, 100, 'Type at least 2 characters to search.');

export const idParams = z.object({ id: z.uuid('Invalid id') });
export const cropParams = z.object({ cropId: z.uuid('Invalid crop id') });
export const categoryParams = z.object({ cropId: z.uuid('Invalid crop id'), categoryId: z.uuid('Invalid category id') });

export const productsQuery = z.object({
  categoryId: z.uuid('Choose a category from the list').optional(),
  search: searchText(1, 100, 'Type a product name'),
  page,
  limit,
});
export const cropsQuery = z.object({ search: searchText(1, 60, 'Type a crop name') });
export const guidanceQuery = z.object({ plantationId: z.uuid('Choose one of your plantations').optional() });

export const knowledgeListQuery = z.object({
  search: knowledgeSearch,
  cropId: z.uuid('Choose a crop from the list').optional(),
  topicId: z.uuid('Choose a topic from the list').optional(),
  language: z.enum(['mr', 'hi', 'en'], 'Language must be mr, hi or en').optional(),
  page,
  limit,
});
export const faqsQuery = z.object({ search: knowledgeSearch, page, limit });

export const savedParams = z.object({
  type: z.preprocess((v) => (typeof v === 'string' ? v.toUpperCase() : v), z.enum(['VIDEO', 'ARTICLE'], 'Type must be VIDEO or ARTICLE')),
  id: z.uuid('Invalid id'),
});

export type ProductsQuery = z.infer<typeof productsQuery>;
export type CropsQuery = z.infer<typeof cropsQuery>;
export type GuidanceQuery = z.infer<typeof guidanceQuery>;
export type KnowledgeListQuery = z.infer<typeof knowledgeListQuery>;
export type FaqsQuery = z.infer<typeof faqsQuery>;
export type SavedParams = z.infer<typeof savedParams>;
