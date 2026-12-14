import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

const select = {
  id: true,
  parentId: true,
  level: true,
  name: true,
  code: true,
  latitude: true,
  longitude: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  parent: { select: { id: true, name: true, level: true } },
  _count: { select: { children: { where: { deletedAt: null } } } },
} satisfies Prisma.LocationSelect;

export type LocationRow = Prisma.LocationGetPayload<{ select: typeof select }>;

export function toLocationDto(l: LocationRow) {
  const { _count, latitude, longitude, ...rest } = l;
  return {
    ...rest,
    latitude: latitude === null ? null : Number(latitude),
    longitude: longitude === null ? null : Number(longitude),
    childCount: _count.children,
  };
}
export type LocationDto = ReturnType<typeof toLocationDto>;

/** One ancestor in a list row's `path`. */
export interface LocationPathItem {
  id: string;
  name: string;
  level: LocationRow['level'];
}

export const locationsRepository = {
  select,

  findById(id: string, db: Db = prisma) {
    return db.location.findUnique({ where: { id }, select });
  },

  async list(where: Prisma.LocationWhereInput, orderBy: Prisma.LocationOrderByWithRelationInput, skip: number, take: number) {
    const [items, total] = await prisma.$transaction([
      prisma.location.findMany({ where, orderBy: [orderBy, { id: 'desc' }], skip, take, select }),
      prisma.location.count({ where }),
    ]);
    return { items, total };
  },

  /** Ancestors of a location, top first (State … parent). */
  async ancestors(id: string, db: Db = prisma) {
    const path: { id: string; name: string; level: string; isActive: boolean; deletedAt: Date | null }[] = [];
    let current = await db.location.findUnique({ where: { id }, select: { parentId: true } });
    while (current?.parentId) {
      const p = await db.location.findUnique({
        where: { id: current.parentId },
        select: { id: true, name: true, level: true, isActive: true, deletedAt: true, parentId: true },
      });
      if (!p) break;
      path.unshift({ id: p.id, name: p.name, level: p.level, isActive: p.isActive, deletedAt: p.deletedAt });
      current = p;
    }
    return path;
  },

  /**
   * Ancestors of many locations at once (one recursive query, no N+1): location id → path, State first,
   * excluding the location itself. Locations without a parent map to an empty path.
   */
  async paths(ids: string[], db: Db = prisma): Promise<Map<string, LocationPathItem[]>> {
    const out = new Map<string, LocationPathItem[]>(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    const rows = await db.$queryRaw<{ row_id: string; id: string; name: string; level: LocationPathItem['level'] }[]>`
      WITH RECURSIVE up AS (
        SELECT l.id AS row_id, p.id, p.name, p.level, p.parent_id, 1 AS depth
        FROM sct_locations l JOIN sct_locations p ON p.id = l.parent_id
        WHERE l.id = ANY(${ids}::uuid[])
        UNION ALL
        SELECT up.row_id, p.id, p.name, p.level, p.parent_id, up.depth + 1
        FROM up JOIN sct_locations p ON p.id = up.parent_id
        WHERE up.depth < 10
      )
      SELECT row_id::text AS row_id, id::text AS id, name, level::text AS level FROM up ORDER BY row_id, depth DESC`;
    for (const r of rows) out.get(r.row_id)?.push({ id: r.id, name: r.name, level: r.level });
    return out;
  },

  /** A live sibling with the same name (case-insensitive), other than `exceptId`. */
  siblingWithName(parentId: string | null, name: string, exceptId?: string, db: Db = prisma) {
    return db.location.findFirst({
      where: { parentId, name: { equals: name, mode: 'insensitive' }, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true },
    });
  },

  levelWithCode(level: Prisma.LocationWhereInput['level'], code: string, exceptId?: string, db: Db = prisma) {
    return db.location.findFirst({
      where: { level, code, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true, name: true },
    });
  },

  /** Ids of every live descendant (whole subtree, excluding the root). */
  async descendantIds(id: string, db: Db = prisma): Promise<string[]> {
    const rows = await db.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE tree AS (
        SELECT id FROM sct_locations WHERE parent_id = ${id}::uuid AND deleted_at IS NULL
        UNION ALL
        SELECT l.id FROM sct_locations l JOIN tree t ON l.parent_id = t.id WHERE l.deleted_at IS NULL
      )
      SELECT id FROM tree`;
    return rows.map((r) => r.id);
  },
};
