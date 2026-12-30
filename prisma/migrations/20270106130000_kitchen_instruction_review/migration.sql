-- Apply before the updated API. Existing tickets retain their current state.
-- The named constraint prevents old writers advancing an unread change to the pass.
ALTER TABLE "KitchenOrder"
    ADD COLUMN IF NOT EXISTS "needsInstructionReview" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "instructionChangedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "instructionChangedById" INTEGER,
    ADD COLUMN IF NOT EXISTS "instructionAcknowledgedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "instructionAcknowledgedById" INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'KitchenOrder_review_before_ready'
          AND conrelid = '"KitchenOrder"'::regclass
    ) THEN
        ALTER TABLE "KitchenOrder" ADD CONSTRAINT "KitchenOrder_review_before_ready"
            CHECK (NOT "needsInstructionReview" OR "status" NOT IN ('READY', 'SERVED'));
    END IF;
END $$;
