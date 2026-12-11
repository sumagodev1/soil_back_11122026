-- Step 18b: farm visits & farmer visit requests, senior visit requests, farmer enquiries, officer visits, assigned visits,
-- critical farmers (priority, events, follow-ups), weekly distributor reports, recognition.

-- CreateEnum
CREATE TYPE "farmer_visit_status" AS ENUM ('SCHEDULED', 'VISIT_DONE', 'NOT_COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "visit_cancel_source" AS ENUM ('FARMER', 'DISTRIBUTOR_CHANGE');

-- CreateEnum
CREATE TYPE "location_flag" AS ENUM ('OK', 'LOCATION_MISMATCH', 'NOT_APPLICABLE');

-- CreateEnum
CREATE TYPE "senior_visit_status" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "enquiry_status" AS ENUM ('OPEN', 'VISITED', 'CLOSED');

-- CreateEnum
CREATE TYPE "officer_visit_type" AS ENUM ('EXISTING_FARMER', 'NEW_FARMER_ENQUIRY', 'ADMIN_ASSIGNED');

-- CreateEnum
CREATE TYPE "assigned_visit_status" AS ENUM ('ASSIGNED', 'COMPLETED', 'NOT_COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "assigned_visit_target" AS ENUM ('FARMER', 'ENQUIRY');

-- CreateEnum
CREATE TYPE "farmer_priority" AS ENUM ('NORMAL', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "follow_up_status" AS ENUM ('PENDING', 'FOLLOW_UP_DONE', 'RESOLVED');

-- CreateEnum
CREATE TYPE "follow_up_type" AS ENUM ('VISIT', 'CALL', 'OTHER');

-- CreateEnum
CREATE TYPE "weekly_report_status" AS ENUM ('SUBMITTED', 'REVIEWED', 'CLARIFICATION_REQUIRED');

-- CreateEnum
CREATE TYPE "recognition_category" AS ENUM ('EMPLOYEE_OF_THE_MONTH', 'EMPLOYEE_OF_THE_QUARTER', 'EMPLOYEE_OF_THE_YEAR');

-- CreateEnum
CREATE TYPE "recipients_mode" AS ENUM ('ALL', 'SELECTED');

-- CreateTable
CREATE TABLE "sct_farm_visit_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "distributor_id" UUID NOT NULL,
    "visit_date" DATE NOT NULL,
    "note" VARCHAR(200),
    "status" "farmer_visit_status" NOT NULL DEFAULT 'SCHEDULED',
    "farmer_done_at" TIMESTAMPTZ(6),
    "farmer_done_remark" VARCHAR(200),
    "farmer_done_photo_keys" VARCHAR(200)[] DEFAULT ARRAY[]::VARCHAR(200)[],
    "distributor_visit_id" UUID,
    "distributor_done_at" TIMESTAMPTZ(6),
    "not_completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancel_source" "visit_cancel_source",
    "cancel_reason" VARCHAR(300),
    "idempotency_key" VARCHAR(64),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_farm_visit_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_distributor_farm_visits" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "distributor_id" UUID NOT NULL,
    "farmer_id" UUID NOT NULL,
    "purpose_id" UUID NOT NULL,
    "remarks" VARCHAR(500),
    "photos" JSONB NOT NULL,
    "latitude" DECIMAL(9,6) NOT NULL,
    "longitude" DECIMAL(9,6) NOT NULL,
    "accuracy_m" DECIMAL(7,2) NOT NULL,
    "distance_from_farm_m" INTEGER,
    "location_flag" "location_flag" NOT NULL,
    "farm_latitude" DECIMAL(9,6),
    "farm_longitude" DECIMAL(9,6),
    "mismatch_threshold_m" INTEGER NOT NULL,
    "task_id" UUID,
    "farmer_request_id" UUID,
    "idempotency_key" VARCHAR(64),
    "visited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" UUID,

    CONSTRAINT "sct_distributor_farm_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_senior_visit_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "requester_id" UUID NOT NULL,
    "recipient_id" UUID NOT NULL,
    "purpose_id" UUID NOT NULL,
    "preferred_date" DATE NOT NULL,
    "village_id" UUID NOT NULL,
    "description" VARCHAR(500) NOT NULL,
    "status" "senior_visit_status" NOT NULL DEFAULT 'PENDING',
    "planned_visit_date" DATE,
    "reject_reason" VARCHAR(500),
    "completion_remarks" VARCHAR(500),
    "accepted_at" TIMESTAMPTZ(6),
    "rejected_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "idempotency_key" VARCHAR(64),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_senior_visit_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_enquiries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "officer_id" UUID NOT NULL,
    "person_name" VARCHAR(100) NOT NULL,
    "mobile" VARCHAR(10) NOT NULL,
    "district_id" UUID NOT NULL,
    "taluka_id" UUID NOT NULL,
    "village_text" VARCHAR(100),
    "address_landmark" VARCHAR(250),
    "crops_of_interest" VARCHAR(200),
    "details" VARCHAR(500) NOT NULL,
    "status" "enquiry_status" NOT NULL DEFAULT 'OPEN',
    "closing_remarks" VARCHAR(300),
    "closed_at" TIMESTAMPTZ(6),
    "closed_by_kind" "task_actor_kind",
    "closed_by_id" UUID,
    "idempotency_key" VARCHAR(64),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_farmer_enquiries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_assigned_visits" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "officer_id" UUID NOT NULL,
    "target_type" "assigned_visit_target" NOT NULL,
    "farmer_id" UUID,
    "enquiry_id" UUID,
    "due_date" DATE NOT NULL,
    "instructions" VARCHAR(500) NOT NULL,
    "status" "assigned_visit_status" NOT NULL DEFAULT 'ASSIGNED',
    "not_completed_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "completed_visit_id" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by_kind" "task_actor_kind",
    "cancelled_by_id" UUID,
    "cancel_reason" VARCHAR(300),
    "assigned_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_assigned_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_officer_visits" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "officer_id" UUID NOT NULL,
    "visit_type" "officer_visit_type" NOT NULL,
    "farmer_id" UUID,
    "enquiry_id" UUID,
    "assigned_visit_id" UUID,
    "purpose_id" UUID NOT NULL,
    "activities" VARCHAR(1000) NOT NULL,
    "outcome" VARCHAR(500) NOT NULL,
    "next_follow_up_date" DATE,
    "remarks" VARCHAR(500),
    "critical_follow_up" BOOLEAN NOT NULL DEFAULT false,
    "photos" JSONB NOT NULL,
    "latitude" DECIMAL(9,6) NOT NULL,
    "longitude" DECIMAL(9,6) NOT NULL,
    "accuracy_m" DECIMAL(7,2) NOT NULL,
    "address" VARCHAR(300),
    "distance_from_farm_m" INTEGER,
    "location_flag" "location_flag" NOT NULL,
    "farm_latitude" DECIMAL(9,6),
    "farm_longitude" DECIMAL(9,6),
    "mismatch_threshold_m" INTEGER NOT NULL,
    "admin_remarks" VARCHAR(500),
    "admin_remarks_by_id" UUID,
    "admin_remarks_at" TIMESTAMPTZ(6),
    "idempotency_key" VARCHAR(64),
    "visited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_officer_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_farmer_priorities" (
    "farmer_id" UUID NOT NULL,
    "priority" "farmer_priority" NOT NULL,
    "reason" VARCHAR(500),
    "ticket_id" UUID,
    "follow_up_status" "follow_up_status" NOT NULL,
    "admin_remarks" VARCHAR(500),
    "marked_by_id" UUID,
    "marked_at" TIMESTAMPTZ(6) NOT NULL,
    "last_activity_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_farmer_priorities_pkey" PRIMARY KEY ("farmer_id")
);

-- CreateTable
CREATE TABLE "sct_priority_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "event" VARCHAR(24) NOT NULL,
    "from_priority" "farmer_priority",
    "to_priority" "farmer_priority",
    "from_status" "follow_up_status",
    "to_status" "follow_up_status",
    "note" VARCHAR(500),
    "actor_kind" "task_actor_kind" NOT NULL,
    "actor_id" UUID,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_priority_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_priority_follow_ups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "farmer_id" UUID NOT NULL,
    "officer_id" UUID NOT NULL,
    "type" "follow_up_type" NOT NULL,
    "details" VARCHAR(500),
    "visit_id" UUID,
    "admin_remarks" VARCHAR(500),
    "idempotency_key" VARCHAR(64),
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_priority_follow_ups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_weekly_reports" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "officer_id" UUID NOT NULL,
    "file_keys" VARCHAR(200)[],
    "additional_info" VARCHAR(2000),
    "covered_distributor_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "status" "weekly_report_status" NOT NULL DEFAULT 'SUBMITTED',
    "review_remarks" VARCHAR(500),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "clarification_remarks" VARCHAR(500),
    "clarification_by_id" UUID,
    "clarification_at" TIMESTAMPTZ(6),
    "idempotency_key" VARCHAR(64),
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sct_weekly_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_recognitions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "category" "recognition_category" NOT NULL,
    "officer_id" UUID NOT NULL,
    "period" VARCHAR(50) NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "message" VARCHAR(1000) NOT NULL,
    "reward_text" VARCHAR(250),
    "recipients_mode" "recipients_mode" NOT NULL,
    "sent_by_id" UUID,
    "sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sct_recognitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sct_recognition_recipients" (
    "recognition_id" UUID NOT NULL,
    "officer_id" UUID NOT NULL,
    "user_id" UUID,
    "notification_id" UUID,
    "read_at" TIMESTAMPTZ(6),

    CONSTRAINT "sct_recognition_recipients_pkey" PRIMARY KEY ("recognition_id","officer_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sct_farm_visit_requests_distributor_visit_id_key" ON "sct_farm_visit_requests"("distributor_visit_id");

-- CreateIndex
CREATE INDEX "sct_farm_visit_requests_distributor_id_status_visit_date_idx" ON "sct_farm_visit_requests"("distributor_id", "status", "visit_date");

-- CreateIndex
CREATE INDEX "sct_farm_visit_requests_status_visit_date_idx" ON "sct_farm_visit_requests"("status", "visit_date");

-- CreateIndex
CREATE INDEX "sct_farm_visit_requests_farmer_id_visit_date_idx" ON "sct_farm_visit_requests"("farmer_id", "visit_date");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farm_visit_requests_farmer_id_idempotency_key_key" ON "sct_farm_visit_requests"("farmer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_distributor_farm_visits_distributor_id_visited_at_idx" ON "sct_distributor_farm_visits"("distributor_id", "visited_at");

-- CreateIndex
CREATE INDEX "sct_distributor_farm_visits_farmer_id_visited_at_idx" ON "sct_distributor_farm_visits"("farmer_id", "visited_at");

-- CreateIndex
CREATE INDEX "sct_distributor_farm_visits_location_flag_visited_at_idx" ON "sct_distributor_farm_visits"("location_flag", "visited_at");

-- CreateIndex
CREATE INDEX "sct_distributor_farm_visits_visited_at_idx" ON "sct_distributor_farm_visits"("visited_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_farm_visits_distributor_id_idempotency_key_key" ON "sct_distributor_farm_visits"("distributor_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_senior_visit_requests_requester_id_status_created_at_idx" ON "sct_senior_visit_requests"("requester_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "sct_senior_visit_requests_recipient_id_status_created_at_idx" ON "sct_senior_visit_requests"("recipient_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "sct_senior_visit_requests_status_preferred_date_idx" ON "sct_senior_visit_requests"("status", "preferred_date");

-- CreateIndex
CREATE UNIQUE INDEX "sct_senior_visit_requests_requester_id_idempotency_key_key" ON "sct_senior_visit_requests"("requester_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_farmer_enquiries_officer_id_status_created_at_idx" ON "sct_farmer_enquiries"("officer_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "sct_farmer_enquiries_status_created_at_idx" ON "sct_farmer_enquiries"("status", "created_at");

-- CreateIndex
CREATE INDEX "sct_farmer_enquiries_district_id_idx" ON "sct_farmer_enquiries"("district_id");

-- CreateIndex
CREATE INDEX "sct_farmer_enquiries_taluka_id_idx" ON "sct_farmer_enquiries"("taluka_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_farmer_enquiries_officer_id_idempotency_key_key" ON "sct_farmer_enquiries"("officer_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "sct_assigned_visits_completed_visit_id_key" ON "sct_assigned_visits"("completed_visit_id");

-- CreateIndex
CREATE INDEX "sct_assigned_visits_officer_id_status_due_date_idx" ON "sct_assigned_visits"("officer_id", "status", "due_date");

-- CreateIndex
CREATE INDEX "sct_assigned_visits_status_due_date_idx" ON "sct_assigned_visits"("status", "due_date");

-- CreateIndex
CREATE INDEX "sct_assigned_visits_farmer_id_status_idx" ON "sct_assigned_visits"("farmer_id", "status");

-- CreateIndex
CREATE INDEX "sct_assigned_visits_enquiry_id_status_idx" ON "sct_assigned_visits"("enquiry_id", "status");

-- CreateIndex
CREATE INDEX "sct_officer_visits_officer_id_visited_at_idx" ON "sct_officer_visits"("officer_id", "visited_at");

-- CreateIndex
CREATE INDEX "sct_officer_visits_farmer_id_visited_at_idx" ON "sct_officer_visits"("farmer_id", "visited_at");

-- CreateIndex
CREATE INDEX "sct_officer_visits_enquiry_id_visited_at_idx" ON "sct_officer_visits"("enquiry_id", "visited_at");

-- CreateIndex
CREATE INDEX "sct_officer_visits_location_flag_visited_at_idx" ON "sct_officer_visits"("location_flag", "visited_at");

-- CreateIndex
CREATE INDEX "sct_officer_visits_visited_at_idx" ON "sct_officer_visits"("visited_at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_officer_visits_officer_id_idempotency_key_key" ON "sct_officer_visits"("officer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_farmer_priorities_priority_follow_up_status_last_activi_idx" ON "sct_farmer_priorities"("priority", "follow_up_status", "last_activity_at");

-- CreateIndex
CREATE INDEX "sct_farmer_priorities_last_activity_at_idx" ON "sct_farmer_priorities"("last_activity_at");

-- CreateIndex
CREATE INDEX "sct_priority_events_farmer_id_at_idx" ON "sct_priority_events"("farmer_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_priority_follow_ups_visit_id_key" ON "sct_priority_follow_ups"("visit_id");

-- CreateIndex
CREATE INDEX "sct_priority_follow_ups_farmer_id_at_idx" ON "sct_priority_follow_ups"("farmer_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "sct_priority_follow_ups_officer_id_idempotency_key_key" ON "sct_priority_follow_ups"("officer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_weekly_reports_officer_id_submitted_at_idx" ON "sct_weekly_reports"("officer_id", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_weekly_reports_status_submitted_at_idx" ON "sct_weekly_reports"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "sct_weekly_reports_submitted_at_idx" ON "sct_weekly_reports"("submitted_at");

-- CreateIndex
CREATE INDEX "sct_weekly_reports_covered_distributor_ids_idx" ON "sct_weekly_reports" USING GIN ("covered_distributor_ids");

-- CreateIndex
CREATE UNIQUE INDEX "sct_weekly_reports_officer_id_idempotency_key_key" ON "sct_weekly_reports"("officer_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sct_recognitions_sent_at_idx" ON "sct_recognitions"("sent_at");

-- CreateIndex
CREATE INDEX "sct_recognitions_officer_id_idx" ON "sct_recognitions"("officer_id");

-- CreateIndex
CREATE INDEX "sct_recognitions_sent_by_id_idx" ON "sct_recognitions"("sent_by_id");

-- CreateIndex
CREATE INDEX "sct_recognition_recipients_officer_id_idx" ON "sct_recognition_recipients"("officer_id");

-- CreateIndex
CREATE UNIQUE INDEX "sct_distributor_task_reports_farm_visit_id_key" ON "sct_distributor_task_reports"("farm_visit_id");

-- AddForeignKey
ALTER TABLE "sct_distributor_task_reports" ADD CONSTRAINT "sct_distributor_task_reports_farm_visit_id_fkey" FOREIGN KEY ("farm_visit_id") REFERENCES "sct_distributor_farm_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farm_visit_requests" ADD CONSTRAINT "sct_farm_visit_requests_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farm_visit_requests" ADD CONSTRAINT "sct_farm_visit_requests_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farm_visit_requests" ADD CONSTRAINT "sct_farm_visit_requests_distributor_visit_id_fkey" FOREIGN KEY ("distributor_visit_id") REFERENCES "sct_distributor_farm_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_farm_visits" ADD CONSTRAINT "sct_distributor_farm_visits_distributor_id_fkey" FOREIGN KEY ("distributor_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_farm_visits" ADD CONSTRAINT "sct_distributor_farm_visits_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_farm_visits" ADD CONSTRAINT "sct_distributor_farm_visits_purpose_id_fkey" FOREIGN KEY ("purpose_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_farm_visits" ADD CONSTRAINT "sct_distributor_farm_visits_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "sct_distributor_tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_distributor_farm_visits" ADD CONSTRAINT "sct_distributor_farm_visits_farmer_request_id_fkey" FOREIGN KEY ("farmer_request_id") REFERENCES "sct_farm_visit_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_senior_visit_requests" ADD CONSTRAINT "sct_senior_visit_requests_requester_id_fkey" FOREIGN KEY ("requester_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_senior_visit_requests" ADD CONSTRAINT "sct_senior_visit_requests_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "sct_distributor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_senior_visit_requests" ADD CONSTRAINT "sct_senior_visit_requests_purpose_id_fkey" FOREIGN KEY ("purpose_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_senior_visit_requests" ADD CONSTRAINT "sct_senior_visit_requests_village_id_fkey" FOREIGN KEY ("village_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_enquiries" ADD CONSTRAINT "sct_farmer_enquiries_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_enquiries" ADD CONSTRAINT "sct_farmer_enquiries_district_id_fkey" FOREIGN KEY ("district_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_enquiries" ADD CONSTRAINT "sct_farmer_enquiries_taluka_id_fkey" FOREIGN KEY ("taluka_id") REFERENCES "sct_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_assigned_visits" ADD CONSTRAINT "sct_assigned_visits_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_assigned_visits" ADD CONSTRAINT "sct_assigned_visits_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_assigned_visits" ADD CONSTRAINT "sct_assigned_visits_enquiry_id_fkey" FOREIGN KEY ("enquiry_id") REFERENCES "sct_farmer_enquiries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_assigned_visits" ADD CONSTRAINT "sct_assigned_visits_completed_visit_id_fkey" FOREIGN KEY ("completed_visit_id") REFERENCES "sct_officer_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_visits" ADD CONSTRAINT "sct_officer_visits_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_visits" ADD CONSTRAINT "sct_officer_visits_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_visits" ADD CONSTRAINT "sct_officer_visits_enquiry_id_fkey" FOREIGN KEY ("enquiry_id") REFERENCES "sct_farmer_enquiries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_visits" ADD CONSTRAINT "sct_officer_visits_assigned_visit_id_fkey" FOREIGN KEY ("assigned_visit_id") REFERENCES "sct_assigned_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_officer_visits" ADD CONSTRAINT "sct_officer_visits_purpose_id_fkey" FOREIGN KEY ("purpose_id") REFERENCES "sct_master_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_priorities" ADD CONSTRAINT "sct_farmer_priorities_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_farmer_priorities" ADD CONSTRAINT "sct_farmer_priorities_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "sct_support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_priority_events" ADD CONSTRAINT "sct_priority_events_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_priority_follow_ups" ADD CONSTRAINT "sct_priority_follow_ups_farmer_id_fkey" FOREIGN KEY ("farmer_id") REFERENCES "sct_farmer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_priority_follow_ups" ADD CONSTRAINT "sct_priority_follow_ups_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_priority_follow_ups" ADD CONSTRAINT "sct_priority_follow_ups_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "sct_officer_visits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_weekly_reports" ADD CONSTRAINT "sct_weekly_reports_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_recognitions" ADD CONSTRAINT "sct_recognitions_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_recognition_recipients" ADD CONSTRAINT "sct_recognition_recipients_recognition_id_fkey" FOREIGN KEY ("recognition_id") REFERENCES "sct_recognitions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sct_recognition_recipients" ADD CONSTRAINT "sct_recognition_recipients_officer_id_fkey" FOREIGN KEY ("officer_id") REFERENCES "sct_officer_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ── Hand-written rules ────────────────────────────────────────────────────────
-- One Scheduled visit per farmer.
CREATE UNIQUE INDEX "sct_farm_visit_requests_one_scheduled_key" ON "sct_farm_visit_requests" ("farmer_id") WHERE "status" = 'SCHEDULED';

ALTER TABLE "sct_farm_visit_requests"
    ADD CONSTRAINT "sct_farm_visit_requests_photos_chk" CHECK (cardinality("farmer_done_photo_keys") <= 3),
    ADD CONSTRAINT "sct_farm_visit_requests_cancelled_chk" CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_farm_visit_requests_done_chk" CHECK ("status" <> 'VISIT_DONE' OR "farmer_done_at" IS NOT NULL OR "distributor_done_at" IS NOT NULL);

ALTER TABLE "sct_senior_visit_requests"
    ADD CONSTRAINT "sct_senior_visit_requests_parties_chk" CHECK ("requester_id" <> "recipient_id"),
    ADD CONSTRAINT "sct_senior_visit_requests_planned_chk" CHECK ("status" NOT IN ('ACCEPTED', 'COMPLETED') OR "planned_visit_date" IS NOT NULL),
    ADD CONSTRAINT "sct_senior_visit_requests_rejected_chk" CHECK (("status" = 'REJECTED') = ("rejected_at" IS NOT NULL AND "reject_reason" IS NOT NULL));

ALTER TABLE "sct_farmer_enquiries"
    ADD CONSTRAINT "sct_farmer_enquiries_closed_chk" CHECK (("status" = 'CLOSED') = ("closed_at" IS NOT NULL AND "closing_remarks" IS NOT NULL));

ALTER TABLE "sct_assigned_visits"
    ADD CONSTRAINT "sct_assigned_visits_target_chk" CHECK ((("target_type" = 'FARMER') = ("farmer_id" IS NOT NULL)) AND (("target_type" = 'ENQUIRY') = ("enquiry_id" IS NOT NULL))),
    ADD CONSTRAINT "sct_assigned_visits_completed_chk" CHECK (("status" = 'COMPLETED') = ("completed_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_assigned_visits_cancelled_chk" CHECK (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL));

ALTER TABLE "sct_officer_visits"
    ADD CONSTRAINT "sct_officer_visits_target_chk" CHECK (num_nonnulls("farmer_id", "enquiry_id") = 1),
    ADD CONSTRAINT "sct_officer_visits_existing_chk" CHECK ("visit_type" <> 'EXISTING_FARMER' OR "farmer_id" IS NOT NULL),
    ADD CONSTRAINT "sct_officer_visits_enquiry_chk" CHECK ("visit_type" <> 'NEW_FARMER_ENQUIRY' OR "enquiry_id" IS NOT NULL),
    ADD CONSTRAINT "sct_officer_visits_assigned_chk" CHECK (("visit_type" = 'ADMIN_ASSIGNED') = ("assigned_visit_id" IS NOT NULL)),
    ADD CONSTRAINT "sct_officer_visits_critical_chk" CHECK (NOT "critical_follow_up" OR "farmer_id" IS NOT NULL);

ALTER TABLE "sct_farmer_priorities"
    ADD CONSTRAINT "sct_farmer_priorities_reason_chk" CHECK ("priority" = 'NORMAL' OR char_length("reason") >= 10);

ALTER TABLE "sct_priority_follow_ups"
    ADD CONSTRAINT "sct_priority_follow_ups_visit_chk" CHECK (("type" = 'VISIT') = ("visit_id" IS NOT NULL)),
    ADD CONSTRAINT "sct_priority_follow_ups_details_chk" CHECK ("type" = 'VISIT' OR "details" IS NOT NULL);

ALTER TABLE "sct_weekly_reports"
    ADD CONSTRAINT "sct_weekly_reports_files_chk" CHECK (cardinality("file_keys") BETWEEN 1 AND 5),
    ADD CONSTRAINT "sct_weekly_reports_reviewed_chk" CHECK (("status" = 'REVIEWED') = ("reviewed_at" IS NOT NULL)),
    ADD CONSTRAINT "sct_weekly_reports_clarification_chk" CHECK ("status" <> 'CLARIFICATION_REQUIRED' OR "clarification_at" IS NOT NULL);
