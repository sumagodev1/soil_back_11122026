-- SCT Distributor Tiers and Officer Designations. New tables only: no RBAC table is changed.
CREATE TYPE "senior_visit_rule" AS ENUM ('NONE', 'RAISE', 'RECEIVE', 'BOTH');

CREATE TABLE "sct_tiers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "parent_id" UUID,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "description" TEXT,
    "area_level" "location_level" NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "can_add_subordinates" BOOLEAN NOT NULL DEFAULT false,
    "can_add_farmers" BOOLEAN NOT NULL DEFAULT false,
    "can_sell_to_farmers" BOOLEAN NOT NULL DEFAULT false,
    "can_order_from_main_company" BOOLEAN NOT NULL DEFAULT true,
    "can_order_from_any_ancestor" BOOLEAN NOT NULL DEFAULT true,
    "senior_visit" "senior_visit_rule" NOT NULL DEFAULT 'NONE',
    "margin_percent" DECIMAL(5,2),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_tiers_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sct_tiers_parent_id_idx" ON "sct_tiers"("parent_id");
CREATE INDEX "sct_tiers_deleted_at_idx" ON "sct_tiers"("deleted_at");
ALTER TABLE "sct_tiers" ADD CONSTRAINT "sct_tiers_parent_id_fkey"
    FOREIGN KEY ("parent_id") REFERENCES "sct_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Codes and names are unique among live tiers.
CREATE UNIQUE INDEX "sct_tiers_code_key" ON "sct_tiers" ("code") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "sct_tiers_name_key" ON "sct_tiers" (LOWER("name")) WHERE "deleted_at" IS NULL;

CREATE TABLE "sct_designations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "description" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_designations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sct_designations_deleted_at_idx" ON "sct_designations"("deleted_at");
CREATE UNIQUE INDEX "sct_designations_code_key" ON "sct_designations" ("code") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "sct_designations_name_key" ON "sct_designations" (LOWER("name")) WHERE "deleted_at" IS NULL;
