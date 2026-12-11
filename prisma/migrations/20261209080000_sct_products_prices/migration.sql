-- CreateEnum
CREATE TYPE "pack_unit" AS ENUM ('ML', 'LITRE', 'GRAM', 'KG');

-- CreateTable
CREATE TABLE "sct_products" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "category_id" UUID NOT NULL,
    "description" TEXT,
    "benefits" TEXT,
    "usage" TEXT,
    "precautions" TEXT,
    "usage_verified" BOOLEAN NOT NULL DEFAULT false,
    "translations" JSONB NOT NULL DEFAULT '{}',
    "image_key" VARCHAR(200),
    "leaflet_key" VARCHAR(200),
    "for_ordering" BOOLEAN NOT NULL DEFAULT true,
    "for_farmer_sale" BOOLEAN NOT NULL DEFAULT true,
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_product_packs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "product_id" UUID NOT NULL,
    "size_value" DECIMAL(10,3) NOT NULL,
    "unit" "pack_unit" NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_product_packs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_price_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "pack_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "base_price" DECIMAL(12,2) NOT NULL,
    "farmer_price" DECIMAL(12,2) NOT NULL,
    "reason" VARCHAR(250),
    "source" VARCHAR(10) NOT NULL DEFAULT 'manual',
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_price_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_role_prices" (
    "version_id" UUID NOT NULL,
    "tier_id" UUID NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "margin_percent" DECIMAL(5,2),

    CONSTRAINT "sct_role_prices_pkey" PRIMARY KEY ("version_id","tier_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_products_code_key" ON "sct_products"("code");

-- CreateIndex
CREATE INDEX "sct_products_category_id_idx" ON "sct_products"("category_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_product_packs_product_id_size_value_unit_key" ON "sct_product_packs"("product_id", "size_value", "unit");

-- CreateIndex
CREATE UNIQUE INDEX "sct_price_versions_pack_id_effective_from_key" ON "sct_price_versions"("pack_id", "effective_from");

-- CreateIndex
CREATE INDEX "sct_role_prices_tier_id_idx" ON "sct_role_prices"("tier_id");

-- AddForeignKey
ALTER TABLE "sct_products" ADD CONSTRAINT "sct_products_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_product_packs" ADD CONSTRAINT "sct_product_packs_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "sct_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_price_versions" ADD CONSTRAINT "sct_price_versions_pack_id_fkey" FOREIGN KEY ("pack_id") REFERENCES "sct_product_packs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_role_prices" ADD CONSTRAINT "sct_role_prices_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "sct_price_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_role_prices" ADD CONSTRAINT "sct_role_prices_tier_id_fkey" FOREIGN KEY ("tier_id") REFERENCES "sct_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Product name is unique ignoring case (pack size + unit are unique inside a product).
CREATE UNIQUE INDEX "sct_products_name_ci_key" ON "sct_products" (UPPER("name"));

-- Product codes PRD-000001.
CREATE SEQUENCE IF NOT EXISTS "sct_product_code_seq";
