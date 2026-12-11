-- SCT master lists and settings. New tables only: no RBAC table is changed.
CREATE TABLE "sct_master_values" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" VARCHAR(40) NOT NULL,
    "name" VARCHAR(50) NOT NULL,
    "translations" JSONB NOT NULL DEFAULT '{}',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "sct_master_values_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sct_master_values_type_is_active_idx" ON "sct_master_values"("type", "is_active");
-- Name unique within a list, ignoring case.
CREATE UNIQUE INDEX "sct_master_values_type_name_key" ON "sct_master_values" ("type", LOWER("name"));

CREATE TABLE "sct_settings" (
    "key" VARCHAR(80) NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "sct_settings_pkey" PRIMARY KEY ("key")
);
