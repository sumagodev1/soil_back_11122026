-- CreateEnum
CREATE TYPE "app_client" AS ENUM ('FARMER', 'DISTRIBUTOR', 'OFFICER');

-- CreateEnum
CREATE TYPE "otp_purpose" AS ENUM ('LOGIN', 'MOBILE_CHANGE', 'ACCOUNT_DELETE');

-- CreateEnum
CREATE TYPE "account_deletion_status" AS ENUM ('SUBMITTED', 'ANONYMISED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "idempotency_status" AS ENUM ('PENDING', 'DONE');

-- CreateEnum
CREATE TYPE "saved_content_type" AS ENUM ('VIDEO', 'ARTICLE');

-- AlterEnum
ALTER TYPE "farmer_assignment_source" ADD VALUE 'FARMER_APP';

-- AlterTable
ALTER TABLE "sct_content_progress" ADD COLUMN     "back_skips" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "read_body" JSONB,
ADD COLUMN     "read_key" VARCHAR(64),
ADD COLUMN     "total_watch_sec" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "watched_segments" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "sct_farmer_documents" ADD COLUMN     "batch_id" UUID NOT NULL DEFAULT gen_random_uuid(),
ADD COLUMN     "farm_id" UUID,
ADD COLUMN     "plantation_id" UUID,
ADD COLUMN     "product_ids" UUID[] DEFAULT ARRAY[]::UUID[];

-- CreateTable
CREATE TABLE "sct_otp_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "app" "app_client" NOT NULL,
    "purpose" "otp_purpose" NOT NULL,
    "country_code" VARCHAR(5) NOT NULL DEFAULT '+91',
    "mobile" VARCHAR(10) NOT NULL,
    "user_id" UUID,
    "otp_hash" VARCHAR(64) NOT NULL,
    "is_resend" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "wrong_attempts" INTEGER NOT NULL DEFAULT 0,
    "blocked_until" TIMESTAMPTZ(6),
    "consumed_at" TIMESTAMPTZ(6),
    "device_id" VARCHAR(100),
    "ip_address" VARCHAR(45),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_otp_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_app_accounts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "app" "app_client" NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "user_id" UUID NOT NULL,
    "language" VARCHAR(5),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_app_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_app_sessions" (
    "family_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "app" "app_client" NOT NULL,
    "device_id" VARCHAR(100) NOT NULL,
    "platform" VARCHAR(10),
    "app_version" VARCHAR(20),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_refreshed_at" TIMESTAMPTZ(6),
    "ended_at" TIMESTAMPTZ(6),
    "end_reason" VARCHAR(20),

    CONSTRAINT "sct_app_sessions_pkey" PRIMARY KEY ("family_id")
);

-- CreateTable
CREATE TABLE "sct_device_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "app" "app_client" NOT NULL,
    "device_id" VARCHAR(100) NOT NULL,
    "user_id" UUID NOT NULL,
    "platform" VARCHAR(10) NOT NULL,
    "fcm_token" VARCHAR(512) NOT NULL,
    "app_version" VARCHAR(20),
    "session_family_id" UUID,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_account_deletions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "user_id" UUID,
    "reason" VARCHAR(500),
    "status" "account_deletion_status" NOT NULL DEFAULT 'SUBMITTED',
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_account_deletions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_legal_pages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" VARCHAR(20) NOT NULL,
    "title" JSONB NOT NULL,
    "content_html" JSONB NOT NULL,
    "version" VARCHAR(10) NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_legal_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_notification_prefs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_farmer_notification_prefs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_content_view_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "progress_id" UUID NOT NULL,
    "session_id" VARCHAR(64) NOT NULL,
    "segments" JSONB NOT NULL DEFAULT '[]',
    "watched_sec" INTEGER NOT NULL DEFAULT 0,
    "last_position_sec" INTEGER NOT NULL DEFAULT 0,
    "time_spent_sec" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_content_view_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_content_progress_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "progress_id" UUID NOT NULL,
    "session_id" VARCHAR(64) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "from_sec" INTEGER,
    "to_sec" INTEGER,
    "at_sec" INTEGER,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "dedupe_key" VARCHAR(200) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_content_progress_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_weather_cache" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "cache_key" VARCHAR(80) NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "latitude" DECIMAL(9,6) NOT NULL,
    "longitude" DECIMAL(9,6) NOT NULL,
    "payload" JSONB NOT NULL,
    "fetched_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_weather_cache_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_idempotency_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "scope" VARCHAR(120) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status" "idempotency_status" NOT NULL DEFAULT 'PENDING',
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_saved_content" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "type" "saved_content_type" NOT NULL,
    "content_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_saved_content_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_otp_requests_app_purpose_mobile_created_at_idx" ON "sct_otp_requests"("app", "purpose", "mobile", "created_at");

