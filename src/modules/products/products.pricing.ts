import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { todayIst } from '../profiles/profiles.shared';

/**
 * Price rules (Admin Panel §7.6). Every pack size has dated price versions: a Company / Base price, one
 * manually entered price per active Distributor tier (the margin % is only a label), and the Farmer Selling
 * Price. The current price of a pack is its latest version on or before today.
 *
 * Decision C3 placeholder: prices are kept per pack size. If SCT decides "one price per product", set
 * products.packsPerProduct = ONE: each product then has a single pack and so a single price set.
 */

export interface PricingTier {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  marginPercent: number | null;
  depth: number;
  /** "DSC Price (21%)". */
  label: string;
  /** Tier ids above this one. */
  ancestors: string[];
}

const num = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));

/** Active tiers, top first, with their price-column labels. */
export async function pricingTiers(): Promise<PricingTier[]> {
  const rows = await prisma.tier.findMany({
    where: { deletedAt: null },
    select: { id: true, code: true, name: true, parentId: true, marginPercent: true, isActive: true, sortOrder: true },
  });
  const byId = new Map(rows.map((t) => [t.id, t]));
  const ancestorsOf = (id: string) => {
    const out: string[] = [];
    for (let t = byId.get(id); t?.parentId && out.length < 50; t = byId.get(t.parentId)) out.push(t.parentId);
    return out;
  };
  return rows
    .filter((t) => t.isActive)
    .map((t) => {
      const margin = num(t.marginPercent);
      const ancestors = ancestorsOf(t.id);
      return {
        id: t.id,
        code: t.code,
        name: t.name,
        parentId: t.parentId,
        marginPercent: margin,
        depth: ancestors.length,
        label: `${t.name} Price${margin !== null ? ` (${margin}%)` : ''}`,
        ancestors,
        sortOrder: t.sortOrder,
      };
    })
    .sort((a, b) => a.depth - b.depth || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
    .map(({ sortOrder: _s, ...t }) => t);
}

export interface PriceSet {
  basePrice: number;
  farmerPrice: number;
  rolePrices: { tierId: string; price: number }[];
}

/** Warnings (never blocking): a lower tier priced below a higher one, or the farmer price below a tier price. */
export function priceWarnings(set: PriceSet, tiers: PricingTier[]): string[] {
  const price = new Map(set.rolePrices.map((r) => [r.tierId, r.price]));
  const byId = new Map(tiers.map((t) => [t.id, t]));
  const out: string[] = [];
  for (const t of tiers) {
    const p = price.get(t.id);
    if (p === undefined) continue;
    for (const a of t.ancestors) {
      const ap = price.get(a);
      if (ap !== undefined && p < ap)
        out.push(`${t.name} price (₹${p}) is lower than ${byId.get(a)?.name ?? 'a higher tier'} price (₹${ap})`);
    }
  }
  for (const t of tiers) {
    const p = price.get(t.id);
    if (p !== undefined && set.farmerPrice < p)
      out.push(`Farmer Selling Price (₹${set.farmerPrice}) is lower than ${t.name} price (₹${p})`);
  }
  return out;
}

type VersionRow = Prisma.PriceVersionGetPayload<{ include: { rolePrices: true } }>;

export function versionDto(v: VersionRow) {
  return {
    id: v.id,
    effectiveFrom: v.effectiveFrom.toISOString().slice(0, 10),
    basePrice: Number(v.basePrice),
    farmerPrice: Number(v.farmerPrice),
    rolePrices: v.rolePrices.map((r) => ({ tierId: r.tierId, price: Number(r.price), marginPercent: num(r.marginPercent) })),
    reason: v.reason,
    source: v.source,
    createdById: v.createdById,
    createdAt: v.createdAt,
  };
}
export type PriceVersionDto = ReturnType<typeof versionDto>;

/**
 * Current and upcoming prices of each pack, and which active tiers miss a current price.
 * `today` is the India date (YYYY-MM-DD).
 */
export async function packPricing(packIds: string[], tiers: PricingTier[], today = todayIst()) {
  const versions = packIds.length
    ? await prisma.priceVersion.findMany({
        where: { packId: { in: packIds } },
        include: { rolePrices: true },
        orderBy: { effectiveFrom: 'desc' },
      })
    : [];
  const out = new Map<
    string,
    { current: PriceVersionDto | null; upcoming: PriceVersionDto[]; missingTiers: string[]; complete: boolean }
  >();
  for (const id of packIds) {
    const mine = versions.filter((v) => v.packId === id).map(versionDto);
    const current = mine.find((v) => v.effectiveFrom <= today) ?? null;
    const upcoming = mine.filter((v) => v.effectiveFrom > today).reverse();
    const has = new Set(current?.rolePrices.map((r) => r.tierId) ?? []);
    const missingTiers = tiers.filter((t) => !has.has(t.id)).map((t) => t.id);
    out.set(id, { current, upcoming, missingTiers, complete: !!current && missingTiers.length === 0 });
  }
  return out;
}

/**
 * Pricing Incomplete: an active pack has no current price for some active tier (e.g. a tier added later),
 * or the product has no active pack.
 */
export function productPricingComplete(packs: { id: string; isActive: boolean }[], pricing: Awaited<ReturnType<typeof packPricing>>) {
  const active = packs.filter((p) => p.isActive);
  return active.length > 0 && active.every((p) => pricing.get(p.id)?.complete);
}
