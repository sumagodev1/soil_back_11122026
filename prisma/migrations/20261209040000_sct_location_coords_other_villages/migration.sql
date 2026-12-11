-- Village coordinates and "Other" village requests. SCT tables only: no RBAC table is changed.

-- CreateEnum
CREATE TYPE "other_village_status" AS ENUM ('PENDING', 'MAPPED', 'ADDED', 'REJECTED');

-- AlterTable
ALTER TABLE "sct_locations" ADD COLUMN     "latitude" DECIMAL(9,6),
ADD COLUMN     "longitude" DECIMAL(9,6);

-- CreateTable
CREATE TABLE "sct_other_village_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "taluka_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "farmer_id" UUID,
    "status" "other_village_status" NOT NULL DEFAULT 'PENDING',
    "village_id" UUID,
    "note" VARCHAR(500),
    "requested_by" UUID,
    "resolved_by" UUID,
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_other_village_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_other_village_requests_status_idx" ON "sct_other_village_requests"("status");

-- CreateIndex
CREATE INDEX "sct_other_village_requests_taluka_id_idx" ON "sct_other_village_requests"("taluka_id");

-- AddForeignKey
ALTER TABLE "sct_other_village_requests" ADD CONSTRAINT "sct_other_village_requests_taluka_id_fkey" FOREIGN KEY ("taluka_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_other_village_requests" ADD CONSTRAINT "sct_other_village_requests_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_other_village_requests" ADD CONSTRAINT "sct_other_village_requests_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- One open request per Taluka and name.
CREATE UNIQUE INDEX "sct_other_village_requests_pending_key" ON "sct_other_village_requests" ("taluka_id", LOWER("name")) WHERE "status" = 'PENDING';
