-- CreateEnum
CREATE TYPE "schedule_status" AS ENUM ('DRAFT', 'PUBLISHED', 'SUPERSEDED');

-- CreateTable
CREATE TABLE "sct_crops" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(60) NOT NULL,
    "translations" JSONB NOT NULL DEFAULT '{}',
    "image_key" VARCHAR(200),
    "is_perennial" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_crops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_crop_varieties" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "crop_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "translations" JSONB NOT NULL DEFAULT '{}',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_crop_varieties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_crop_stages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "crop_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "translations" JSONB NOT NULL DEFAULT '{}',
    "start_day" INTEGER NOT NULL,
    "end_day" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_crop_stages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_crop_schedules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "crop_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "schedule_status" NOT NULL DEFAULT 'DRAFT',
    "apply_to_existing" BOOLEAN,
    "notes" VARCHAR(500),
    "based_on_id" UUID,
    "published_at" TIMESTAMPTZ(6),
    "published_by" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_crop_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_schedule_activities" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "schedule_id" UUID NOT NULL,
    "title" JSONB NOT NULL,
    "instructions" JSONB NOT NULL,
    "day_offset" INTEGER NOT NULL,
    "completion_window" INTEGER NOT NULL DEFAULT 0,
    "form_fields" JSONB NOT NULL DEFAULT '[]',
    "photo_required" BOOLEAN NOT NULL DEFAULT false,
    "attachment_key" VARCHAR(200),
    "product_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_schedule_activities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_crop_varieties_crop_id_idx" ON "sct_crop_varieties"("crop_id");

-- CreateIndex
CREATE INDEX "sct_crop_stages_crop_id_idx" ON "sct_crop_stages"("crop_id");

-- CreateIndex
CREATE INDEX "sct_crop_schedules_crop_id_status_idx" ON "sct_crop_schedules"("crop_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "sct_crop_schedules_crop_id_version_key" ON "sct_crop_schedules"("crop_id", "version");

-- CreateIndex
CREATE INDEX "sct_schedule_activities_schedule_id_day_offset_idx" ON "sct_schedule_activities"("schedule_id", "day_offset");

-- AddForeignKey
ALTER TABLE "sct_crop_varieties" ADD CONSTRAINT "sct_crop_varieties_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_crop_stages" ADD CONSTRAINT "sct_crop_stages_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_crop_schedules" ADD CONSTRAINT "sct_crop_schedules_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_schedule_activities" ADD CONSTRAINT "sct_schedule_activities_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "sct_crop_schedules"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Names unique ignoring case: crops overall, varieties and stages per crop.
CREATE UNIQUE INDEX "sct_crops_name_ci_key" ON "sct_crops" (UPPER("name"));
CREATE UNIQUE INDEX "sct_crop_varieties_name_ci_key" ON "sct_crop_varieties" ("crop_id", UPPER("name"));
CREATE UNIQUE INDEX "sct_crop_stages_name_ci_key" ON "sct_crop_stages" ("crop_id", UPPER("name"));

-- At most one draft and one published version per crop.
CREATE UNIQUE INDEX "sct_crop_schedules_one_draft" ON "sct_crop_schedules" ("crop_id") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "sct_crop_schedules_one_published" ON "sct_crop_schedules" ("crop_id") WHERE "status" = 'PUBLISHED';

ALTER TABLE "sct_crop_stages" ADD CONSTRAINT "sct_crop_stages_days_check" CHECK ("start_day" >= 0 AND "end_day" >= "start_day" AND "end_day" <= 3650);
ALTER TABLE "sct_schedule_activities" ADD CONSTRAINT "sct_schedule_activities_offset_check" CHECK ("day_offset" BETWEEN 0 AND 1095 AND "completion_window" BETWEEN 0 AND 365);
