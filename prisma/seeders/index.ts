/**
 * Database seeder - idempotent: safe to run any number of times.
 *
 *   npm run db:seed
 *
 * Order: actions -> modules -> permissions -> roles (+ role permissions) -> menus (+ menu permissions)
 *        -> initial Super Admin user -> audit log entry.
 *
 * Rules
 * - Existing rows are matched by their stable identifier (code / key / fixed menu id) and are NOT
 *   overwritten, so changes an administrator makes in the UI survive a re-seed.
 * - SUPER_ADMIN is always re-synced to hold every permission.
 * - The Super Admin's password is only set when the user is first created.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { passwordSchema, hashPassword } from '../../src/utils/password';
import { ACTIONS } from './data/actions';
import { MODULES } from './data/modules';
import { ROLES, SUPER_ADMIN_CODE } from './data/roles';
import { MENUS, type MenuSeed } from './data/menus';

const prisma = new PrismaClient();

const adminEnvSchema = z.object({
  SEED_ADMIN_EMAIL: z.email().transform((v) => v.toLowerCase()),
  SEED_ADMIN_USERNAME: z
    .string()
    .min(3)
    .max(50)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username may contain letters, numbers, dot, underscore and hyphen'),
  SEED_ADMIN_PASSWORD: passwordSchema,
});

type Tx = Prisma.TransactionClient;

interface Summary {
  actions: number;
  modules: number;
  permissions: number;
  rolesCreated: string[];
  menusCreated: number;
  adminCreated: boolean;
}

async function seedActions(tx: Tx, summary: Summary): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const a of ACTIONS) {
    const row = await tx.action.upsert({
      where: { code: a.code },
      create: { code: a.code, name: a.name, sortOrder: a.sortOrder, isSystem: true },
      update: { isSystem: true },
    });
    ids.set(a.code, row.id);
  }
  summary.actions = ids.size;
  return ids;
}

async function seedModules(tx: Tx, summary: Summary): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  // Parents before children.
  const ordered = [...MODULES].sort((a, b) => Number(!!a.parentCode) - Number(!!b.parentCode));
  for (const m of ordered) {
    const parentId = m.parentCode ? ids.get(m.parentCode) : undefined;
    if (m.parentCode && !parentId) throw new Error(`Module ${m.code}: unknown parent ${m.parentCode}`);
    const row = await tx.module.upsert({
      where: { code: m.code },
      create: {
        code: m.code,
        name: m.name,
        description: m.description,
        sortOrder: m.sortOrder,
        parentId: parentId ?? null,
        isSystem: true,
      },
      update: { isSystem: true },
    });
    ids.set(m.code, row.id);
  }
  summary.modules = ids.size;
  return ids;
}

async function seedPermissions(
  tx: Tx,
  moduleIds: Map<string, string>,
  actionIds: Map<string, string>,
  summary: Summary,
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const m of MODULES) {
    for (const actionCode of m.actions) {
      const actionId = actionIds.get(actionCode);
      if (!actionId) throw new Error(`Module ${m.code}: unknown action ${actionCode}`);
      const action = ACTIONS.find((a) => a.code === actionCode)!;
      const key = `${m.code}:${actionCode}`;
      const row = await tx.permission.upsert({
        where: { key },
        create: {
          key,
          moduleId: moduleIds.get(m.code)!,
          actionId,
          description: `${action.name} ${m.name}`,
          isSystem: true,
        },
        update: { isSystem: true },
      });
      ids.set(key, row.id);
    }
  }
  summary.permissions = ids.size;
  return ids;
}

async function seedRoles(tx: Tx, permissionIds: Map<string, string>, summary: Summary): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const allKeys = [...permissionIds.keys()];

  for (const r of ROLES) {
    const existing = await tx.role.findUnique({ where: { code: r.code } });
    const role =
      existing ??
      (await tx.role.create({
        data: { code: r.code, name: r.name, description: r.description, isSystem: r.isSystem },
      }));
    ids.set(r.code, role.id);

    const isNew = !existing;
    const alwaysSync = r.code === SUPER_ADMIN_CODE;
    if (!isNew && !alwaysSync) continue;
    if (isNew) summary.rolesCreated.push(r.code);

    const keys = r.permissions === '*' ? allKeys : typeof r.permissions === 'function' ? r.permissions(allKeys) : r.permissions;
    const unknown = keys.filter((k) => !permissionIds.has(k));
    if (unknown.length) throw new Error(`Role ${r.code}: unknown permissions ${unknown.join(', ')}`);

    await tx.rolePermission.createMany({
      data: keys.map((k) => ({ roleId: role.id, permissionId: permissionIds.get(k)!, scope: 'ALL' as const })),
      skipDuplicates: true,
    });
  }
  return ids;
}

async function seedMenus(
  tx: Tx,
  menus: MenuSeed[],
  parentId: string | null,
  moduleIds: Map<string, string>,
  permissionIds: Map<string, string>,
  summary: Summary,
  createdMenuIds: string[] = [],
): Promise<string[]> {
  for (const m of menus) {
    const existing = await tx.menu.findUnique({ where: { id: m.id } });
    if (!existing) {
      await tx.menu.create({
        data: {
          id: m.id,
          parentId,
          title: m.title,
          icon: m.icon,
          route: m.route,
          sortOrder: m.sortOrder,
          moduleId: m.moduleCode ? (moduleIds.get(m.moduleCode) ?? null) : null,
        },
      });
      const unknown = m.permissions.filter((k) => !permissionIds.has(k));
      if (unknown.length) throw new Error(`Menu ${m.title}: unknown permissions ${unknown.join(', ')}`);
      if (m.permissions.length) {
        await tx.menuPermission.createMany({
          data: m.permissions.map((k) => ({ menuId: m.id, permissionId: permissionIds.get(k)! })),
          skipDuplicates: true,
        });
      }
      summary.menusCreated++;
      createdMenuIds.push(m.id);
    }
    if (m.children?.length) {
      await seedMenus(tx, m.children, m.id, moduleIds, permissionIds, summary, createdMenuIds);
    }
  }
  return createdMenuIds;
}

/**
 * Default sidebars (role_menus): a role shows the items open to everyone and the items whose
 * permissions it holds. Applied only to roles and menu items created by this run, so a re-seed
 * never undoes what an administrator changed in Roles → Sidebar. Super Admin needs no rows.
 */
