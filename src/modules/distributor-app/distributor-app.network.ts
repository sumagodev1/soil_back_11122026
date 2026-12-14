import { Prisma, type DistributorAccountStatus, type VerificationStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { companyName } from '../commerce/commerce.shared';
import { DistributorAudit } from '../distributors/distributors.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { assertMobileFree, nextCode } from '../profiles/profiles.shared';
import { recipients } from '../support/support.recipients';
import type { AddSubordinateInput, NetworkQuery } from './distributor-app.network.validator';

/**
 * My Network & Subordinates (Distributor App D2.1–D2.4; PRD Module "Network"). Only the caller's connected branch is
 * visible: the parent chain up to SCT Vedic, the caller, and every direct / indirect subordinate. Siblings and other
 * branches are never returned (404). Deactivated Distributors are hidden (their subordinates move up to the nearest
 * visible ancestor in the tree). Seeing a Distributor here never gives access to their farmers, sales or invoices.
 */
const DUPLICATE_MOBILE = 'This mobile number is already registered.';
const ADDED_MESSAGE = 'Sent to SCT Admin for activation.';

const nodeSelect = {
  id: true,
  parentId: true,
  ownerName: true,
  businessName: true,
  mobile: true,
  accountStatus: true,
  verificationStatus: true,
  tierId: true,
  tier: { select: { name: true } },
  village: { select: { name: true } },
} satisfies Prisma.DistributorProfileSelect;
type Node = Prisma.DistributorProfileGetPayload<{ select: typeof nodeSelect }>;

const hidden = (n: { accountStatus: DistributorAccountStatus }) => n.accountStatus === 'DEACTIVATED';
/** `null` (Active) or INACTIVE (Pending Activation / Suspended). */
const statusBadge = (s: DistributorAccountStatus) => (s === 'ACTIVE' ? null : ('INACTIVE' as const));
/**
 * Firm name. An account added from the app has no firm yet: its business name holds the person's name until the
 * business profile is filled in, so it shows as null until then (or once the firm is a different name).
 */
const firmName = (n: { businessName: string; ownerName: string; verificationStatus: VerificationStatus }) =>
  n.businessName === n.ownerName && n.verificationStatus !== 'APPROVED' ? null : n.businessName;

function card(n: Node) {
  return {
    distributorId: n.id,
    name: n.ownerName,
    firmName: firmName(n),
    role: n.tier.name,
    mobile: n.mobile,
    villageCity: n.village?.name ?? null,
  };
}

/** Every live Distributor below `id` (any depth, deactivated ones included so their subordinates stay reachable). */
async function descendantsOf(id: string): Promise<Node[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE down AS (
      SELECT id, 0 AS depth FROM sct_distributor_profiles WHERE id = ${id}::uuid
      UNION ALL
      SELECT d.id, down.depth + 1 FROM sct_distributor_profiles d JOIN down ON d.parent_id = down.id
       WHERE d.deleted_at IS NULL AND down.depth < 50
    )
    SELECT id::text AS id FROM down WHERE depth > 0`;
  if (!rows.length) return [];
  return prisma.distributorProfile.findMany({ where: { id: { in: rows.map((r) => r.id) }, deletedAt: null }, select: nodeSelect });
}

/** The live Distributors above `id`, direct parent first. */
async function ancestorsOf(id: string): Promise<Node[]> {
  const rows = await prisma.$queryRaw<{ id: string; depth: number }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, 0 AS depth FROM sct_distributor_profiles WHERE id = ${id}::uuid
      UNION ALL
      SELECT d.id, d.parent_id, up.depth + 1 FROM sct_distributor_profiles d JOIN up ON d.id = up.parent_id WHERE up.depth < 50
    )
    SELECT id::text AS id, depth FROM up WHERE depth > 0 ORDER BY depth`;
  if (!rows.length) return [];
  const found = await prisma.distributorProfile.findMany({
    where: { id: { in: rows.map((r) => r.id) }, deletedAt: null },
    select: nodeSelect,
  });
  const byId = new Map(found.map((n) => [n.id, n]));
  return rows.map((r) => byId.get(r.id)).filter((n): n is Node => !!n);
}

/** Visible direct children of each node: a deactivated child is replaced by its own visible children. */
function childrenIndex(rows: Node[]) {
  const kids = new Map<string, Node[]>();
  for (const r of rows) if (r.parentId) kids.set(r.parentId, [...(kids.get(r.parentId) ?? []), r]);
  const visible = (id: string, guard = 0): Node[] =>
    guard > 50 ? [] : (kids.get(id) ?? []).flatMap((c) => (hidden(c) ? visible(c.id, guard + 1) : [c]));
  return (id: string) => visible(id).sort((a, b) => a.ownerName.localeCompare(b.ownerName) || a.id.localeCompare(b.id));
}

type TreeNode = ReturnType<typeof card> & { subordinateCount: number; statusBadge: 'INACTIVE' | null; children: TreeNode[] };

async function loadSelf(id: string) {
  return prisma.distributorProfile.findUniqueOrThrow({
    where: { id },
    select: {
      ...nodeSelect,
      code: true,
      tier: { select: { name: true, canAddSubordinates: true } },
    },
  });
}

/** D2.3: active, live roles whose Parent Role is the caller's role, when that role may add subordinates and the account is active. */
async function childRoles(meId: string) {
  const me = await loadSelf(meId);
  if (!me.tier.canAddSubordinates || me.accountStatus !== 'ACTIVE') return [];
  const tiers = await prisma.tier.findMany({
    where: { parentId: me.tierId, deletedAt: null, isActive: true },
    select: { id: true, name: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  return tiers.map((t) => ({ roleId: t.id, name: t.name }));
}

export const distributorNetworkService = {
  /** D2.1: parents (SCT Vedic first → direct parent), self, and the subordinate tree; search / roleId filter the tree only. */
  async network(meId: string, q: NetworkQuery) {
    const [me, ancestors, below, company] = await Promise.all([loadSelf(meId), ancestorsOf(meId), descendantsOf(meId), companyName()]);
    const childrenOf = childrenIndex(below);
    const needle = q.search?.toLowerCase();
    const matches = (n: Node) =>
      (!q.roleId || n.tierId === q.roleId) &&
      (!needle || [n.ownerName, n.businessName, n.mobile].some((v) => v.toLowerCase().includes(needle)));
    const filtered = !!(needle || q.roleId);
    // A node stays when it matches or one of its subordinates does (so the path to a match stays visible).
    const build = (n: Node, depth: number): TreeNode | null => {
      const kids = childrenOf(n.id);
      const children = depth > 50 ? [] : kids.map((k) => build(k, depth + 1)).filter((k): k is TreeNode => !!k);
      if (filtered && !matches(n) && !children.length) return null;
      return { ...card(n), subordinateCount: kids.length, statusBadge: statusBadge(n.accountStatus), children };
    };
    const direct = childrenOf(meId);
    return {
      parents: [
        { type: 'COMPANY' as const, name: company },
        ...ancestors
          .filter((a) => !hidden(a))
          .reverse()
          .map((a) => ({ ...card(a), statusBadge: statusBadge(a.accountStatus) })),
      ],
      self: { distributorId: me.id, name: me.ownerName, firmName: firmName(me), role: me.tier.name, subordinateCount: direct.length },
      subordinates: direct.map((d) => build(d, 1)).filter((d): d is TreeNode => !!d),
    };
  },

  /** D2.2: one card of the connected branch (a parent, self or a subordinate); 404 for anyone else or a deactivated account. */
  async card(meId: string, targetId: string) {
    const [ancestors, below, me] = await Promise.all([ancestorsOf(meId), descendantsOf(meId), loadSelf(meId)]);
    const self = targetId === meId ? me : null;
    const target = self ?? ancestors.find((a) => a.id === targetId) ?? below.find((b) => b.id === targetId);
    if (!target || hidden(target)) throw new NotFoundError('Distributor');
    // Parent shown on the card: the nearest visible ancestor of the target (SCT Vedic at the top).
    const branch = new Map<string, Node>([...ancestors, ...below].map((n) => [n.id, n]));
    branch.set(me.id, me);
    let parent: Node | undefined;
    const isAncestor = ancestors.some((a) => a.id === targetId);
    if (isAncestor) parent = ancestors.slice(ancestors.findIndex((a) => a.id === targetId) + 1).find((a) => !hidden(a));
    else
      for (let id = target.parentId, guard = 0; id && guard < 50; guard++) {
        const p = branch.get(id);
        if (!p) break;
        if (!hidden(p)) {
          parent = p;
          break;
        }
        id = p.parentId;
      }
    // Visible direct subordinates of the target (counted only: never listed for a parent's card).
    const subordinateCount = childrenIndex(isAncestor ? await descendantsOf(targetId) : below)(targetId).length;
    return {
      ...card(target),
      parent: parent ? { distributorId: parent.id, name: parent.ownerName } : { distributorId: null, name: await companyName() },
      subordinateCount,
      statusBadge: statusBadge(target.accountStatus),
    };
  },

  childRoles,

  /**
   * D2.4: a new Distributor of an allowed child role under the caller: PENDING_ACTIVATION, no areas (the Super Admin
   * assigns them and activates the account), parent = caller. Admins who can list, open and activate Distributors
   * (and every Super Admin) are alerted. 409 when the mobile already belongs to a Distributor (or an Officer).
   */
  async addSubordinate(access: AccessContext, meId: string, input: AddSubordinateInput, client: ClientInfo) {
    const allowed = await childRoles(meId);
    if (!allowed.length) throw new ForbiddenError('You cannot add subordinate Distributors.');
    const role = allowed.find((r) => r.roleId === input.roleId);
    if (!role) throw new ForbiddenError('You cannot add a Distributor of this role.');
    try {
      await assertMobileFree('distributor', input.mobile);
    } catch (err) {
      if (err instanceof ConflictError) throw new ConflictError(DUPLICATE_MOBILE);
      throw err;
    }
    const me = await loadSelf(meId);
    try {
      const created = await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          // The caller's account may have changed meanwhile (suspended, role changed).
          await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${meId}::uuid FOR UPDATE`;
          const parent = await tx.distributorProfile.findUniqueOrThrow({
            where: { id: meId },
            select: { accountStatus: true, tierId: true },
          });
          if (parent.accountStatus !== 'ACTIVE' || parent.tierId !== me.tierId)
            throw new ForbiddenError('You cannot add subordinate Distributors.');
          const d = await tx.distributorProfile.create({
            data: {
              code: await nextCode('distributor', tx),
              businessName: input.name,
              ownerName: input.name,
              mobile: input.mobile,
              email: input.email ?? null,
              tierId: input.roleId,
              parentId: meId,
              accountStatus: 'PENDING_ACTIVATION',
              createdById: access.userId,
              updatedById: access.userId,
            },
            select: { id: true, code: true },
          });
          await auditService.log(
            {
              actorId: access.userId,
              action: DistributorAudit.CREATED,
              entityType: 'distributor',
              entityId: d.id,
              newValues: {
                code: d.code,
                tierId: input.roleId,
                parentId: meId,
                accountStatus: 'PENDING_ACTIVATION',
                source: 'DISTRIBUTOR_APP',
              },
              client,
            },
            tx,
          );
          const admins = await recipients(['distributors:list', 'distributors:view', 'distributors:approve'], tx, {
            ownerId: access.userId,
          });
          await notify(
            {
              template: 'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN',
              userIds: admins,
              vars: { parentName: me.ownerName, parentCode: me.code, name: input.name, code: d.code, role: role.name },
              deepLink: { screen: 'DISTRIBUTOR', params: { distributorId: d.id } },
            },
            tx,
          );
          return d;
        }),
      );
      return {
        message: ADDED_MESSAGE,
        data: { distributorId: created.id, accountStatus: 'PENDING_ACTIVATION' as const, statusBadge: 'INACTIVE' as const },
      };
    } catch (err) {
      // Two requests with one mobile at the same time: the partial unique index decides.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictError(DUPLICATE_MOBILE);
      throw err;
    }
  },
};
