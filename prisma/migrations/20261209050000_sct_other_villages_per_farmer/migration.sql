-- Several farmers may type the same missing village: allow one pending request each.
-- Resolving one resolves every pending request with the same name in the same Taluka.
DROP INDEX IF EXISTS "sct_other_village_requests_pending_key";
CREATE INDEX "sct_other_village_requests_taluka_name_idx" ON "sct_other_village_requests" ("taluka_id", LOWER("name")) WHERE "status" = 'PENDING';
