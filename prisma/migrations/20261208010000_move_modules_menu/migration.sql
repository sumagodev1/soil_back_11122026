-- Modules moved to a tab of the Permissions page, so the seeded "Modules" sidebar item goes away.
-- Soft delete it (the row is kept) and switch it off for every role.
UPDATE "menus"
SET "deleted_at" = CURRENT_TIMESTAMP, "is_active" = false, "updated_at" = CURRENT_TIMESTAMP
WHERE "id" = '00000000-0000-4000-8000-000000000006' AND "route" = '/modules' AND "deleted_at" IS NULL;

DELETE FROM "role_menus" WHERE "menu_id" = '00000000-0000-4000-8000-000000000006';
