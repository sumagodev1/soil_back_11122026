-- Step 14 review fixes: an activity has at most one OPEN / FOLLOWED_UP Missed Activity alert (was: one ever).
-- An activity reopened by a plantation date correction (its alert closed "Plantation corrected") and missed
-- again later gets a new alert; the closed one stays as history.
DROP INDEX IF EXISTS "sct_schedule_alerts_missed_activity_key";
CREATE UNIQUE INDEX "sct_schedule_alerts_missed_activity_key"
    ON "sct_schedule_alerts" ("activity_id")
    WHERE "type" = 'MISSED_ACTIVITY' AND "status" <> 'CLOSED';
