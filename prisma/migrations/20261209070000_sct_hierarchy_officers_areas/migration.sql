-- CreateEnum
CREATE TYPE "distributor_account_status" AS ENUM ('PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED');

-- CreateEnum
CREATE TYPE "verification_status" AS ENUM ('NOT_STARTED', 'DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "area_change" AS ENUM ('ADDED', 'REMOVED');

-- AlterEnum
ALTER TYPE "profile_status" ADD VALUE 'DEACTIVATED';

-- DropIndex
DROP INDEX "sct_distributor_profiles_status_idx";

-- AlterTable
ALTER TABLE "sct_distributor_areas" ADD COLUMN     "assigned_by" UUID,
ADD COLUMN     "assigned_from" DATE NOT NULL DEFAULT CURRENT_DATE,
ADD COLUMN     "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable: split the old status into Account Status and Profile Verification Status (Admin Panel §8.2)
ALTER TABLE "sct_distributor_profiles"
ADD COLUMN     "account_status" "distributor_account_status" NOT NULL DEFAULT 'PENDING_ACTIVATION',
ADD COLUMN     "latitude" DECIMAL(9,6),
ADD COLUMN     "longitude" DECIMAL(9,6),
ADD COLUMN     "verification_remarks" VARCHAR(500),
ADD COLUMN     "verification_status" "verification_status" NOT NULL DEFAULT 'NOT_STARTED';

-- PENDING → awaiting activation; ACTIVE / SUSPENDED were approved; REJECTED keeps its reason as verification remarks.
UPDATE "sct_distributor_profiles" SET
  "account_status" = CASE "status"::text WHEN 'ACTIVE' THEN 'ACTIVE' WHEN 'SUSPENDED' THEN 'SUSPENDED' ELSE 'PENDING_ACTIVATION' END::"distributor_account_status",
  "verification_status" = CASE "status"::text WHEN 'PENDING' THEN 'NOT_STARTED' WHEN 'REJECTED' THEN 'REJECTED' ELSE 'APPROVED' END::"verification_status",
  "verification_remarks" = CASE "status"::text WHEN 'REJECTED' THEN "status_reason" END,
  "status_reason" = CASE "status"::text WHEN 'REJECTED' THEN NULL ELSE "status_reason" END;

ALTER TABLE "sct_distributor_profiles" DROP COLUMN "status";

-- Existing areas: assigned when the distributor was created, recorded in the history.
UPDATE "sct_distributor_areas" a SET "assigned_from" = d."created_at"::date, "assigned_by" = d."created_by"
FROM "sct_distributor_profiles" d WHERE d."id" = a."distributor_id";

-- AlterTable
ALTER TABLE "sct_officer_profiles" ADD COLUMN     "address" VARCHAR(250),
ADD COLUMN     "date_of_birth" DATE,
ADD COLUMN     "employee_id" VARCHAR(20),
ADD COLUMN     "photo_key" VARCHAR(200);

-- CreateTable
CREATE TABLE "sct_distributor_hierarchy_changes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "batch_id" UUID NOT NULL,
    "distributor_id" UUID NOT NULL,
    "from_parent_id" UUID,
    "to_parent_id" UUID,
    "is_replacement" BOOLEAN NOT NULL DEFAULT false,
    "effective_from" DATE NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "changed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_distributor_hierarchy_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_area_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "action" "area_change" NOT NULL,
    "effective_date" DATE NOT NULL,
    "reason" VARCHAR(500),
    "changed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_distributor_area_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_officer_reassignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "officer_id" UUID NOT NULL,
    "replacement_id" UUID NOT NULL,
    "farmers" INTEGER NOT NULL,
    "distributors" INTEGER NOT NULL,
    "open_tasks" INTEGER NOT NULL DEFAULT 0,
    "reason" VARCHAR(500) NOT NULL,
    "changed_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_officer_reassignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_distributor_hierarchy_changes_distributor_id_created_at_idx" ON "sct_distributor_hierarchy_changes"("distributor_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_distributor_hierarchy_changes_created_at_idx" ON "sct_distributor_hierarchy_changes"("created_at");

-- CreateIndex
CREATE INDEX "sct_distributor_area_history_distributor_id_created_at_idx" ON "sct_distributor_area_history"("distributor_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_officer_reassignments_officer_id_idx" ON "sct_officer_reassignments"("officer_id");

-- CreateIndex
CREATE INDEX "sct_officer_reassignments_replacement_id_idx" ON "sct_officer_reassignments"("replacement_id");

-- CreateIndex
CREATE INDEX "sct_distributor_profiles_account_status_idx" ON "sct_distributor_profiles"("account_status");


INSERT INTO "sct_distributor_area_history" ("distributor_id", "location_id", "action", "effective_date", "reason", "changed_by")
SELECT "distributor_id", "location_id", 'ADDED', "assigned_from", 'Assigned before area history', "assigned_by" FROM "sct_distributor_areas";

-- Employee ID unique among live officers (ignoring case).
CREATE UNIQUE INDEX "sct_officer_profiles_employee_id_key" ON "sct_officer_profiles" (UPPER("employee_id")) WHERE "deleted_at" IS NULL AND "employee_id" IS NOT NULL;