async function seedRoleMenus(tx: Tx, newRoleIds: string[], newMenuIds: string[]): Promise<void> {
  const roles = await tx.role.findMany({
    where: { code: { not: SUPER_ADMIN_CODE }, deletedAt: null },
    select: { id: true, permissions: { select: { permissionId: true } } },
  });
  const menus = await tx.menu.findMany({
    where: { deletedAt: null },
    select: { id: true, permissions: { select: { permissionId: true } } },
  });
  const newRoles = new Set(newRoleIds);
  const newMenus = new Set(newMenuIds);
  const pairs: { roleId: string; menuId: string }[] = [];
  for (const r of roles) {
    const held = new Set(r.permissions.map((p) => p.permissionId));
    for (const m of menus) {
      if (!newRoles.has(r.id) && !newMenus.has(m.id)) continue;
      if (m.permissions.length === 0 || m.permissions.some((p) => held.has(p.permissionId))) pairs.push({ roleId: r.id, menuId: m.id });
    }
  }
  if (pairs.length) await tx.roleMenu.createMany({ data: pairs, skipDuplicates: true });
}

async function main(): Promise<void> {
  const adminEnv = adminEnvSchema.safeParse(process.env);
  if (!adminEnv.success) {
    console.error('Invalid seeder configuration in .env:');
    for (const i of adminEnv.error.issues) console.error(`  - ${i.path.join('.')}: ${i.message}`);
    process.exit(1);
  }
  const admin = adminEnv.data;

  // bcrypt is slow on purpose - hash before opening the transaction.
  const adminPasswordHash = await hashPassword(admin.SEED_ADMIN_PASSWORD);

  const summary: Summary = {
    actions: 0,
    modules: 0,
    permissions: 0,
    rolesCreated: [],
    menusCreated: 0,
    adminCreated: false,
  };

  await prisma.$transaction(
    async (tx) => {
      const actionIds = await seedActions(tx, summary);
      const moduleIds = await seedModules(tx, summary);
      const permissionIds = await seedPermissions(tx, moduleIds, actionIds, summary);
      const roleIds = await seedRoles(tx, permissionIds, summary);
      const newMenuIds = await seedMenus(tx, MENUS, null, moduleIds, permissionIds, summary);
      await seedRoleMenus(tx, summary.rolesCreated.map((code) => roleIds.get(code)!), newMenuIds);

      // Initial Super Admin (matched by email OR username so a re-seed never collides).
      let user = await tx.user.findFirst({
        where: { OR: [{ email: admin.SEED_ADMIN_EMAIL }, { username: admin.SEED_ADMIN_USERNAME }] },
      });
      if (!user) {
        user = await tx.user.create({
          data: {
            email: admin.SEED_ADMIN_EMAIL,
            username: admin.SEED_ADMIN_USERNAME,
            passwordHash: adminPasswordHash,
            firstName: 'Super',
            lastName: 'Admin',
            passwordChangedAt: new Date(),
          },
        });
        summary.adminCreated = true;
      }
      await tx.userRole.createMany({
        data: [{ userId: user.id, roleId: roleIds.get(SUPER_ADMIN_CODE)! }],
        skipDuplicates: true,
      });

      await tx.auditLog.create({
        data: {
          actorId: null,
          action: 'SYSTEM_SEED',
          entityType: 'system',
          newValues: { ...summary, adminEmail: admin.SEED_ADMIN_EMAIL } as Prisma.InputJsonValue,
        },
      });
    },
    { timeout: 60_000 },
  );

  console.log('Seeding completed:');
  console.log(`  actions:        ${summary.actions}`);
  console.log(`  modules:        ${summary.modules}`);
  console.log(`  permissions:    ${summary.permissions}`);
  console.log(`  roles created:  ${summary.rolesCreated.join(', ') || 'none (already present)'}`);
  console.log(`  menus created:  ${summary.menusCreated}`);
  console.log(
    `  super admin:    ${admin.SEED_ADMIN_EMAIL} ${summary.adminCreated ? '(created - password from SEED_ADMIN_PASSWORD in .env)' : '(already existed - password unchanged)'}`,
  );
}

main()
  .catch((err) => {
    console.error('Seeding failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
