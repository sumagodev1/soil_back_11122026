-- Step 20: Dashboard + Reports & Downloads. One table: the report exports ("My downloads", app report downloads).
-- requested_by_id is an RBAC user id without a foreign key, like every SCT reference to users (the RBAC models stay
-- untouched; users are only ever soft-deleted).

-- CreateEnum
CREATE TYPE "report_requester_kind" AS ENUM ('ADMIN', 'DISTRIBUTOR', 'OFFICER');

-- CreateEnum
CREATE TYPE "report_export_status" AS ENUM ('QUEUED', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "report_file_format" AS ENUM ('CSV', 'XLSX');

-- CreateTable
CREATE TABLE "sct_report_exports" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "requester_kind" "report_requester_kind" NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "distributor_id" UUID,
    "officer_id" UUID,
    "report_app" VARCHAR(12) NOT NULL,
    "report_type" VARCHAR(40) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "format" "report_file_format" NOT NULL,
    "filters" JSONB NOT NULL,
    "status" "report_export_status" NOT NULL DEFAULT 'QUEUED',
    "row_count" INTEGER,
    "file_key" VARCHAR(200),
    "file_name" VARCHAR(150),
    "size_bytes" INTEGER,
    "error" VARCHAR(500),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "last_downloaded_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_report_exports_pkey" PRIMARY KEY ("id"),
    -- An app requester carries its own profile; an admin request carries none.
    CONSTRAINT "sct_report_exports_distributor_chk" CHECK (("requester_kind" = 'DISTRIBUTOR') = ("distributor_id" IS NOT NULL)),
    CONSTRAINT "sct_report_exports_officer_chk" CHECK (("requester_kind" = 'OFFICER') = ("officer_id" IS NOT NULL)),
    -- A READY export always has its file, its expiry and its row count.
    CONSTRAINT "sct_report_exports_ready_chk" CHECK ("status" <> 'READY' OR ("file_key" IS NOT NULL AND "expires_at" IS NOT NULL AND "row_count" IS NOT NULL)),
    CONSTRAINT "sct_report_exports_attempts_chk" CHECK ("attempts" >= 0),
    CONSTRAINT "sct_report_exports_app_chk" CHECK ("report_app" IN ('farmer', 'distributor', 'officer'))
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_report_exports_file_key_key" ON "sct_report_exports"("file_key");

-- CreateIndex
CREATE INDEX "sct_report_exports_requested_by_id_created_at_idx" ON "sct_report_exports"("requested_by_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "sct_report_exports_distributor_id_idx" ON "sct_report_exports"("distributor_id");

-- CreateIndex
CREATE INDEX "sct_report_exports_officer_id_idx" ON "sct_report_exports"("officer_id");

-- The report job's queue and the daily expiry (partial indexes).
CREATE INDEX "sct_report_exports_pending_idx" ON "sct_report_exports"("created_at") WHERE "status" IN ('QUEUED', 'PROCESSING');
CREATE INDEX "sct_report_exports_ready_expiry_idx" ON "sct_report_exports"("expires_at") WHERE "status" = 'READY';

-- AddForeignKey
ALTER TABLE "sct_report_exports" ADD CONSTRAINT "sct_report_exports_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_report_exports" ADD CONSTRAINT "sct_report_exports_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
