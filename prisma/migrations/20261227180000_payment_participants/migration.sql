-- Owner-applied. Preserve the original participants independently of chat access.
BEGIN;
ALTER TABLE "ExternalPayment" ADD COLUMN "requesterId" INTEGER, ADD COLUMN "addresseeId" INTEGER;
UPDATE "ExternalPayment" p SET "requesterId"=f."requesterId", "addresseeId"=f."addresseeId"
FROM "Friendship" f WHERE f.id=p."friendshipId";
ALTER TABLE "ExternalPayment"
  ALTER COLUMN "requesterId" SET NOT NULL,
  ALTER COLUMN "addresseeId" SET NOT NULL,
  ADD CONSTRAINT "payment_participants" CHECK ("requesterId" <> "addresseeId" AND "creatorId" IN ("requesterId","addresseeId")),
  DROP CONSTRAINT "ExternalPayment_friendshipId_fkey";
CREATE INDEX "ExternalPayment_requesterId_sequence_idx" ON "ExternalPayment" ("requesterId",sequence);
CREATE INDEX "ExternalPayment_addresseeId_sequence_idx" ON "ExternalPayment" ("addresseeId",sequence);

-- An older server may still insert records during a rolling upgrade.
CREATE FUNCTION capture_payment_participants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT "requesterId","addresseeId" INTO STRICT NEW."requesterId", NEW."addresseeId"
    FROM "Friendship" WHERE id=NEW."friendshipId" AND status='ACCEPTED' FOR SHARE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_participants_on_insert BEFORE INSERT ON "ExternalPayment"
FOR EACH ROW EXECUTE FUNCTION capture_payment_participants();
COMMIT;
