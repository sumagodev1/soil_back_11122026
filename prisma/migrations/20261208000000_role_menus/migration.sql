-- CreateTable
CREATE TABLE "role_menus" (
    "role_id" UUID NOT NULL,
    "menu_id" UUID NOT NULL,
    "assigned_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "role_menus_pkey" PRIMARY KEY ("role_id","menu_id")
);

-- CreateIndex
CREATE INDEX "role_menus_menu_id_idx" ON "role_menus"("menu_id");

-- AddForeignKey
ALTER TABLE "role_menus" ADD CONSTRAINT "role_menus_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_menus" ADD CONSTRAINT "role_menus_menu_id_fkey" FOREIGN KEY ("menu_id") REFERENCES "menus"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: keep every sidebar exactly as it was. Each role (except Super Admin, who sees everything)
-- gets the menu items it could already see: items open to everyone, and items whose permissions it holds.
INSERT INTO "role_menus" ("role_id", "menu_id")
SELECT r."id", m."id"
FROM "roles" r
CROSS JOIN "menus" m
WHERE r."code" <> 'SUPER_ADMIN'
  AND (
    NOT EXISTS (SELECT 1 FROM "menu_permissions" mp WHERE mp."menu_id" = m."id")
    OR EXISTS (
      SELECT 1
      FROM "menu_permissions" mp
      JOIN "role_permissions" rp ON rp."permission_id" = mp."permission_id"
      WHERE mp."menu_id" = m."id" AND rp."role_id" = r."id"
    )
  );
