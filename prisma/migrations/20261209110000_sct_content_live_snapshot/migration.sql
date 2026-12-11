-- Copy of the live version's snapshot on the item, so live state is read without a join.
ALTER TABLE "sct_content_items" ADD COLUMN "live_snapshot" JSONB;

UPDATE "sct_content_items" i
SET "live_snapshot" = v."snapshot"
FROM "sct_content_versions" v
WHERE v."content_id" = i."id" AND v."version" = i."live_version";
