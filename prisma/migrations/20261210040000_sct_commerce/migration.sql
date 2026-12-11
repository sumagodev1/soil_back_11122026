-- Step 17: Distributor commerce — orders (to the Main Company or an upstream Distributor), Product Order Invoices
-- (POI), farmer sales with Farmer Sales Invoices (FSI), payments, payment reversals and the payment-mode switch.
-- Additive only.


-- CreateEnum
CREATE TYPE "order_status" AS ENUM ('DRAFT', 'SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "supplier_type" AS ENUM ('COMPANY', 'DISTRIBUTOR');

-- CreateEnum
CREATE TYPE "order_actor_kind" AS ENUM ('BUYER', 'SUPPLIER', 'ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "payment_mode" AS ENUM ('CASH', 'ONLINE');

-- CreateEnum
CREATE TYPE "online_type" AS ENUM ('UPI', 'CARD');

-- CreateEnum
CREATE TYPE "payment_mode_code" AS ENUM ('CASH', 'UPI', 'CARD');

-- CreateEnum
CREATE TYPE "payment_kind" AS ENUM ('PRODUCT_ORDER', 'FARMER_SALE');

-- CreateEnum
CREATE TYPE "invoice_type" AS ENUM ('POI', 'FSI');

-- CreateEnum
CREATE TYPE "invoice_state" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "area_result" AS ENUM ('WITHIN_AREA', 'OUTSIDE_AREA', 'AREA_NOT_VERIFIED');

-- CreateTable
CREATE TABLE "sct_saved_delivery_locations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "location_name" VARCHAR(50) NOT NULL,
    "village_id" UUID NOT NULL,
    "address" VARCHAR(200) NOT NULL,
    "contact_person" VARCHAR(100) NOT NULL,
    "contact_number" VARCHAR(10) NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_saved_delivery_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_no" VARCHAR(20),
    "buyer_id" UUID NOT NULL,
    "buyer_tier_id" UUID NOT NULL,
    "supplier_type" "supplier_type" NOT NULL,
    "supplier_id" UUID,
    "status" "order_status" NOT NULL DEFAULT 'DRAFT',
    "total_amount" DECIMAL(14,2) NOT NULL,
    "remarks" VARCHAR(250),
    "division_id" UUID,
    "parties" JSONB,
    "idempotency_key" VARCHAR(64),
    "submitted_at" TIMESTAMPTZ(6),
    "accepted_at" TIMESTAMPTZ(6),
    "rejected_at" TIMESTAMPTZ(6),
    "rejection_reason" VARCHAR(250),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancel_reason" VARCHAR(250),
    "processed_by_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_order_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "pack_id" UUID NOT NULL,
    "product_name" VARCHAR(100) NOT NULL,
    "unit_pack_size" VARCHAR(20) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "rate" DECIMAL(12,2) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "price_version_id" UUID NOT NULL,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "sct_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_order_delivery_locations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "seq" SMALLINT NOT NULL,
    "location_name" VARCHAR(50) NOT NULL,
    "village_id" UUID NOT NULL,
    "village_name" VARCHAR(100) NOT NULL,
    "village_path" VARCHAR(400) NOT NULL,
    "division_id" UUID NOT NULL,
    "address" VARCHAR(200) NOT NULL,
    "contact_person" VARCHAR(100) NOT NULL,
    "contact_number" VARCHAR(10) NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "delivery_note" VARCHAR(200),

    CONSTRAINT "sct_order_delivery_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_order_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "status" "order_status" NOT NULL,
    "actor_kind" "order_actor_kind" NOT NULL,
    "actor_id" UUID,
    "note" VARCHAR(250),
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_order_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_sales" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "sale_no" VARCHAR(20) NOT NULL,
    "distributor_id" UUID NOT NULL,
    "seller_tier_id" UUID NOT NULL,
    "farmer_id" UUID NOT NULL,
    "farmer_village_id" UUID NOT NULL,
    "area_result" "area_result" NOT NULL,
    "total_amount" DECIMAL(14,2) NOT NULL,
    "parties" JSONB NOT NULL,
    "idempotency_key" VARCHAR(64),
    "confirmed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_farmer_sales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_sale_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "sale_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "pack_id" UUID NOT NULL,
    "product_name" VARCHAR(100) NOT NULL,
    "unit_pack_size" VARCHAR(20) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "rate" DECIMAL(12,2) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "price_version_id" UUID NOT NULL,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "sct_farmer_sale_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_invoices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" "invoice_type" NOT NULL,
    "bill_no" VARCHAR(30) NOT NULL,
    "fy" VARCHAR(7) NOT NULL,
    "seq" INTEGER NOT NULL,
    "order_id" UUID,
    "sale_id" UUID,
    "state" "invoice_state" NOT NULL DEFAULT 'ACTIVE',
    "document" JSONB NOT NULL,
    "total_amount" DECIMAL(14,2) NOT NULL,
    "seller_type" "supplier_type" NOT NULL,
    "seller_id" UUID,
    "buyer_id" UUID,
    "farmer_id" UUID,
    "reissued_from_id" UUID,
    "issued_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by_id" UUID,
    "cancel_reason" VARCHAR(250),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_payments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" "payment_kind" NOT NULL,
    "order_id" UUID,
    "sale_id" UUID,
    "payer_distributor_id" UUID,
    "payer_farmer_id" UUID,
    "payee_type" "supplier_type" NOT NULL,
    "payee_distributor_id" UUID,
    "distributor_id" UUID NOT NULL,
    "mode" "payment_mode" NOT NULL,
    "online_type" "online_type",
    "amount" DECIMAL(14,2) NOT NULL,
    "transaction_reference" VARCHAR(50),
    "recorded_by_id" UUID,
    "recorded_by_name" VARCHAR(150) NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_payment_reversals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "payment_id" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" VARCHAR(250) NOT NULL,
    "reversed_by_id" UUID NOT NULL,
    "reversed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_payment_reversals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_payment_modes" (
    "code" "payment_mode_code" NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_payment_modes_pkey" PRIMARY KEY ("code")
);

-- CreateIndex
CREATE INDEX "sct_saved_delivery_locations_distributor_id_deleted_at_idx" ON "sct_saved_delivery_locations"("distributor_id", "deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_orders_order_no_key" ON "sct_orders"("order_no");

-- CreateIndex
CREATE INDEX "sct_orders_status_submitted_at_idx" ON "sct_orders"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_orders_supplier_type_status_submitted_at_idx" ON "sct_orders"("supplier_type", "status", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_orders_buyer_id_status_created_at_idx" ON "sct_orders"("buyer_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "sct_orders_supplier_id_status_submitted_at_idx" ON "sct_orders"("supplier_id", "status", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_orders_buyer_tier_id_idx" ON "sct_orders"("buyer_tier_id");

-- CreateIndex
CREATE INDEX "sct_orders_division_id_idx" ON "sct_orders"("division_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_orders_buyer_id_idempotency_key_key" ON "sct_orders"("buyer_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_order_items_order_id_pack_id_key" ON "sct_order_items"("order_id", "pack_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_order_delivery_locations_order_id_seq_key" ON "sct_order_delivery_locations"("order_id", "seq");

-- CreateIndex
CREATE INDEX "sct_order_events_order_id_at_idx" ON "sct_order_events"("order_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_sales_sale_no_key" ON "sct_farmer_sales"("sale_no");

-- CreateIndex
CREATE INDEX "sct_farmer_sales_distributor_id_confirmed_at_idx" ON "sct_farmer_sales"("distributor_id", "confirmed_at");

-- CreateIndex
CREATE INDEX "sct_farmer_sales_farmer_id_confirmed_at_idx" ON "sct_farmer_sales"("farmer_id", "confirmed_at");

-- CreateIndex
CREATE INDEX "sct_farmer_sales_area_result_confirmed_at_idx" ON "sct_farmer_sales"("area_result", "confirmed_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_sales_distributor_id_idempotency_key_key" ON "sct_farmer_sales"("distributor_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_sale_items_sale_id_pack_id_key" ON "sct_farmer_sale_items"("sale_id", "pack_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_invoices_bill_no_key" ON "sct_invoices"("bill_no");

-- CreateIndex
CREATE UNIQUE INDEX "sct_invoices_reissued_from_id_key" ON "sct_invoices"("reissued_from_id");

-- CreateIndex
CREATE INDEX "sct_invoices_type_issued_at_idx" ON "sct_invoices"("type", "issued_at");

-- CreateIndex
CREATE INDEX "sct_invoices_order_id_idx" ON "sct_invoices"("order_id");

-- CreateIndex
CREATE INDEX "sct_invoices_sale_id_idx" ON "sct_invoices"("sale_id");

-- CreateIndex
CREATE INDEX "sct_invoices_seller_id_idx" ON "sct_invoices"("seller_id");

-- CreateIndex
CREATE INDEX "sct_invoices_buyer_id_idx" ON "sct_invoices"("buyer_id");

-- CreateIndex
CREATE INDEX "sct_invoices_farmer_id_idx" ON "sct_invoices"("farmer_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_payments_order_id_key" ON "sct_payments"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_payments_sale_id_key" ON "sct_payments"("sale_id");

-- CreateIndex
CREATE INDEX "sct_payments_recorded_at_idx" ON "sct_payments"("recorded_at");

-- CreateIndex
CREATE INDEX "sct_payments_distributor_id_recorded_at_idx" ON "sct_payments"("distributor_id", "recorded_at");

-- CreateIndex
CREATE INDEX "sct_payments_mode_online_type_idx" ON "sct_payments"("mode", "online_type");

-- CreateIndex
CREATE UNIQUE INDEX "sct_payment_reversals_payment_id_key" ON "sct_payment_reversals"("payment_id");

-- AddForeignKey
ALTER TABLE "sct_saved_delivery_locations" ADD CONSTRAINT "sct_saved_delivery_locations_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_saved_delivery_locations" ADD CONSTRAINT "sct_saved_delivery_locations_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_orders" ADD CONSTRAINT "sct_orders_buyer_id_fkey" FOREIGN KEY ("buyer_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_orders" ADD CONSTRAINT "sct_orders_buyer_tier_id_fkey" FOREIGN KEY ("buyer_tier_id") REFERENCES "sct_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_orders" ADD CONSTRAINT "sct_orders_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_orders" ADD CONSTRAINT "sct_orders_division_id_fkey" FOREIGN KEY ("division_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_items" ADD CONSTRAINT "sct_order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sct_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_items" ADD CONSTRAINT "sct_order_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "sct_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_items" ADD CONSTRAINT "sct_order_items_pack_id_fkey" FOREIGN KEY ("pack_id") REFERENCES "sct_product_packs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_delivery_locations" ADD CONSTRAINT "sct_order_delivery_locations_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sct_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_delivery_locations" ADD CONSTRAINT "sct_order_delivery_locations_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_delivery_locations" ADD CONSTRAINT "sct_order_delivery_locations_division_id_fkey" FOREIGN KEY ("division_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_order_events" ADD CONSTRAINT "sct_order_events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sct_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sales" ADD CONSTRAINT "sct_farmer_sales_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sales" ADD CONSTRAINT "sct_farmer_sales_seller_tier_id_fkey" FOREIGN KEY ("seller_tier_id") REFERENCES "sct_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sales" ADD CONSTRAINT "sct_farmer_sales_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sales" ADD CONSTRAINT "sct_farmer_sales_farmer_village_id_fkey" FOREIGN KEY ("farmer_village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sale_items" ADD CONSTRAINT "sct_farmer_sale_items_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sct_farmer_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sale_items" ADD CONSTRAINT "sct_farmer_sale_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "sct_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_sale_items" ADD CONSTRAINT "sct_farmer_sale_items_pack_id_fkey" FOREIGN KEY ("pack_id") REFERENCES "sct_product_packs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sct_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sct_farmer_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_seller_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_buyer_id_fkey" FOREIGN KEY ("buyer_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_invoices" ADD CONSTRAINT "sct_invoices_reissued_from_id_fkey" FOREIGN KEY ("reissued_from_id") REFERENCES "sct_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sct_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sct_farmer_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_payer_distributor_id_fkey" FOREIGN KEY ("payer_distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_payer_farmer_id_fkey" FOREIGN KEY ("payer_farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_payee_distributor_id_fkey" FOREIGN KEY ("payee_distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payments" ADD CONSTRAINT "sct_payments_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_payment_reversals" ADD CONSTRAINT "sct_payment_reversals_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "sct_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Integrity rules Prisma cannot express (CHECKs and partial / expression indexes; ignored by drift detection) ──

ALTER TABLE "sct_orders"
    ADD CONSTRAINT "sct_orders_supplier_chk" CHECK (("supplier_type" = 'COMPANY') = ("supplier_id" IS NULL)),
    ADD CONSTRAINT "sct_orders_not_self_chk" CHECK ("supplier_id" IS NULL OR "supplier_id" <> "buyer_id"),
    ADD CONSTRAINT "sct_orders_submitted_chk" CHECK ("status" = 'DRAFT' OR ("order_no" IS NOT NULL AND "submitted_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_orders_total_chk" CHECK ("total_amount" >= 0);

ALTER TABLE "sct_order_items"
    ADD CONSTRAINT "sct_order_items_quantity_chk" CHECK ("quantity" BETWEEN 1 AND 99999),
    ADD CONSTRAINT "sct_order_items_rate_chk" CHECK ("rate" > 0),
    ADD CONSTRAINT "sct_order_items_amount_chk" CHECK ("amount" = "rate" * "quantity");

ALTER TABLE "sct_order_delivery_locations"
    ADD CONSTRAINT "sct_order_delivery_locations_seq_chk" CHECK ("seq" BETWEEN 1 AND 3);

ALTER TABLE "sct_farmer_sales"
    ADD CONSTRAINT "sct_farmer_sales_total_chk" CHECK ("total_amount" > 0);

ALTER TABLE "sct_farmer_sale_items"
    ADD CONSTRAINT "sct_farmer_sale_items_quantity_chk" CHECK ("quantity" BETWEEN 1 AND 99999),
    ADD CONSTRAINT "sct_farmer_sale_items_rate_chk" CHECK ("rate" > 0),
    ADD CONSTRAINT "sct_farmer_sale_items_amount_chk" CHECK ("amount" = "rate" * "quantity");

ALTER TABLE "sct_invoices"
    ADD CONSTRAINT "sct_invoices_source_chk" CHECK (
        ("type" = 'POI' AND "order_id" IS NOT NULL AND "sale_id" IS NULL) OR
        ("type" = 'FSI' AND "sale_id" IS NOT NULL AND "order_id" IS NULL)),
    ADD CONSTRAINT "sct_invoices_cancelled_chk" CHECK (("state" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_invoices_seq_chk" CHECK ("seq" >= 1);

-- One ACTIVE invoice per order / sale (cancelled originals stay).
CREATE UNIQUE INDEX "sct_invoices_order_active_key" ON "sct_invoices" ("order_id") WHERE "state" = 'ACTIVE';
CREATE UNIQUE INDEX "sct_invoices_sale_active_key" ON "sct_invoices" ("sale_id") WHERE "state" = 'ACTIVE';

ALTER TABLE "sct_payments"
    ADD CONSTRAINT "sct_payments_kind_chk" CHECK (
        ("kind" = 'PRODUCT_ORDER' AND "order_id" IS NOT NULL AND "sale_id" IS NULL) OR
        ("kind" = 'FARMER_SALE' AND "sale_id" IS NOT NULL AND "order_id" IS NULL)),
    ADD CONSTRAINT "sct_payments_online_type_chk" CHECK (("mode" = 'ONLINE') = ("online_type" IS NOT NULL)),
    ADD CONSTRAINT "sct_payments_reference_chk" CHECK (("mode" = 'ONLINE') = ("transaction_reference" IS NOT NULL)),
    ADD CONSTRAINT "sct_payments_amount_chk" CHECK ("amount" > 0);

-- Duplicate-reference warning (case-insensitive lookup).
CREATE INDEX "sct_payments_reference_lower_idx" ON "sct_payments" (LOWER("transaction_reference")) WHERE "transaction_reference" IS NOT NULL;

ALTER TABLE "sct_payment_reversals"
    ADD CONSTRAINT "sct_payment_reversals_amount_chk" CHECK ("amount" > 0);

-- The three payment modes, all enabled.
INSERT INTO "sct_payment_modes" ("code", "enabled") VALUES ('CASH', true), ('UPI', true), ('CARD', true)
    ON CONFLICT ("code") DO NOTHING;
