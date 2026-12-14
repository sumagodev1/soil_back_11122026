import type { Prisma } from '@prisma/client';

/**
 * Placeholder legal pages of the apps (Farmer App API C21: terms, privacy, about). Inserted only while
 * sct_legal_pages is empty, so text an administrator edits later is never overwritten. English only:
 * Marathi / Hindi fall back to English until SCT supplies them. Not legally binding.
 */
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

export const DEFAULT_LEGAL_PAGES: { type: string; title: string; contentHtml: string }[] = [
  {
    type: 'terms',
    title: 'Terms & Conditions',
    contentHtml:
      '<h1>Terms & Conditions</h1><p>SCT will provide the approved Terms & Conditions. This placeholder text is not legally binding.</p>',
  },
  {
    type: 'privacy',
    title: 'Privacy Policy',
    contentHtml:
      '<h1>Privacy Policy</h1><p>SCT will provide the approved Privacy Policy. This placeholder text is not legally binding.</p>',
  },
  {
    type: 'about',
    title: 'About SCT Vedic',
    contentHtml: '<p>SCT Vedic – Soil Charger Technology. Contact: see Support phone in the app.</p>',
  },
];

/** Returns the number of pages created (0 when the table already has rows). */
export async function seedLegalPages(tx: Prisma.TransactionClient): Promise<number> {
  if ((await tx.legalPage.count()) > 0) return 0;
  const version = istToday();
  await tx.legalPage.createMany({
    data: DEFAULT_LEGAL_PAGES.map((p) => ({
      type: p.type,
      title: { en: p.title },
      contentHtml: { en: p.contentHtml },
      version,
      updatedById: null,
    })),
  });
  return DEFAULT_LEGAL_PAGES.length;
}
