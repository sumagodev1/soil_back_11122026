-- SCT role profiles (Officer, Distributor, Farmer) and their areas. New tables only: no RBAC table is changed.
-- CreateEnum
CREATE TYPE "profile_status" AS ENUM ('PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "farmer_source" AS ENUM ('MANUAL', 'APP');

-- CreateTable
CREATE TABLE "sct_officer_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(20) NOT NULL,
    "user_id" UUID,
    "first_name" VARCHAR(100) NOT NULL,
    "last_name" VARCHAR(100),
    "mobile" VARCHAR(10) NOT NULL,
    "email" VARCHAR(255),
    "designation_id" UUID,
    "status" "profile_status" NOT NULL DEFAULT 'ACTIVE',
    "status_reason" VARCHAR(500),
    "login_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_officer_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_officer_areas" (
    "officer_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,

    CONSTRAINT "sct_officer_areas_pkey" PRIMARY KEY ("officer_id","location_id")
);

-- CreateTable
CREATE TABLE "sct_distributor_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(20) NOT NULL,
    "user_id" UUID,
    "business_name" VARCHAR(150) NOT NULL,
    "owner_name" VARCHAR(150) NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "email" VARCHAR(255),
    "gstin" VARCHAR(15),
    "tier_id" UUID NOT NULL,
    "parent_id" UUID,
    "officer_id" UUID,
    "status" "profile_status" NOT NULL DEFAULT 'PENDING',
    "status_reason" VARCHAR(500),
    "login_enabled" BOOLEAN NOT NULL DEFAULT true,
    "approved_at" TIMESTAMPTZ(6),
    "approved_by" UUID,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_distributor_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_areas" (
    "distributor_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,

    CONSTRAINT "sct_distributor_areas_pkey" PRIMARY KEY ("distributor_id","location_id")
);

-- CreateTable
CREATE TABLE "sct_farmer_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(20) NOT NULL,
    "user_id" UUID,
    "first_name" VARCHAR(100) NOT NULL,
    "last_name" VARCHAR(100),
    "mobile" VARCHAR(10) NOT NULL,
    "date_of_birth" DATE,
    "village_id" UUID NOT NULL,
    "officer_id" UUID,
    "distributor_id" UUID,
    "farm_latitude" DECIMAL(9,6),
    "farm_longitude" DECIMAL(9,6),
    "source" "farmer_source" NOT NULL DEFAULT 'MANUAL',
    "status" "profile_status" NOT NULL DEFAULT 'ACTIVE',
    "status_reason" VARCHAR(500),
    "login_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_farmer_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_officer_profiles_code_key" ON "sct_officer_profiles"("code");

-- CreateIndex
CREATE INDEX "sct_officer_profiles_mobile_idx" ON "sct_officer_profiles"("mobile");

-- CreateIndex
CREATE INDEX "sct_officer_profiles_user_id_idx" ON "sct_officer_profiles"("user_id");

-- CreateIndex
CREATE INDEX "sct_officer_profiles_status_idx" ON "sct_officer_profiles"("status");

-- CreateIndex
CREATE INDEX "sct_officer_profiles_deleted_at_idx" ON "sct_officer_profiles"("deleted_at");

-- CreateIndex
CREATE INDEX "sct_officer_areas_location_id_idx" ON "sct_officer_areas"("location_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_profiles_code_key" ON "sct_distributor_profiles"("code");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_mobile_idx" ON "sct_distributor_profiles"("mobile");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_user_id_idx" ON "sct_distributor_profiles"("user_id");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_tier_id_idx" ON "sct_distributor_profiles"("tier_id");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_parent_id_idx" ON "sct_distributor_profiles"("parent_id");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_status_idx" ON "sct_distributor_profiles"("status");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_deleted_at_idx" ON "sct_distributor_profiles"("deleted_at");

-- CreateIndex
CREATE INDEX "sct_distributor_areas_location_id_idx" ON "sct_distributor_areas"("location_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_profiles_code_key" ON "sct_farmer_profiles"("code");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_mobile_idx" ON "sct_farmer_profiles"("mobile");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_user_id_idx" ON "sct_farmer_profiles"("user_id");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_village_id_idx" ON "sct_farmer_profiles"("village_id");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_officer_id_idx" ON "sct_farmer_profiles"("officer_id");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_distributor_id_idx" ON "sct_farmer_profiles"("distributor_id");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_status_idx" ON "sct_farmer_profiles"("status");

-- CreateIndex
CREATE INDEX "sct_farmer_profiles_deleted_at_idx" ON "sct_farmer_profiles"("deleted_at");

-- AddForeignKey
ALTER TABLE "sct_officer_profiles" ADD CONSTRAINT "sct_officer_profiles_designation_id_fkey" FOREIGN KEY ("designation_id") REFERENCES "sct_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_areas" ADD CONSTRAINT "sct_officer_areas_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_areas" ADD CONSTRAINT "sct_officer_areas_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_profiles" ADD CONSTRAINT "sct_distributor_profiles_tier_id_fkey" FOREIGN KEY ("tier_id") REFERENCES "sct_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_profiles" ADD CONSTRAINT "sct_distributor_profiles_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_profiles" ADD CONSTRAINT "sct_distributor_profiles_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_areas" ADD CONSTRAINT "sct_distributor_areas_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_areas" ADD CONSTRAINT "sct_distributor_areas_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_profiles" ADD CONSTRAINT "sct_farmer_profiles_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_profiles" ADD CONSTRAINT "sct_farmer_profiles_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_profiles" ADD CONSTRAINT "sct_farmer_profiles_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Profile codes: OFF-000001, DST-000001, FRM-000001.
CREATE SEQUENCE "sct_officer_code_seq";
CREATE SEQUENCE "sct_distributor_code_seq";
CREATE SEQUENCE "sct_farmer_code_seq";

-- One live profile of each kind per mobile number and per RBAC user.
CREATE UNIQUE INDEX "sct_officer_profiles_mobile_key" ON "sct_officer_profiles" ("mobile") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "sct_distributor_profiles_mobile_key" ON "sct_distributor_profiles" ("mobile") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "sct_farmer_profiles_mobile_key" ON "sct_farmer_profiles" ("mobile") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "sct_officer_profiles_user_key" ON "sct_officer_profiles" ("user_id") WHERE "deleted_at" IS NULL AND "user_id" IS NOT NULL;
CREATE UNIQUE INDEX "sct_distributor_profiles_user_key" ON "sct_distributor_profiles" ("user_id") WHERE "deleted_at" IS NULL AND "user_id" IS NOT NULL;
CREATE UNIQUE INDEX "sct_farmer_profiles_user_key" ON "sct_farmer_profiles" ("user_id") WHERE "deleted_at" IS NULL AND "user_id" IS NOT NULL;
