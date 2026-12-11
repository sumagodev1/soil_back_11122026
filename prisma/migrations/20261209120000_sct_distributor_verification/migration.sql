-- Step 12: Distributor business profile & verification (Admin Panel §8.2–8.3, §11.5).
-- Business-profile columns on sct_distributor_profiles (nullable until the profile is submitted), the
-- Distributor's offices and own field officers, the verification history and the change requests that
-- edit sensitive fields of an approved profile.

-- CreateEnum
CREATE TYPE "verification_action" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "change_request_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "sct_distributor_profiles" ADD COLUMN     "additional_photo_keys" VARCHAR(200)[] DEFAULT ARRAY[]::VARCHAR(200)[],
ADD COLUMN     "address_line" VARCHAR(250),
ADD COLUMN     "crop_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "date_of_birth" DATE,
ADD COLUMN     "family_mobile" VARCHAR(10),
ADD COLUMN     "field_officer_appointed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "is_sct_vedic_user" BOOLEAN,
ADD COLUMN     "land_area" DECIMAL(12,2),
ADD COLUMN     "land_unit_id" UUID,
ADD COLUMN     "license_doc_key" VARCHAR(200),
ADD COLUMN     "license_number" VARCHAR(50),
ADD COLUMN     "map_address" VARCHAR(300),
ADD COLUMN     "pin_code" VARCHAR(6),
ADD COLUMN     "self_photo_key" VARCHAR(200),
ADD COLUMN     "shop_photo_key" VARCHAR(200),
ADD COLUMN     "submitted_at" TIMESTAMPTZ(6),
ADD COLUMN     "village_id" UUID;

-- CreateTable
CREATE TABLE "sct_distributor_offices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "address" VARCHAR(250) NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_distributor_offices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_field_officers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_distributor_field_officers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_verifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "action" "verification_action" NOT NULL,
    "remarks" VARCHAR(500),
    "snapshot" JSONB,
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_distributor_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_profile_change_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "status" "change_request_status" NOT NULL DEFAULT 'PENDING',
    "changes" JSONB NOT NULL,
    "previous" JSONB NOT NULL,
    "note" VARCHAR(500),
    "remarks" VARCHAR(500),
    "requested_by" UUID,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_profile_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_distributor_offices_distributor_id_idx" ON "sct_distributor_offices"("distributor_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_field_officers_mobile_key" ON "sct_distributor_field_officers"("mobile");

-- CreateIndex
CREATE INDEX "sct_distributor_field_officers_distributor_id_idx" ON "sct_distributor_field_officers"("distributor_id");

-- CreateIndex
CREATE INDEX "sct_distributor_verifications_distributor_id_created_at_idx" ON "sct_distributor_verifications"("distributor_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_profile_change_requests_distributor_id_status_idx" ON "sct_profile_change_requests"("distributor_id", "status");

-- CreateIndex
CREATE INDEX "sct_profile_change_requests_status_created_at_idx" ON "sct_profile_change_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_verification_status_idx" ON "sct_distributor_profiles"("verification_status");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_village_id_idx" ON "sct_distributor_profiles"("village_id");

-- AddForeignKey
ALTER TABLE "sct_distributor_profiles" ADD CONSTRAINT "sct_distributor_profiles_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_profiles" ADD CONSTRAINT "sct_distributor_profiles_land_unit_id_fkey" FOREIGN KEY ("land_unit_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_offices" ADD CONSTRAINT "sct_distributor_offices_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_field_officers" ADD CONSTRAINT "sct_distributor_field_officers_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_verifications" ADD CONSTRAINT "sct_distributor_verifications_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_profile_change_requests" ADD CONSTRAINT "sct_profile_change_requests_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ── Rules Prisma cannot express in schema.prisma (it ignores these during drift detection) ──────────

-- At most one PENDING change request per Distributor (a second one is refused with 409).
CREATE UNIQUE INDEX "sct_profile_change_requests_one_pending_key"
    ON "sct_profile_change_requests" ("distributor_id")
    WHERE "status" = 'PENDING';

-- Business profile values the API validates, kept true in the database too.
ALTER TABLE "sct_distributor_profiles"
    ADD CONSTRAINT "sct_distributor_profiles_family_mobile_chk" CHECK ("family_mobile" IS NULL OR "family_mobile" ~ '^[6-9][0-9]{9}$'),
    ADD CONSTRAINT "sct_distributor_profiles_pin_code_chk" CHECK ("pin_code" IS NULL OR "pin_code" ~ '^[1-9][0-9]{5}$'),
    ADD CONSTRAINT "sct_distributor_profiles_land_area_chk" CHECK ("land_area" IS NULL OR ("land_area" > 0 AND "land_area" <= 100000)),
    ADD CONSTRAINT "sct_distributor_profiles_additional_photos_chk" CHECK (cardinality("additional_photo_keys") <= 4),
    ADD CONSTRAINT "sct_distributor_profiles_crop_ids_chk" CHECK (cardinality("crop_ids") <= 20);

-- Field officer mobiles are 10-digit Indian numbers (unique across all Distributors: see the unique index above).
ALTER TABLE "sct_distributor_field_officers"
    ADD CONSTRAINT "sct_distributor_field_officers_mobile_chk" CHECK ("mobile" ~ '^[6-9][0-9]{9}$');

-- A rejection always carries its remarks.
ALTER TABLE "sct_distributor_verifications"
    ADD CONSTRAINT "sct_distributor_verifications_remarks_chk" CHECK ("action" <> 'REJECTED' OR "remarks" IS NOT NULL);

-- A request is decided (approved / rejected / cancelled) exactly when it is no longer PENDING; a rejection has remarks.
ALTER TABLE "sct_profile_change_requests"
    ADD CONSTRAINT "sct_profile_change_requests_decided_chk" CHECK (("status" = 'PENDING') = ("decided_at" IS NULL)),
    ADD CONSTRAINT "sct_profile_change_requests_remarks_chk" CHECK ("status" <> 'REJECTED' OR "remarks" IS NOT NULL);
