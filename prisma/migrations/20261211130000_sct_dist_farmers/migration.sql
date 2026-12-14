-- Distributor App D3.1 / D4.1–D4.4: manual farmer details and the "New" badge of the farmer's Distributor.
ALTER TABLE "sct_farmer_profiles"
  ADD COLUMN "farm_name" VARCHAR(100),
  ADD COLUMN "land_area" DECIMAL(12,2),
  ADD COLUMN "land_unit_id" UUID,
  ADD COLUMN "crop_ids" UUID[] DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "added_by_distributor_id" UUID,
  ADD COLUMN "distributor_seen_at" TIMESTAMPTZ(6);
