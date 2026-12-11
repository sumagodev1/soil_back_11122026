-- Step 15: farmer support tickets (complaints / queries, routing rules, repeated complaints), distributor queries
-- and the Admin Panel in-app inbox (notification app ADMIN). Additive only.

-- AlterEnum (first; the new value is not used in this migration)
ALTER TYPE "notification_app" ADD VALUE 'ADMIN';

-- CreateEnum
CREATE TYPE "ticket_request_type" AS ENUM ('COMPLAINT', 'QUERY');

-- CreateEnum
CREATE TYPE "ticket_status" AS ENUM ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "ticket_route" AS ENUM ('OFFICER', 'CROP_EXPERT', 'CENTRAL');

-- CreateEnum
CREATE TYPE "ticket_author_kind" AS ENUM ('FARMER', 'ADMIN', 'OFFICER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "distributor_query_status" AS ENUM ('OPEN', 'REPLIED', 'CLOSED');

-- CreateEnum
CREATE TYPE "query_sender_kind" AS ENUM ('DISTRIBUTOR', 'ADMIN');

-- CreateTable
CREATE TABLE "sct_daily_counters" (
    "scope" VARCHAR(10) NOT NULL,
    "day" DATE NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "sct_daily_counters_pkey" PRIMARY KEY ("scope","day")
);

-- CreateTable
CREATE TABLE "sct_support_type_rules" (
    "type_id" UUID NOT NULL,
    "route" "ticket_route" NOT NULL DEFAULT 'CENTRAL',
    "photo_required" BOOLEAN NOT NULL DEFAULT false,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_support_type_rules_pkey" PRIMARY KEY ("type_id")
);

-- CreateTable
CREATE TABLE "sct_support_tickets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "ticket_no" VARCHAR(24) NOT NULL,
    "farmer_id" UUID NOT NULL,
    "request_type" "ticket_request_type" NOT NULL,
    "type_id" UUID NOT NULL,
    "subject" VARCHAR(100) NOT NULL,
    "description" VARCHAR(1000) NOT NULL,
    "plantation_id" UUID,
    "crop_id" UUID,
    "route" "ticket_route" NOT NULL,
    "officer_id" UUID,
    "assignee_id" UUID,
    "status" "ticket_status" NOT NULL DEFAULT 'OPEN',
    "is_repeated" BOOLEAN NOT NULL DEFAULT false,
    "repeat_count" INTEGER,
    "last_message_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),
    "closed_at" TIMESTAMPTZ(6),
    "closed_by" UUID,
    "close_reason" VARCHAR(500),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_ticket_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "ticket_id" UUID NOT NULL,
    "author_kind" "ticket_author_kind" NOT NULL,
    "author_id" UUID,
    "body" VARCHAR(1000) NOT NULL,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_ticket_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_ticket_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "ticket_id" UUID NOT NULL,
    "event" VARCHAR(20) NOT NULL,
    "from_value" VARCHAR(40),
    "to_value" VARCHAR(40),
    "actor_id" UUID,
    "note" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_ticket_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_queries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "query_no" VARCHAR(20) NOT NULL,
    "distributor_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "subject" VARCHAR(100) NOT NULL,
    "description" VARCHAR(1000) NOT NULL,
    "status" "distributor_query_status" NOT NULL DEFAULT 'OPEN',
    "last_message_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_message_by" "query_sender_kind" NOT NULL DEFAULT 'DISTRIBUTOR',
    "closed_at" TIMESTAMPTZ(6),
    "closed_by" UUID,
    "close_reason" VARCHAR(500),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_distributor_queries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_query_messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "query_id" UUID NOT NULL,
    "sender_kind" "query_sender_kind" NOT NULL,
    "author_id" UUID,
    "body" VARCHAR(1000) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_distributor_query_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_support_tickets_ticket_no_key" ON "sct_support_tickets"("ticket_no");

-- CreateIndex
CREATE INDEX "sct_support_tickets_status_last_message_at_idx" ON "sct_support_tickets"("status", "last_message_at");

-- CreateIndex
CREATE INDEX "sct_support_tickets_farmer_id_request_type_type_id_created__idx" ON "sct_support_tickets"("farmer_id", "request_type", "type_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_support_tickets_assignee_id_status_idx" ON "sct_support_tickets"("assignee_id", "status");

-- CreateIndex
CREATE INDEX "sct_support_tickets_is_repeated_status_idx" ON "sct_support_tickets"("is_repeated", "status");

-- CreateIndex
CREATE INDEX "sct_ticket_messages_ticket_id_created_at_idx" ON "sct_ticket_messages"("ticket_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_ticket_events_ticket_id_created_at_idx" ON "sct_ticket_events"("ticket_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_queries_query_no_key" ON "sct_distributor_queries"("query_no");

-- CreateIndex
CREATE INDEX "sct_distributor_queries_status_last_message_at_idx" ON "sct_distributor_queries"("status", "last_message_at");

-- CreateIndex
CREATE INDEX "sct_distributor_queries_distributor_id_created_at_idx" ON "sct_distributor_queries"("distributor_id", "created_at");

-- CreateIndex
CREATE INDEX "sct_distributor_query_messages_query_id_created_at_idx" ON "sct_distributor_query_messages"("query_id", "created_at");

-- AddForeignKey
ALTER TABLE "sct_support_type_rules" ADD CONSTRAINT "sct_support_type_rules_type_id_fkey" FOREIGN KEY ("type_id") REFERENCES "sct_master_values"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_support_tickets" ADD CONSTRAINT "sct_support_tickets_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_support_tickets" ADD CONSTRAINT "sct_support_tickets_type_id_fkey" FOREIGN KEY ("type_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_support_tickets" ADD CONSTRAINT "sct_support_tickets_plantation_id_fkey" FOREIGN KEY ("plantation_id") REFERENCES "sct_plantations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_support_tickets" ADD CONSTRAINT "sct_support_tickets_crop_id_fkey" FOREIGN KEY ("crop_id") REFERENCES "sct_crops"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_support_tickets" ADD CONSTRAINT "sct_support_tickets_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_ticket_messages" ADD CONSTRAINT "sct_ticket_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "sct_support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_ticket_events" ADD CONSTRAINT "sct_ticket_events_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "sct_support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_queries" ADD CONSTRAINT "sct_distributor_queries_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_queries" ADD CONSTRAINT "sct_distributor_queries_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_query_messages" ADD CONSTRAINT "sct_distributor_query_messages_query_id_fkey" FOREIGN KEY ("query_id") REFERENCES "sct_distributor_queries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

