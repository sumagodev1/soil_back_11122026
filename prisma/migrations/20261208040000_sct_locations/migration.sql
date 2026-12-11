-- SCT location master. A new table only: no RBAC table is changed.
CREATE TYPE "location_level" AS ENUM ('STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE');

CREATE TABLE "sct_locations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "parent_id" UUID,
    "level" "location_level" NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "code" VARCHAR(20),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_locations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "sct_locations_parent_id_name_idx" ON "sct_locations"("parent_id", "name");
CREATE INDEX "sct_locations_level_idx" ON "sct_locations"("level");
CREATE INDEX "sct_locations_deleted_at_idx" ON "sct_locations"("deleted_at");

ALTER TABLE "sct_locations" ADD CONSTRAINT "sct_locations_parent_id_fkey"
    FOREIGN KEY ("parent_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Live names are unique among siblings (case-insensitive); top-level rows share the "no parent" bucket.
CREATE UNIQUE INDEX "sct_locations_sibling_name_key"
    ON "sct_locations" (COALESCE("parent_id", '00000000-0000-0000-0000-000000000000'::uuid), LOWER("name"))
    WHERE "deleted_at" IS NULL;

-- Live LGD codes are unique per level.
CREATE UNIQUE INDEX "sct_locations_level_code_key"
    ON "sct_locations" ("level", "code")
    WHERE "deleted_at" IS NULL AND "code" IS NOT NULL;
