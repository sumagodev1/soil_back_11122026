import type { AreaResult, Prisma } from '@prisma/client';
import { AREA_LABEL } from '../commerce/commerce.shared';
import { notify } from '../notifications/notifications.engine';
import { selfAndAncestors } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { recipients } from '../support/support.recipients';

/**
 * Raising Area Alerts (step 19, Admin Panel §8.5 / DA13). Called by `commerceEngine.confirmSale` inside the sale
 * transaction (after the seller row was locked), only when the area result is not WITHIN_AREA. It never blocks or
 * changes the sale: the area result is stored with the sale and never recomputed; later area changes never touch alerts.
 */
type Db = Prisma.TransactionClient;

export const AREA_ALERT_LINK = 'AREA_ALERT';
/** Admins who can list AND open Area Alerts of a Distributor created by `ownerId` (+ every Super Admin). */
export const areaAlertAdmins = (db: Db, ownerId: string | null) => recipients(['area_alerts:list', 'area_alerts:view'], db, { ownerId });

/**
 * "Area assigned to": live Distributors other than the seller, not DEACTIVATED, with an assigned area that is the
 * village or one of its ancestors (sorted ids).
 */
export async function areaOwnersOf(db: Db, villageId: string, sellerId: string): Promise<string[]> {
  const up = await selfAndAncestors(villageId, db);
  if (!up.length) return [];
  const rows = await db.distributorArea.findMany({
    where: {
      locationId: { in: up },
      distributorId: { not: sellerId },
      distributor: { deletedAt: null, accountStatus: { not: 'DEACTIVATED' } },
    },
    select: { distributorId: true },
  });
  return [...new Set(rows.map((r) => r.distributorId))].sort();
}

/** The bill number of a sale's FSI: the ACTIVE one, else the latest. */
async function billNoOf(db: Db, saleId: string) {
  const inv = await db.invoice.findFirst({
    where: { saleId },
    orderBy: [{ state: 'asc' }, { issuedAt: 'desc' }, { id: 'asc' }],
    select: { billNo: true },
  });
  return inv?.billNo ?? '';
}

export async function raiseSaleAreaAlerts(
  tx: Db,
  input: {
    sale: { id: string; areaResult: AreaResult; confirmedAt: Date; farmerVillageId: string };
    seller: { id: string; businessName: string; createdById: string | null };
    farmer: { name: string; village: string };
    invoice: { id: string; billNo: string };
  },
) {
  const { sale, seller, farmer, invoice } = input;
  if (sale.areaResult === 'WITHIN_AREA') return;
  const owners = sale.areaResult === 'OUTSIDE_AREA' ? await areaOwnersOf(tx, sale.farmerVillageId, seller.id) : [];
  const alert = await tx.areaAlert.create({
    data: {
      type: sale.areaResult,
      saleId: sale.id,
      distributorId: seller.id,
      areaOwnerIds: owners,
      saleAt: sale.confirmedAt,
    },
  });
  await notify(
    {
      template: 'FARMER_SALE_AREA_ALERT_ADMIN',
      userIds: await areaAlertAdmins(tx, seller.createdById),
      vars: {
        distributorName: seller.businessName,
        farmerName: farmer.name,
        village: farmer.village,
        billNo: invoice.billNo,
        areaResult: AREA_LABEL[sale.areaResult]!,
      },
      deepLink: { screen: AREA_ALERT_LINK, params: { alertId: alert.id } },
    },
    tx,
  );
  if (sale.areaResult !== 'OUTSIDE_AREA' || !owners.length) return;

  // Cross-Area Sales: B (whose areas covered this farmer) sold Outside Area within the window to a farmer whose
  // village was covered by the seller's (A's) areas at that sale. At most one Cross-Area alert per B per new sale.
  const days = await getSetting<number>('areaAlerts.crossAreaWindowDays', tx);
  const since = new Date(sale.confirmedAt.getTime() - days * 86_400_000);
  const others = await tx.distributorProfile.findMany({
    where: { id: { in: owners } },
    select: { id: true, businessName: true, createdById: true },
    orderBy: { id: 'asc' },
  });
  for (const b of others) {
    const earlier = await tx.areaAlert.findFirst({
      where: {
        type: 'OUTSIDE_AREA',
        distributorId: b.id,
        saleId: { not: sale.id },
        saleAt: { gte: since, lte: sale.confirmedAt },
        areaOwnerIds: { has: seller.id },
      },
      orderBy: [{ saleAt: 'desc' }, { id: 'asc' }],
      select: { saleId: true },
    });
    if (!earlier) continue;
    const exists = await tx.areaAlert.findFirst({ where: { type: 'CROSS_AREA', saleId: sale.id, relatedSaleId: earlier.saleId } });
    if (exists) continue;
    const cross = await tx.areaAlert.create({
      data: {
        type: 'CROSS_AREA',
        saleId: sale.id,
        distributorId: seller.id,
        relatedSaleId: earlier.saleId,
        relatedDistributorId: b.id,
        areaOwnerIds: owners,
        saleAt: sale.confirmedAt,
      },
    });
    const forA = await areaAlertAdmins(tx, seller.createdById);
    const forB = await areaAlertAdmins(tx, b.createdById);
    await notify(
      {
        template: 'CROSS_AREA_SALE_ALERT_ADMIN',
        userIds: [...new Set([...forA, ...forB])],
        vars: {
          distributorName: seller.businessName,
          otherDistributorName: b.businessName,
          billNo: invoice.billNo,
          otherBillNo: await billNoOf(tx, earlier.saleId),
        },
        deepLink: { screen: AREA_ALERT_LINK, params: { alertId: cross.id } },
      },
      tx,
    );
  }
}
