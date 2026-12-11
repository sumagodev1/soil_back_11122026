-- CreateEnum
CREATE TYPE "plantation_status" AS ENUM ('ACTIVE', 'HARVESTED');

-- CreateEnum
CREATE TYPE "plantation_activity_status" AS ENUM ('PENDING', 'COMPLETED', 'MISSED');

-- CreateEnum
CREATE TYPE "remark_author_kind" AS ENUM ('ADMIN', 'OFFICER');

-- CreateEnum
CREATE TYPE "schedule_alert_type" AS ENUM ('MISSED_ACTIVITY', 'LATE_REGISTRATION', 'NO_SCHEDULE');

-- CreateEnum
CREATE TYPE "schedule_alert_status" AS ENUM ('OPEN', 'FOLLOWED_UP', 'CLOSED');

-- AlterTable
ALTER TABLE "sct_schedule_activities" ADD COLUMN     "origin_id" UUID;

-- CreateTable
CREATE TABLE "sct_farms" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "village_id" UUID,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "total_area" DECIMAL(10,2) NOT NULL,
    "area_unit_id" UUID,
    "irrigation_source_id" UUID,
    "soil_type_id" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_farms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_plantations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "farm_id" UUID NOT NULL,
    "crop_id" UUID NOT NULL,
    "variety_id" UUID,
    "variety_text" VARCHAR(60),
    "season_id" UUID NOT NULL,
    "plantation_date" DATE NOT NULL,
    "area" DECIMAL(10,2) NOT NULL,
    "remarks" VARCHAR(500),
    "status" "plantation_status" NOT NULL DEFAULT 'ACTIVE',
    "harvested_at" TIMESTAMPTZ(6),
    "schedule_id" UUID,
    "is_late_registration" BOOLEAN NOT NULL DEFAULT false,
    "missed_before_registration" INTEGER NOT NULL DEFAULT 0,
    "registered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_plantations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_plantation_activities" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "plantation_id" UUID NOT NULL,
    "farmer_id" UUID NOT NULL,
    "schedule_activity_id" UUID NOT NULL,
    "day_offset" INTEGER NOT NULL,
    "due_date" DATE NOT NULL,
    "window_end_date" DATE NOT NULL,
    "status" "plantation_activity_status" NOT NULL DEFAULT 'PENDING',
    "missed_before_registration" BOOLEAN NOT NULL DEFAULT false,
    "missed_on" DATE,
    "completed_at" TIMESTAMPTZ(6),
    "completed_late" BOOLEAN NOT NULL DEFAULT false,
    "form_data" JSONB,
    "note" VARCHAR(500),
    "submitted_by" UUID,
    "superseded_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_plantation_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_activity_remarks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "plantation_id" UUID NOT NULL,
    "activity_id" UUID,
    "alert_id" UUID,
    "farmer_id" UUID NOT NULL,
    "author_id" UUID,
    "author_kind" "remark_author_kind" NOT NULL,
    "body" VARCHAR(500) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_activity_remarks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_schedule_alerts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" "schedule_alert_type" NOT NULL,
    "status" "schedule_alert_status" NOT NULL DEFAULT 'OPEN',
    "farmer_id" UUID NOT NULL,
    "plantation_id" UUID NOT NULL,
    "activity_id" UUID,
    "missed_count" INTEGER NOT NULL,
    "followed_up_at" TIMESTAMPTZ(6),
    "closed_at" TIMESTAMPTZ(6),
    "closed_by" UUID,
    "close_reason" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_schedule_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_farms_farmer_id_idx" ON "sct_farms"("farmer_id");

-- CreateIndex
CREATE INDEX "sct_plantations_farmer_id_idx" ON "sct_plantations"("farmer_id");

-- CreateIndex
CREATE INDEX "sct_plantations_farm_id_idx" ON "sct_plantations"("farm_id");

-- CreateIndex
CREATE INDEX "sct_plantations_crop_id_idx" ON "sct_plantations"("crop_id");

-- CreateIndex
CREATE INDEX "sct_plantations_schedule_id_idx" ON "sct_plantations"("schedule_id");

-- CreateIndex
CREATE INDEX "sct_plantation_activities_status_window_end_date_idx" ON "sct_plantation_activities"("status", "window_end_date");

-- CreateIndex
CREATE INDEX "sct_plantation_activities_status_due_date_idx" ON "sct_plantation_activities"("status", "due_date");

-- CreateIndex
CREATE INDEX "sct_plantation_activities_plantation_id_idx" ON "sct_plantation_activities"("plantation_id");

-- CreateIndex
CREATE INDEX "sct_plantation_activities_farmer_id_idx" ON "sct_plantation_activities"("farmer_id");

