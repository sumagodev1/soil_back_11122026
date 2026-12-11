-- CreateEnum
CREATE TYPE "content_kind" AS ENUM ('FARMER_VIDEO', 'FARMER_ARTICLE', 'DIST_VIDEO', 'DIST_ARTICLE', 'KNOWLEDGE_VIDEO', 'KNOWLEDGE_ARTICLE', 'FAQ', 'TECHNOLOGY', 'CROP_GUIDANCE', 'BANNER');

-- CreateEnum
CREATE TYPE "content_status" AS ENUM ('DRAFT', 'IN_REVIEW', 'PUBLISHED', 'ARCHIVED');

-- CreateTable
CREATE TABLE "sct_content_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" "content_kind" NOT NULL,
    "status" "content_status" NOT NULL DEFAULT 'DRAFT',
    "title" JSONB NOT NULL,
    "body" JSONB NOT NULL DEFAULT '{}',
    "video_key" VARCHAR(200),
    "duration_sec" INTEGER,
    "thumbnail_key" VARCHAR(200),
    "image_keys" JSONB NOT NULL DEFAULT '{}',
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "is_mandatory" BOOLEAN NOT NULL DEFAULT true,
    "min_read_seconds" INTEGER,
    "read_minutes" INTEGER,
    "language" VARCHAR(5),
    "audience" JSONB,
    "due_date" DATE,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "crop_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "product_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "related_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "is_pinned" BOOLEAN NOT NULL DEFAULT false,
    "section" VARCHAR(20),
    "crop_id" UUID,
    "category_id" UUID,
    "stage_id" UUID,
    "link_screen" VARCHAR(40),
    "link_params" JSONB,
    "start_date" DATE,
    "end_date" DATE,
    "is_live" BOOLEAN NOT NULL DEFAULT false,
    "live_version" INTEGER,
    "required_version" INTEGER,
    "has_changes" BOOLEAN NOT NULL DEFAULT true,
    "review_note" VARCHAR(500),
    "created_by" UUID,
    "updated_by" UUID,
    "published_at" TIMESTAMPTZ(6),
    "archived_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_content_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_content_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "content_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "require_redo" BOOLEAN NOT NULL DEFAULT false,
    "published_by" UUID,
    "published_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_content_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_content_progress" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "content_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" VARCHAR(30) NOT NULL,
    "watched_percent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "last_position_sec" INTEGER NOT NULL DEFAULT 0,
    "furthest_sec" INTEGER NOT NULL DEFAULT 0,
    "sessions" INTEGER NOT NULL DEFAULT 0,
    "skips" INTEGER NOT NULL DEFAULT 0,
    "opened_count" INTEGER NOT NULL DEFAULT 0,
    "first_opened_at" TIMESTAMPTZ(6),
    "max_scroll_percent" INTEGER NOT NULL DEFAULT 0,
    "time_spent_sec" INTEGER NOT NULL DEFAULT 0,
    "summary_note" VARCHAR(1000),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_content_progress_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_content_items_kind_status_idx" ON "sct_content_items"("kind", "status");

-- CreateIndex
CREATE INDEX "sct_content_items_kind_is_live_idx" ON "sct_content_items"("kind", "is_live");

-- CreateIndex
CREATE INDEX "sct_content_items_crop_id_idx" ON "sct_content_items"("crop_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_content_versions_content_id_version_key" ON "sct_content_versions"("content_id", "version");

-- CreateIndex
CREATE INDEX "sct_content_progress_user_id_idx" ON "sct_content_progress"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_content_progress_content_id_user_id_version_key" ON "sct_content_progress"("content_id", "user_id", "version");

-- AddForeignKey
ALTER TABLE "sct_content_versions" ADD CONSTRAINT "sct_content_versions_content_id_fkey" FOREIGN KEY ("content_id") REFERENCES "sct_content_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_content_progress" ADD CONSTRAINT "sct_content_progress_content_id_fkey" FOREIGN KEY ("content_id") REFERENCES "sct_content_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "sct_content_items" ADD CONSTRAINT "sct_content_items_numbers_check"
  CHECK (("duration_sec" IS NULL OR "duration_sec" > 0) AND ("min_read_seconds" IS NULL OR "min_read_seconds" BETWEEN 0 AND 3600) AND "sequence" >= 0);
ALTER TABLE "sct_content_items" ADD CONSTRAINT "sct_content_items_dates_check"
  CHECK ("end_date" IS NULL OR "start_date" IS NULL OR "end_date" >= "start_date");