-- CreateIndex
CREATE INDEX "sct_otp_requests_app_purpose_user_id_created_at_idx" ON "sct_otp_requests"("app", "purpose", "user_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_otp_requests_created_at_idx" ON "sct_otp_requests"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_app_accounts_app_mobile_key" ON "sct_app_accounts"("app", "mobile");

-- CreateIndex
CREATE UNIQUE INDEX "sct_app_accounts_app_user_id_key" ON "sct_app_accounts"("app", "user_id");

-- CreateIndex
CREATE INDEX "sct_app_sessions_user_id_app_ended_at_idx" ON "sct_app_sessions"("user_id", "app", "ended_at");

-- CreateIndex
CREATE INDEX "sct_app_sessions_app_device_id_idx" ON "sct_app_sessions"("app", "device_id");

-- CreateIndex
CREATE INDEX "sct_device_tokens_user_id_app_idx" ON "sct_device_tokens"("user_id", "app");

-- CreateIndex
CREATE INDEX "sct_device_tokens_fcm_token_idx" ON "sct_device_tokens"("fcm_token");

-- CreateIndex
CREATE UNIQUE INDEX "sct_device_tokens_app_device_id_key" ON "sct_device_tokens"("app", "device_id");

-- CreateIndex
CREATE INDEX "sct_account_deletions_status_requested_at_idx" ON "sct_account_deletions"("status", "requested_at");

-- CreateIndex
CREATE INDEX "sct_account_deletions_farmer_id_idx" ON "sct_account_deletions"("farmer_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_legal_pages_type_key" ON "sct_legal_pages"("type");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_notification_prefs_farmer_id_key_key" ON "sct_farmer_notification_prefs"("farmer_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_content_view_sessions_progress_id_session_id_key" ON "sct_content_view_sessions"("progress_id", "session_id");

-- CreateIndex
CREATE INDEX "sct_content_progress_events_progress_id_type_idx" ON "sct_content_progress_events"("progress_id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "sct_content_progress_events_progress_id_dedupe_key_key" ON "sct_content_progress_events"("progress_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_weather_cache_cache_key_key" ON "sct_weather_cache"("cache_key");

-- CreateIndex
CREATE INDEX "sct_weather_cache_fetched_at_idx" ON "sct_weather_cache"("fetched_at");

-- CreateIndex
CREATE INDEX "sct_idempotency_records_user_id_created_at_idx" ON "sct_idempotency_records"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_idempotency_records_user_id_scope_key_key" ON "sct_idempotency_records"("user_id", "scope", "key");

-- CreateIndex
CREATE INDEX "sct_saved_content_farmer_id_type_created_at_idx" ON "sct_saved_content"("farmer_id", "type", "created_at");

-- CreateIndex
CREATE INDEX "sct_saved_content_content_id_idx" ON "sct_saved_content"("content_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_saved_content_farmer_id_content_id_key" ON "sct_saved_content"("farmer_id", "content_id");

-- CreateIndex
CREATE INDEX "sct_farmer_documents_farmer_id_type_created_at_idx" ON "sct_farmer_documents"("farmer_id", "type", "created_at");

-- CreateIndex
CREATE INDEX "sct_farmer_documents_batch_id_idx" ON "sct_farmer_documents"("batch_id");

-- AddForeignKey
ALTER TABLE "sct_account_deletions" ADD CONSTRAINT "sct_account_deletions_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_notification_prefs" ADD CONSTRAINT "sct_farmer_notification_prefs_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_content_view_sessions" ADD CONSTRAINT "sct_content_view_sessions_progress_id_fkey" FOREIGN KEY ("progress_id") REFERENCES "sct_content_progress"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_content_progress_events" ADD CONSTRAINT "sct_content_progress_events_progress_id_fkey" FOREIGN KEY ("progress_id") REFERENCES "sct_content_progress"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_saved_content" ADD CONSTRAINT "sct_saved_content_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_saved_content" ADD CONSTRAINT "sct_saved_content_content_id_fkey" FOREIGN KEY ("content_id") REFERENCES "sct_content_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

