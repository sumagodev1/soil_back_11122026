-- Step 16: meetings (Zoom) for farmers and distributors: meetings, audience snapshot, join attempts, reminders.
-- Additive only. The Zoom host start link is never stored.

-- CreateEnum
CREATE TYPE "meeting_app" AS ENUM ('FARMER', 'DISTRIBUTOR');

-- CreateEnum
CREATE TYPE "meeting_type" AS ENUM ('GROUP', 'ONE_TO_ONE');

-- CreateEnum
CREATE TYPE "meeting_stored_status" AS ENUM ('SCHEDULED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "zoom_mode" AS ENUM ('ZOOM', 'SIMULATED', 'TEST');

-- CreateEnum
CREATE TYPE "meeting_reminder_kind" AS ENUM ('DAY_OF', 'BEFORE_START');

-- CreateEnum
CREATE TYPE "meeting_reminder_status" AS ENUM ('PENDING', 'SENT', 'SKIPPED');

-- CreateTable
CREATE TABLE "sct_meetings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "app" "meeting_app" NOT NULL,
    "type" "meeting_type" NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "agenda" VARCHAR(1000),
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "duration_minutes" INTEGER NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "host_name" VARCHAR(100),
    "audience" JSONB NOT NULL,
    "audience_label" VARCHAR(300) NOT NULL,
    "target_count" INTEGER NOT NULL,
    "status" "meeting_stored_status" NOT NULL DEFAULT 'SCHEDULED',
    "zoom_mode" "zoom_mode" NOT NULL,
    "zoom_meeting_id" VARCHAR(20) NOT NULL,
    "passcode" VARCHAR(20) NOT NULL,
    "join_url" VARCHAR(1000) NOT NULL,
    "cancel_reason" VARCHAR(500),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by_id" UUID,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_meeting_targets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "meeting_id" UUID NOT NULL,
    "farmer_id" UUID,
    "distributor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_meeting_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_meeting_join_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "meeting_id" UUID NOT NULL,
    "farmer_id" UUID,
    "distributor_id" UUID,
    "user_id" UUID NOT NULL,
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_meeting_join_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_meeting_reminders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "meeting_id" UUID NOT NULL,
    "kind" "meeting_reminder_kind" NOT NULL,
    "send_at" TIMESTAMPTZ(6) NOT NULL,
    "status" "meeting_reminder_status" NOT NULL DEFAULT 'PENDING',
    "sent_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_meeting_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_meetings_app_start_at_idx" ON "sct_meetings"("app", "start_at");

-- CreateIndex
CREATE INDEX "sct_meetings_status_start_at_end_at_idx" ON "sct_meetings"("status", "start_at", "end_at");

-- CreateIndex
CREATE INDEX "sct_meetings_created_by_id_idx" ON "sct_meetings"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_meetings_zoom_mode_zoom_meeting_id_key" ON "sct_meetings"("zoom_mode", "zoom_meeting_id");

-- CreateIndex
CREATE INDEX "sct_meeting_targets_farmer_id_idx" ON "sct_meeting_targets"("farmer_id");

-- CreateIndex
CREATE INDEX "sct_meeting_targets_distributor_id_idx" ON "sct_meeting_targets"("distributor_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_meeting_targets_meeting_id_farmer_id_key" ON "sct_meeting_targets"("meeting_id", "farmer_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_meeting_targets_meeting_id_distributor_id_key" ON "sct_meeting_targets"("meeting_id", "distributor_id");

-- CreateIndex
CREATE INDEX "sct_meeting_join_attempts_meeting_id_farmer_id_joined_at_idx" ON "sct_meeting_join_attempts"("meeting_id", "farmer_id", "joined_at");

-- CreateIndex
CREATE INDEX "sct_meeting_join_attempts_meeting_id_distributor_id_joined__idx" ON "sct_meeting_join_attempts"("meeting_id", "distributor_id", "joined_at");

-- CreateIndex
CREATE INDEX "sct_meeting_reminders_status_send_at_idx" ON "sct_meeting_reminders"("status", "send_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_meeting_reminders_meeting_id_kind_key" ON "sct_meeting_reminders"("meeting_id", "kind");

-- AddForeignKey
ALTER TABLE "sct_meeting_targets" ADD CONSTRAINT "sct_meeting_targets_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "sct_meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_targets" ADD CONSTRAINT "sct_meeting_targets_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_targets" ADD CONSTRAINT "sct_meeting_targets_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_join_attempts" ADD CONSTRAINT "sct_meeting_join_attempts_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "sct_meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_join_attempts" ADD CONSTRAINT "sct_meeting_join_attempts_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_join_attempts" ADD CONSTRAINT "sct_meeting_join_attempts_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_meeting_reminders" ADD CONSTRAINT "sct_meeting_reminders_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "sct_meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Checks
ALTER TABLE "sct_meetings" ADD CONSTRAINT "sct_meetings_duration_check" CHECK ("duration_minutes" BETWEEN 5 AND 1440);
ALTER TABLE "sct_meetings" ADD CONSTRAINT "sct_meetings_end_after_start_check" CHECK ("end_at" > "start_at");
ALTER TABLE "sct_meeting_targets" ADD CONSTRAINT "sct_meeting_targets_one_profile_check" CHECK (num_nonnulls("farmer_id", "distributor_id") = 1);
ALTER TABLE "sct_meeting_join_attempts" ADD CONSTRAINT "sct_meeting_join_attempts_one_profile_check" CHECK (num_nonnulls("farmer_id", "distributor_id") = 1);