-- CreateIndex
CREATE INDEX "sct_activity_remarks_activity_id_created_at_idx" ON "sct_activity_remarks"("activity_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_activity_remarks_alert_id_created_at_idx" ON "sct_activity_remarks"("alert_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_activity_remarks_farmer_id_created_at_idx" ON "sct_activity_remarks"("farmer_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_schedule_alerts_status_created_at_idx" ON "sct_schedule_alerts"("status", "created_at");

-- CreateIndex
CREATE INDEX "sct_schedule_alerts_plantation_id_idx" ON "sct_schedule_alerts"("plantation_id");

-- CreateIndex
CREATE INDEX "sct_schedule_alerts_farmer_id_idx" ON "sct_schedule_alerts"("farmer_id");

-- AddForeignKey
ALTER TABLE "sct_farms" ADD CONSTRAINT "sct_farms_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farms" ADD CONSTRAINT "sct_farms_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farms" ADD CONSTRAINT "sct_farms_area_unit_id_fkey" FOREIGN KEY ("area_unit_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farms" ADD CONSTRAINT "sct_farms_irrigation_source_id_fkey" FOREIGN KEY ("irrigation_source_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farms" ADD CONSTRAINT "sct_farms_soil_type_id_fkey" FOREIGN KEY ("soil_type_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_farm_id_fkey" FOREIGN KEY ("farm_id") REFERENCES "sct_farms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_variety_id_fkey" FOREIGN KEY ("variety_id") REFERENCES "sct_crop_varieties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_season_id_fkey" FOREIGN KEY ("season_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantations" ADD CONSTRAINT "sct_plantations_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "sct_crop_schedules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantation_activities" ADD CONSTRAINT "sct_plantation_activities_plantation_id_fkey" FOREIGN KEY ("plantation_id") REFERENCES "sct_plantations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantation_activities" ADD CONSTRAINT "sct_plantation_activities_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_plantation_activities" ADD CONSTRAINT "sct_plantation_activities_schedule_activity_id_fkey" FOREIGN KEY ("schedule_activity_id") REFERENCES "sct_schedule_activities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_activity_remarks" ADD CONSTRAINT "sct_activity_remarks_plantation_id_fkey" FOREIGN KEY ("plantation_id") REFERENCES "sct_plantations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_activity_remarks" ADD CONSTRAINT "sct_activity_remarks_activity_id_fkey" FOREIGN KEY ("activity_id") REFERENCES "sct_plantation_activities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_activity_remarks" ADD CONSTRAINT "sct_activity_remarks_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "sct_schedule_alerts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_activity_remarks" ADD CONSTRAINT "sct_activity_remarks_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_schedule_alerts" ADD CONSTRAINT "sct_schedule_alerts_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_schedule_alerts" ADD CONSTRAINT "sct_schedule_alerts_plantation_id_fkey" FOREIGN KEY ("plantation_id") REFERENCES "sct_plantations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_schedule_alerts" ADD CONSTRAINT "sct_schedule_alerts_activity_id_fkey" FOREIGN KEY ("activity_id") REFERENCES "sct_plantation_activities"("id") ON DELETE SET NULL ON UPDATE CASCADE;



-- ── Rules Prisma cannot express in schema.prisma (it ignores these during drift detection) ──────────

-- Farm names are unique per farmer among live farms (case-insensitive).
CREATE UNIQUE INDEX "sct_farms_farmer_name_live_key"
    ON "sct_farms" ("farmer_id", UPPER("name"))
    WHERE "deleted_at" IS NULL;

-- One Missed Activity alert per activity; one open Late Registration / No Schedule alert per plantation.
CREATE UNIQUE INDEX "sct_schedule_alerts_missed_activity_key"
    ON "sct_schedule_alerts" ("activity_id")
    WHERE "type" = 'MISSED_ACTIVITY';
CREATE UNIQUE INDEX "sct_schedule_alerts_plantation_open_key"
    ON "sct_schedule_alerts" ("plantation_id", "type")
    WHERE "type" IN ('LATE_REGISTRATION', 'NO_SCHEDULE') AND "status" <> 'CLOSED';

-- Farm: area > 0 and ≤ 9,999; GPS both or neither.
ALTER TABLE "sct_farms"
    ADD CONSTRAINT "sct_farms_area_chk" CHECK ("total_area" > 0 AND "total_area" <= 9999),
    ADD CONSTRAINT "sct_farms_gps_chk" CHECK (("latitude" IS NULL) = ("longitude" IS NULL));

-- Plantation: area > 0; a listed variety or a typed one, not both; harvested_at set exactly when harvested.
ALTER TABLE "sct_plantations"
    ADD CONSTRAINT "sct_plantations_area_chk" CHECK ("area" > 0 AND "area" <= 9999),
    ADD CONSTRAINT "sct_plantations_variety_chk" CHECK ("variety_id" IS NULL OR "variety_text" IS NULL),
    ADD CONSTRAINT "sct_plantations_harvest_chk" CHECK (("status" = 'HARVESTED') = ("harvested_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_plantations_missed_count_chk" CHECK ("missed_before_registration" >= 0);

-- Activity: the window ends on or after the due date; a completed activity has its completion time.
ALTER TABLE "sct_plantation_activities"
    ADD CONSTRAINT "sct_plantation_activities_window_chk" CHECK ("window_end_date" >= "due_date" AND "day_offset" >= 0),
    ADD CONSTRAINT "sct_plantation_activities_completed_chk" CHECK ("status" <> 'COMPLETED' OR "completed_at" IS NOT NULL);

-- Remarks are 1–500 characters (the API asks for 10–500); alert counts are never negative.
ALTER TABLE "sct_activity_remarks"
    ADD CONSTRAINT "sct_activity_remarks_body_chk" CHECK (char_length("body") BETWEEN 1 AND 500);
ALTER TABLE "sct_schedule_alerts"
    ADD CONSTRAINT "sct_schedule_alerts_count_chk" CHECK ("missed_count" >= 0);
