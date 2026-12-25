-- Restaurants: tables, dishes on a bill, bookings. Additive only.
--   * A dish on a bill keeps what was chosen for it and what the guest asked
--     for, so the kitchen reads the same words as the bill.
--   * "Needs cleaning" is a mark on the table. It used to be written over the
--     state of the bill.
--   * A dish that is sold out for today says when it comes back. Empty with the
--     dish switched off means until somebody puts it back.
--   * A booking says when the restaurant confirmed it, and who did.
--   * A dish a waiter holds back for a later course says since when, so letting
--     the kitchen's queue go does not send it along.
--   * One bill per table counts the bills that are not over. A paid bill, or one
--     that was called off, no longer keeps the table taken.
SET lock_timeout = '5s';

BEGIN;

ALTER TABLE "DineInTabItem" ADD COLUMN IF NOT EXISTS "note" VARCHAR(300);
ALTER TABLE "DineInTabItem" ADD COLUMN IF NOT EXISTS "options" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "BusinessTable" ADD COLUMN IF NOT EXISTS "needsCleaningAt" TIMESTAMP(3);
ALTER TABLE "TableBooking" ADD COLUMN IF NOT EXISTS "confirmedAt" TIMESTAMP(3);
ALTER TABLE "TableBooking" ADD COLUMN IF NOT EXISTS "confirmedById" INTEGER;
ALTER TABLE "KitchenOrder" ADD COLUMN IF NOT EXISTS "courseHeldAt" TIMESTAMP(3);

-- The new rule lets more through than the old one, so where the old index stands
-- the new one always fits. Where it never could be made (two old bills open on
-- one table), it is left out again and the code's own lock keeps the rule.
DROP INDEX IF EXISTS "DineInTab_active_tab_per_table_key";
DO $$
BEGIN
    CREATE UNIQUE INDEX "DineInTab_active_tab_per_table_key" ON "DineInTab"("tableId")
        WHERE "status" NOT IN ('CLOSED', 'PAID', 'CANCELLED') AND "tableId" IS NOT NULL;
EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'two bills are open on one table: the one-bill rule was not made';
END $$;

ALTER TABLE "BusinessProduct" ADD COLUMN IF NOT EXISTS "soldOutUntil" TIMESTAMP(3);

COMMIT;
