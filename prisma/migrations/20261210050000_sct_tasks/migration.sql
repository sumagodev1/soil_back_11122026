-- Step 18a: Distributor tasks (batches, copies, reports), Officer tasks (events, completions), Officer–Distributor mapping history.

-- CreateEnum
CREATE TYPE "distributor_task_status" AS ENUM ('PENDING', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "officer_task_status" AS ENUM ('PENDING', 'IN_PROGRESS', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "officer_task_source" AS ENUM ('ADMIN_ASSIGNED', 'OFFICER_CREATED');

-- CreateEnum
CREATE TYPE "task_review_status" AS ENUM ('NOT_REVIEWED', 'REVIEWED');

-- CreateEnum
CREATE TYPE "task_actor_kind" AS ENUM ('ADMIN', 'OFFICER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "officer_mapping_action" AS ENUM ('ASSIGNED', 'MOVED', 'REMOVED');

-- CreateEnum
CREATE TYPE "officer_mapping_source" AS ENUM ('MAPPING_SCREEN', 'DISTRIBUTOR_FORM', 'OFFICER_DEACTIVATION');

-- CreateTable
CREATE TABLE "sct_distributor_task_batches" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "title" VARCHAR(120) NOT NULL,
    "task_type_id" UUID NOT NULL,
    "instructions" VARCHAR(1000) NOT NULL,
    "village_id" UUID,
    "due_at" TIMESTAMPTZ(6) NOT NULL,
    "photo_required" BOOLEAN NOT NULL,
    "audience" JSONB NOT NULL,
    "audience_label" VARCHAR(300) NOT NULL,
    "last_reminded_at" TIMESTAMPTZ(6),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_distributor_task_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "batch_id" UUID NOT NULL,
    "distributor_id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "task_type_id" UUID NOT NULL,
    "instructions" VARCHAR(1000) NOT NULL,
    "village_id" UUID,
    "due_at" TIMESTAMPTZ(6) NOT NULL,
    "photo_required" BOOLEAN NOT NULL,
    "status" "distributor_task_status" NOT NULL DEFAULT 'PENDING',
    "overdue_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by_id" UUID,
    "cancel_reason" VARCHAR(300),
    "review_status" "task_review_status",
    "review_remarks" VARCHAR(500),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "due_reminder_on" DATE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_distributor_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_task_reports" (
    "task_id" UUID NOT NULL,
    "completion_remarks" VARCHAR(500) NOT NULL,
    "photo_key" VARCHAR(200),
    "photo_latitude" DECIMAL(9,6),
    "photo_longitude" DECIMAL(9,6),
    "photo_accuracy_m" DECIMAL(7,2),
    "photo_captured_at" TIMESTAMPTZ(6),
    "farm_visit_id" UUID,
    "is_late" BOOLEAN NOT NULL,
    "idempotency_key" VARCHAR(64),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_by_id" UUID,

    CONSTRAINT "sct_distributor_task_reports_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "sct_officer_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "batch_id" UUID,
    "officer_id" UUID NOT NULL,
    "source" "officer_task_source" NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "description" VARCHAR(1000) NOT NULL,
    "start_at" TIMESTAMPTZ(6) NOT NULL,
    "end_at" TIMESTAMPTZ(6) NOT NULL,
    "priority_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "attachment_keys" VARCHAR(200)[] DEFAULT ARRAY[]::VARCHAR(200)[],
    "status" "officer_task_status" NOT NULL DEFAULT 'PENDING',
    "is_late" BOOLEAN NOT NULL DEFAULT false,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by_id" UUID,
    "cancel_reason" VARCHAR(300),
    "reminder_sent_at" TIMESTAMPTZ(6),
    "last_reminded_at" TIMESTAMPTZ(6),
    "idempotency_key" VARCHAR(64),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_officer_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_officer_task_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "task_id" UUID NOT NULL,
    "event" VARCHAR(20) NOT NULL,
    "status" "officer_task_status" NOT NULL,
    "actor_kind" "task_actor_kind" NOT NULL,
    "actor_id" UUID,
    "note" VARCHAR(300),
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_officer_task_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_officer_task_completions" (
    "task_id" UUID NOT NULL,
    "completion_remarks" VARCHAR(500) NOT NULL,
    "photos" JSONB NOT NULL DEFAULT '[]',
    "document_keys" VARCHAR(200)[] DEFAULT ARRAY[]::VARCHAR(200)[],
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "address" VARCHAR(300),
    "is_late" BOOLEAN NOT NULL,
    "idempotency_key" VARCHAR(64),
    "completed_at" TIMESTAMPTZ(6) NOT NULL,
    "review_status" "task_review_status" NOT NULL DEFAULT 'NOT_REVIEWED',
    "review_remarks" VARCHAR(500),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_officer_task_completions_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "sct_officer_distributor_map_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "action" "officer_mapping_action" NOT NULL,
    "from_officer_id" UUID,
    "to_officer_id" UUID,
    "source" "officer_mapping_source" NOT NULL,
    "changed_by_id" UUID,
    "reason" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_officer_distributor_map_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sct_distributor_task_batches_due_at_idx" ON "sct_distributor_task_batches"("due_at");

-- CreateIndex
CREATE INDEX "sct_distributor_task_batches_created_by_id_idx" ON "sct_distributor_task_batches"("created_by_id");

-- CreateIndex
CREATE INDEX "sct_distributor_task_batches_created_at_idx" ON "sct_distributor_task_batches"("created_at");

-- CreateIndex
CREATE INDEX "sct_distributor_tasks_distributor_id_status_due_at_idx" ON "sct_distributor_tasks"("distributor_id", "status", "due_at");

-- CreateIndex
CREATE INDEX "sct_distributor_tasks_status_due_at_idx" ON "sct_distributor_tasks"("status", "due_at");

-- CreateIndex
CREATE INDEX "sct_distributor_tasks_batch_id_status_idx" ON "sct_distributor_tasks"("batch_id", "status");

-- CreateIndex
CREATE INDEX "sct_distributor_tasks_review_status_idx" ON "sct_distributor_tasks"("review_status");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_tasks_batch_id_distributor_id_key" ON "sct_distributor_tasks"("batch_id", "distributor_id");

-- CreateIndex
CREATE INDEX "sct_officer_tasks_officer_id_status_idx" ON "sct_officer_tasks"("officer_id", "status");

-- CreateIndex
CREATE INDEX "sct_officer_tasks_status_end_at_idx" ON "sct_officer_tasks"("status", "end_at");

-- CreateIndex
CREATE INDEX "sct_officer_tasks_officer_id_start_at_idx" ON "sct_officer_tasks"("officer_id", "start_at");

-- CreateIndex
CREATE INDEX "sct_officer_tasks_batch_id_idx" ON "sct_officer_tasks"("batch_id");

-- CreateIndex
CREATE INDEX "sct_officer_tasks_source_created_at_idx" ON "sct_officer_tasks"("source", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_officer_tasks_officer_id_idempotency_key_key" ON "sct_officer_tasks"("officer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_officer_task_events_task_id_at_idx" ON "sct_officer_task_events"("task_id", "at");

-- CreateIndex
CREATE INDEX "sct_officer_task_completions_review_status_completed_at_idx" ON "sct_officer_task_completions"("review_status", "completed_at");

-- CreateIndex
CREATE INDEX "sct_officer_distributor_map_history_distributor_id_created__idx" ON "sct_officer_distributor_map_history"("distributor_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_officer_distributor_map_history_from_officer_id_idx" ON "sct_officer_distributor_map_history"("from_officer_id");

-- CreateIndex
CREATE INDEX "sct_officer_distributor_map_history_to_officer_id_idx" ON "sct_officer_distributor_map_history"("to_officer_id");

-- CreateIndex
CREATE INDEX "sct_officer_distributor_map_history_created_at_idx" ON "sct_officer_distributor_map_history"("created_at");

-- AddForeignKey
ALTER TABLE "sct_distributor_task_batches" ADD CONSTRAINT "sct_distributor_task_batches_task_type_id_fkey" FOREIGN KEY ("task_type_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_task_batches" ADD CONSTRAINT "sct_distributor_task_batches_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_tasks" ADD CONSTRAINT "sct_distributor_tasks_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "sct_distributor_task_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_tasks" ADD CONSTRAINT "sct_distributor_tasks_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_tasks" ADD CONSTRAINT "sct_distributor_tasks_task_type_id_fkey" FOREIGN KEY ("task_type_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_tasks" ADD CONSTRAINT "sct_distributor_tasks_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_task_reports" ADD CONSTRAINT "sct_distributor_task_reports_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "sct_distributor_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_tasks" ADD CONSTRAINT "sct_officer_tasks_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_tasks" ADD CONSTRAINT "sct_officer_tasks_priority_id_fkey" FOREIGN KEY ("priority_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_tasks" ADD CONSTRAINT "sct_officer_tasks_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_task_events" ADD CONSTRAINT "sct_officer_task_events_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "sct_officer_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_task_completions" ADD CONSTRAINT "sct_officer_task_completions_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "sct_officer_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_distributor_map_history" ADD CONSTRAINT "sct_officer_distributor_map_history_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_distributor_map_history" ADD CONSTRAINT "sct_officer_distributor_map_history_from_officer_id_fkey" FOREIGN KEY ("from_officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_distributor_map_history" ADD CONSTRAINT "sct_officer_distributor_map_history_to_officer_id_fkey" FOREIGN KEY ("to_officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Integrity rules Prisma cannot express (CHECKs; ignored by drift detection) ──
ALTER TABLE "sct_distributor_tasks"
    ADD CONSTRAINT "sct_distributor_tasks_completed_chk" CHECK (("status" IN ('COMPLETED', 'COMPLETED_LATE')) = ("completed_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_distributor_tasks_cancelled_chk" CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL));

ALTER TABLE "sct_distributor_task_reports"
    ADD CONSTRAINT "sct_distributor_task_reports_photo_chk" CHECK (("photo_key" IS NULL) = ("photo_latitude" IS NULL));

ALTER TABLE "sct_officer_tasks"
    ADD CONSTRAINT "sct_officer_tasks_period_chk" CHECK ("end_at" > "start_at"),
    ADD CONSTRAINT "sct_officer_tasks_attachments_chk" CHECK (cardinality("attachment_keys") <= 5),
    ADD CONSTRAINT "sct_officer_tasks_batch_chk" CHECK (("source" = 'ADMIN_ASSIGNED') = ("batch_id" IS NOT NULL)),
    ADD CONSTRAINT "sct_officer_tasks_completed_chk" CHECK (("status" IN ('COMPLETED', 'COMPLETED_LATE')) = ("completed_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_officer_tasks_cancelled_chk" CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_officer_tasks_cancel_source_chk" CHECK ("status" <> 'CANCELLED' OR "source" = 'ADMIN_ASSIGNED');

ALTER TABLE "sct_officer_task_completions"
    ADD CONSTRAINT "sct_officer_task_completions_documents_chk" CHECK (cardinality("document_keys") <= 3),
    ADD CONSTRAINT "sct_officer_task_completions_photos_chk" CHECK (jsonb_typeof("photos") = 'array' AND jsonb_array_length("photos") <= 3);

ALTER TABLE "sct_officer_distributor_map_history"
    ADD CONSTRAINT "sct_officer_distributor_map_history_action_chk" CHECK (
        ("action" = 'ASSIGNED' AND "from_officer_id" IS NULL AND "to_officer_id" IS NOT NULL)
        OR ("action" = 'MOVED' AND "from_officer_id" IS NOT NULL AND "to_officer_id" IS NOT NULL AND "from_officer_id" <> "to_officer_id")
        OR ("action" = 'REMOVED' AND "from_officer_id" IS NOT NULL AND "to_officer_id" IS NULL)
    );
