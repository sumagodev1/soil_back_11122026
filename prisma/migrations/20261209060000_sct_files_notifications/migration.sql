-- CreateEnum
CREATE TYPE "file_status" AS ENUM ('PENDING', 'UPLOADED', 'ATTACHED');

-- CreateEnum
CREATE TYPE "notification_app" AS ENUM ('FARMER', 'DISTRIBUTOR', 'OFFICER');

-- CreateEnum
CREATE TYPE "campaign_status" AS ENUM ('SCHEDULED', 'SENT', 'CANCELLED', 'FAILED');

-- CreateTable
CREATE TABLE "sct_files" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "key" VARCHAR(200) NOT NULL,
    "purpose" VARCHAR(40) NOT NULL,
    "original_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "status" "file_status" NOT NULL DEFAULT 'PENDING',
    "ref_type" VARCHAR(40),
    "ref_id" UUID,
    "uploaded_by" UUID,
    "uploaded_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_notification_templates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(60) NOT NULL,
    "app" "notification_app" NOT NULL,
    "title" JSONB NOT NULL,
    "message" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_notification_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_notification_campaigns" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "app" "notification_app" NOT NULL,
    "audience" JSONB NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "message" VARCHAR(1000) NOT NULL,
    "deep_link" JSONB,
    "image_key" VARCHAR(200),
    "status" "campaign_status" NOT NULL DEFAULT 'SCHEDULED',
    "schedule_at" TIMESTAMPTZ(6),
    "sent_at" TIMESTAMPTZ(6),
    "recipient_count" INTEGER NOT NULL DEFAULT 0,
    "cancel_reason" VARCHAR(500),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_notification_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "message" VARCHAR(2000) NOT NULL,
    "translations" JSONB,
    "deep_link" JSONB,
    "campaign_id" UUID,
    "read_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_job_runs" (
    "key" VARCHAR(100) NOT NULL,
    "result" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_job_runs_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_files_key_key" ON "sct_files"("key");

-- CreateIndex
CREATE INDEX "sct_files_ref_type_ref_id_idx" ON "sct_files"("ref_type", "ref_id");

-- CreateIndex
CREATE INDEX "sct_files_status_created_at_idx" ON "sct_files"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_notification_templates_code_key" ON "sct_notification_templates"("code");

-- CreateIndex
CREATE INDEX "sct_notification_campaigns_status_schedule_at_idx" ON "sct_notification_campaigns"("status", "schedule_at");

-- CreateIndex
CREATE INDEX "sct_notification_campaigns_created_at_idx" ON "sct_notification_campaigns"("created_at");

-- CreateIndex
CREATE INDEX "sct_notifications_user_id_created_at_idx" ON "sct_notifications"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_notifications_campaign_id_idx" ON "sct_notifications"("campaign_id");

-- CreateIndex
CREATE INDEX "sct_notifications_created_at_idx" ON "sct_notifications"("created_at");

-- AddForeignKey
ALTER TABLE "sct_notifications" ADD CONSTRAINT "sct_notifications_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "sct_notification_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Unread badge counts
CREATE INDEX "sct_notifications_unread_idx" ON "sct_notifications" ("user_id") WHERE "read_at" IS NULL;
