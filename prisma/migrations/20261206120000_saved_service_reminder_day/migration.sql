-- Saved service accounts: the member's own due-day reminder.
--
-- No provider publishes a due date for these services (the provider assessment
-- lists an amount-due lookup and nothing more, and no provider is connected).
-- This column holds a day of the month the MEMBER typed, so the app can remind
-- them. It is published as the member's reminder, never as a provider fact.
-- Null means no reminder was set.

ALTER TABLE "SavedServiceAccount"
  ADD COLUMN "reminderDayOfMonth" INTEGER;

ALTER TABLE "SavedServiceAccount"
  ADD CONSTRAINT "SavedServiceAccount_reminderDayOfMonth_check"
  CHECK ("reminderDayOfMonth" IS NULL OR ("reminderDayOfMonth" BETWEEN 1 AND 31));
