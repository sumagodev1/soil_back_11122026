-- CreateEnum
CREATE TYPE "area_alert_type" AS ENUM ('OUTSIDE_AREA', 'AREA_NOT_VERIFIED', 'CROSS_AREA');

-- CreateEnum
CREATE TYPE "area_alert_review_status" AS ENUM ('NEW', 'REVIEWED');

-- CreateEnum
CREATE TYPE "dealer_enquiry_status" AS ENUM ('NEW', 'UNDER_REVIEW', 'CONTACTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "nearest_distributor" AS ENUM ('WITHIN_50_KM', 'MORE_THAN_50_KM');

-- CreateEnum
CREATE TYPE "dealer_actor_kind" AS ENUM ('FARMER', 'ADMIN');

-- CreateEnum
CREATE TYPE "distributor_contact_action" AS ENUM ('CALL', 'WHATSAPP', 'DIRECTIONS');

-- CreateTable
CREATE TABLE "sct_area_alerts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" "area_alert_type" NOT NULL,
    "sale_id" UUID NOT NULL,
    "distributor_id" UUID NOT NULL,
    "related_sale_id" UUID,
    "related_distributor_id" UUID,
    "area_owner_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "sale_at" TIMESTAMPTZ(6) NOT NULL,
    "review_status" "area_alert_review_status" NOT NULL DEFAULT 'NEW',
    "remarks" VARCHAR(500),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_area_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_crop_results" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "plantation_id" UUID,
    "crop_id" UUID,
    "other_crop_name" VARCHAR(60),
    "photo_keys" VARCHAR(200)[],
    "product_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "description" VARCHAR(500),
    "idempotency_key" VARCHAR(64),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_by_farmer_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_crop_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_dealer_enquiries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "enquiry_no" VARCHAR(24) NOT NULL,
    "farmer_id" UUID NOT NULL,
    "applicant_name" VARCHAR(201) NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "village_id" UUID,
    "taluka_id" UUID,
    "district_id" UUID,
    "existing_sct_user" BOOLEAN NOT NULL,
    "farmer_license" BOOLEAN NOT NULL,
    "krushiseva_license" BOOLEAN NOT NULL,
    "nearest_distributor" "nearest_distributor" NOT NULL,
    "status" "dealer_enquiry_status" NOT NULL DEFAULT 'NEW',
    "admin_remarks" VARCHAR(500),
    "status_changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status_changed_by_id" UUID,
    "idempotency_key" VARCHAR(64),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_dealer_enquiries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_dealer_enquiry_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "enquiry_id" UUID NOT NULL,
    "from_status" "dealer_enquiry_status",
    "to_status" "dealer_enquiry_status" NOT NULL,
    "remarks" VARCHAR(500),
    "actor_kind" "dealer_actor_kind" NOT NULL,
    "actor_id" UUID,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_dealer_enquiry_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_app_usage_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "ended_at" TIMESTAMPTZ(6) NOT NULL,
    "foreground_sec" INTEGER NOT NULL,
    "counted" BOOLEAN NOT NULL,
    "counted_sec" INTEGER NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_app_usage_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_contact_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "distributor_id" UUID NOT NULL,
    "action" "distributor_contact_action" NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_distributor_contact_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_area_alerts_review_status_sale_at_idx" ON "sct_area_alerts"("review_status", "sale_at");

-- CreateIndex
CREATE INDEX "sct_area_alerts_type_sale_at_idx" ON "sct_area_alerts"("type", "sale_at");

-- CreateIndex
CREATE INDEX "sct_area_alerts_distributor_id_sale_at_idx" ON "sct_area_alerts"("distributor_id", "sale_at");

-- CreateIndex
CREATE INDEX "sct_area_alerts_related_distributor_id_sale_at_idx" ON "sct_area_alerts"("related_distributor_id", "sale_at");

-- CreateIndex
CREATE INDEX "sct_area_alerts_sale_at_idx" ON "sct_area_alerts"("sale_at");

-- CreateIndex
CREATE INDEX "sct_area_alerts_area_owner_ids_idx" ON "sct_area_alerts" USING GIN ("area_owner_ids");

-- CreateIndex
CREATE UNIQUE INDEX "sct_area_alerts_sale_id_related_sale_id_key" ON "sct_area_alerts"("sale_id", "related_sale_id");

-- CreateIndex
CREATE INDEX "sct_crop_results_submitted_at_idx" ON "sct_crop_results"("submitted_at");

-- CreateIndex
CREATE INDEX "sct_crop_results_farmer_id_submitted_at_idx" ON "sct_crop_results"("farmer_id", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_crop_results_crop_id_submitted_at_idx" ON "sct_crop_results"("crop_id", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_crop_results_product_ids_idx" ON "sct_crop_results" USING GIN ("product_ids");

-- CreateIndex
CREATE UNIQUE INDEX "sct_crop_results_farmer_id_idempotency_key_key" ON "sct_crop_results"("farmer_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_dealer_enquiries_enquiry_no_key" ON "sct_dealer_enquiries"("enquiry_no");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiries_status_submitted_at_idx" ON "sct_dealer_enquiries"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiries_farmer_id_submitted_at_idx" ON "sct_dealer_enquiries"("farmer_id", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiries_district_id_idx" ON "sct_dealer_enquiries"("district_id");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiries_taluka_id_idx" ON "sct_dealer_enquiries"("taluka_id");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiries_submitted_at_idx" ON "sct_dealer_enquiries"("submitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_dealer_enquiries_farmer_id_idempotency_key_key" ON "sct_dealer_enquiries"("farmer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_dealer_enquiry_events_enquiry_id_at_idx" ON "sct_dealer_enquiry_events"("enquiry_id", "at");

-- CreateIndex
CREATE INDEX "sct_app_usage_sessions_started_at_farmer_id_idx" ON "sct_app_usage_sessions"("started_at", "farmer_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_app_usage_sessions_farmer_id_started_at_key" ON "sct_app_usage_sessions"("farmer_id", "started_at");

-- CreateIndex
CREATE INDEX "sct_distributor_contact_logs_farmer_id_at_idx" ON "sct_distributor_contact_logs"("farmer_id", "at");

-- CreateIndex
CREATE INDEX "sct_distributor_contact_logs_distributor_id_at_idx" ON "sct_distributor_contact_logs"("distributor_id", "at");

-- CreateIndex
CREATE INDEX "sct_distributor_contact_logs_at_idx" ON "sct_distributor_contact_logs"("at");

-- AddForeignKey
ALTER TABLE "sct_area_alerts" ADD CONSTRAINT "sct_area_alerts_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sct_farmer_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_area_alerts" ADD CONSTRAINT "sct_area_alerts_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_area_alerts" ADD CONSTRAINT "sct_area_alerts_related_sale_id_fkey" FOREIGN KEY ("related_sale_id") REFERENCES "sct_farmer_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_area_alerts" ADD CONSTRAINT "sct_area_alerts_related_distributor_id_fkey" FOREIGN KEY ("related_distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_crop_results" ADD CONSTRAINT "sct_crop_results_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_crop_results" ADD CONSTRAINT "sct_crop_results_plantation_id_fkey" FOREIGN KEY ("plantation_id") REFERENCES "sct_plantations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_crop_results" ADD CONSTRAINT "sct_crop_results_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_dealer_enquiries" ADD CONSTRAINT "sct_dealer_enquiries_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_dealer_enquiries" ADD CONSTRAINT "sct_dealer_enquiries_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_dealer_enquiries" ADD CONSTRAINT "sct_dealer_enquiries_taluka_id_fkey" FOREIGN KEY ("taluka_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_dealer_enquiries" ADD CONSTRAINT "sct_dealer_enquiries_district_id_fkey" FOREIGN KEY ("district_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_dealer_enquiry_events" ADD CONSTRAINT "sct_dealer_enquiry_events_enquiry_id_fkey" FOREIGN KEY ("enquiry_id") REFERENCES "sct_dealer_enquiries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_app_usage_sessions" ADD CONSTRAINT "sct_app_usage_sessions_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_contact_logs" ADD CONSTRAINT "sct_distributor_contact_logs_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_contact_logs" ADD CONSTRAINT "sct_distributor_contact_logs_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Hand-written rules ────────────────────────────────────────────────────────
-- One OUTSIDE_AREA / AREA_NOT_VERIFIED alert per sale; Cross-Area alerts are unique per pair of sales (above).
CREATE UNIQUE INDEX "sct_area_alerts_sale_type_key" ON "sct_area_alerts" ("sale_id", "type") WHERE "type" <> 'CROSS_AREA';

ALTER TABLE "sct_area_alerts"
    ADD CONSTRAINT "sct_area_alerts_cross_chk" CHECK (("type" = 'CROSS_AREA') = ("related_sale_id" IS NOT NULL AND "related_distributor_id" IS NOT NULL)),
    ADD CONSTRAINT "sct_area_alerts_parties_chk" CHECK ("related_distributor_id" IS NULL OR "related_distributor_id" <> "distributor_id"),
    ADD CONSTRAINT "sct_area_alerts_reviewed_chk" CHECK (("review_status" = 'REVIEWED') = ("reviewed_at" IS NOT NULL));

ALTER TABLE "sct_crop_results"
    ADD CONSTRAINT "sct_crop_results_photos_chk" CHECK (cardinality("photo_keys") BETWEEN 1 AND 5),
    ADD CONSTRAINT "sct_crop_results_products_chk" CHECK (cardinality("product_ids") <= 20),
    ADD CONSTRAINT "sct_crop_results_crop_chk" CHECK (num_nonnulls("plantation_id", "other_crop_name") = 1),
    ADD CONSTRAINT "sct_crop_results_plantation_crop_chk" CHECK ("plantation_id" IS NULL OR "crop_id" IS NOT NULL);

-- One active (New / Under Review / Contacted) dealer enquiry per mobile number.
CREATE UNIQUE INDEX "sct_dealer_enquiries_active_mobile_key" ON "sct_dealer_enquiries" ("mobile") WHERE "status" IN ('NEW', 'UNDER_REVIEW', 'CONTACTED');

ALTER TABLE "sct_app_usage_sessions"
    ADD CONSTRAINT "sct_app_usage_sessions_times_chk" CHECK ("ended_at" >= "started_at"),
    ADD CONSTRAINT "sct_app_usage_sessions_foreground_chk" CHECK ("foreground_sec" >= 0),
    ADD CONSTRAINT "sct_app_usage_sessions_counted_sec_chk" CHECK ("counted_sec" BETWEEN 0 AND "foreground_sec"),
    ADD CONSTRAINT "sct_app_usage_sessions_counted_chk" CHECK ("counted" OR "counted_sec" = 0);

-- ── Backfill ─────────────────────────────────────────────────────────────────
-- Sales confirmed before this step: one alert per Outside Area / Area Not Verified sale (status New), without
-- "Area assigned to", cross-area detection or notifications.
INSERT INTO "sct_area_alerts" ("type", "sale_id", "distributor_id", "area_owner_ids", "sale_at", "review_status", "created_at", "updated_at")
SELECT s."area_result"::text::"area_alert_type", s."id", s."distributor_id", ARRAY[]::UUID[], s."confirmed_at", 'NEW', now(), now()
  FROM "sct_farmer_sales" s
 WHERE s."area_result" IN ('OUTSIDE_AREA', 'AREA_NOT_VERIFIED');
