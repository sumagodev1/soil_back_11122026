-- Q65: one bill-number series per seller (Distributor, or SCT Vedic Main Company) + invoice type + FY:
-- POI/<seller code>/2026-27/000001. Counter scopes become "POI:<seller id | SCT>"; bill numbers get longer.
-- Existing invoices keep their numbers (the global unique index on bill_no stays).
-- AlterTable
ALTER TABLE "sct_daily_counters" ALTER COLUMN "scope" SET DATA TYPE VARCHAR(60);

-- AlterTable
ALTER TABLE "sct_invoices" ALTER COLUMN "bill_no" SET DATA TYPE VARCHAR(60);

-- Q194 / Q79: daily "awaiting your response" reminder for orders still SUBMITTED, at most one per order per day.
-- AlterTable
ALTER TABLE "sct_orders" ADD COLUMN     "supplier_reminded_on" DATE;
