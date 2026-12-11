-- Actions are soft-deleted like everything else, so they can be restored.
ALTER TABLE "actions" ADD COLUMN "deleted_at" TIMESTAMPTZ(6);

CREATE INDEX "actions_deleted_at_idx" ON "actions"("deleted_at");
