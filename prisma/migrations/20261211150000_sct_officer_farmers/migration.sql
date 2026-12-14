-- Officer App O4.1 / O4.2: the "New" badge of the farmer's Officer (cleared when the Officer opens the farmer).
-- AlterTable
ALTER TABLE "sct_farmer_profiles" ADD COLUMN     "officer_seen_at" TIMESTAMPTZ(6);
