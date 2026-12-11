-- Step 13: Farmer Management (Admin Panel §6.1–6.2).
-- Record fields on sct_farmer_profiles, the immutable Officer / Distributor assignment history, admin-only
-- private notes with their previous versions, "My Videos" (YouTube links) and farmer documents (soil reports,
-- product bills, farm & crop photos).

-- CreateEnum
CREATE TYPE "farmer_assignment_kind" AS ENUM ('OFFICER', 'DISTRIBUTOR');

-- CreateEnum
CREATE TYPE "farmer_assignment_source" AS ENUM ('CREATE', 'EDIT', 'REASSIGN', 'BULK_ASSIGN', 'OFFICER_DEACTIVATION', 'RESTORE', 'OTHER');

-- CreateEnum
CREATE TYPE "farmer_document_type" AS ENUM ('SOIL_REPORT', 'PRODUCT_BILL', 'FARM_PHOTO');

-- AlterTable
ALTER TABLE "sct_farmer_profiles" ADD COLUMN     "address" VARCHAR(200),
ADD COLUMN     "consent_at" TIMESTAMPTZ(6),
ADD COLUMN     "farm_address" VARCHAR(300),
ADD COLUMN     "language" VARCHAR(5),
ADD COLUMN     "photo_key" VARCHAR(300),
ADD COLUMN     "whatsapp_confirmed" BOOLEAN,
ADD COLUMN     "whatsapp_confirmed_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "sct_farmer_assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "kind" "farmer_assignment_kind" NOT NULL,
    "from_id" UUID,
    "to_id" UUID,
    "reason" VARCHAR(500),
    "source" "farmer_assignment_source" NOT NULL,
    "batch_id" UUID,
    "changed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_farmer_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_private_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "body" VARCHAR(2000) NOT NULL,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_farmer_private_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_private_note_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "note_id" UUID NOT NULL,
    "body" VARCHAR(2000) NOT NULL,
    "edited_by" UUID NOT NULL,
    "edited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_farmer_private_note_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_videos" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "url" VARCHAR(300) NOT NULL,
    "video_id" VARCHAR(20) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "thumbnail_url" VARCHAR(300) NOT NULL,
    "added_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),
    "deleted_by" UUID,

    CONSTRAINT "sct_farmer_videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "type" "farmer_document_type" NOT NULL,
    "file_key" VARCHAR(300) NOT NULL,
    "upload_date" DATE NOT NULL,
    "report_date" DATE,
    "lab_name" VARCHAR(100),
    "purchase_date" DATE,
    "note" VARCHAR(300),
    "uploaded_by" UUID,
    "uploaded_by_farmer" BOOLEAN NOT NULL DEFAULT false,
    "hidden_by_farmer_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_farmer_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_farmer_assignments_farmer_id_created_at_idx" ON "sct_farmer_assignments"("farmer_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_farmer_assignments_batch_id_idx" ON "sct_farmer_assignments"("batch_id");

-- CreateIndex
CREATE INDEX "sct_farmer_private_notes_farmer_id_created_at_idx" ON "sct_farmer_private_notes"("farmer_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_farmer_private_note_versions_note_id_edited_at_idx" ON "sct_farmer_private_note_versions"("note_id", "edited_at");

-- CreateIndex
CREATE INDEX "sct_farmer_videos_farmer_id_created_at_idx" ON "sct_farmer_videos"("farmer_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_documents_file_key_key" ON "sct_farmer_documents"("file_key");

-- CreateIndex
CREATE INDEX "sct_farmer_documents_farmer_id_created_at_idx" ON "sct_farmer_documents"("farmer_id", "created_at");

-- AddForeignKey
ALTER TABLE "sct_farmer_assignments" ADD CONSTRAINT "sct_farmer_assignments_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_private_notes" ADD CONSTRAINT "sct_farmer_private_notes_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_private_note_versions" ADD CONSTRAINT "sct_farmer_private_note_versions_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "sct_farmer_private_notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_videos" ADD CONSTRAINT "sct_farmer_videos_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_documents" ADD CONSTRAINT "sct_farmer_documents_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ── Rules Prisma cannot express in schema.prisma (it ignores these during drift detection) ──────────

-- One live row per YouTube video and farmer (a removed video may be added again).
CREATE UNIQUE INDEX "sct_farmer_videos_farmer_video_live_key"
    ON "sct_farmer_videos" ("farmer_id", "video_id")
    WHERE "deleted_at" IS NULL;

-- App languages: English, Hindi, Marathi.
ALTER TABLE "sct_farmer_profiles"
    ADD CONSTRAINT "sct_farmer_profiles_language_chk" CHECK ("language" IS NULL OR "language" IN ('en', 'hi', 'mr'));

-- A history row records a change, so at least one side is set and the two differ.
ALTER TABLE "sct_farmer_assignments"
    ADD CONSTRAINT "sct_farmer_assignments_change_chk" CHECK ("from_id" IS DISTINCT FROM "to_id");

-- Report fields belong to soil reports, the purchase date to product bills.
ALTER TABLE "sct_farmer_documents"
    ADD CONSTRAINT "sct_farmer_documents_soil_fields_chk" CHECK ("type" = 'SOIL_REPORT' OR ("report_date" IS NULL AND "lab_name" IS NULL)),
    ADD CONSTRAINT "sct_farmer_documents_bill_fields_chk" CHECK ("type" = 'PRODUCT_BILL' OR "purchase_date" IS NULL);
