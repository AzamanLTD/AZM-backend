-- No conversation is upgraded by installation. Each approval refers to an
-- enrollment of a public identity, never to a reusable physical device name.
ALTER TABLE "Friendship" ADD COLUMN IF NOT EXISTS "encryptionRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "E2EEDevice" ADD COLUMN IF NOT EXISTS "enrollmentId" TEXT NOT NULL DEFAULT gen_random_uuid()::text;

CREATE TABLE IF NOT EXISTS "FriendEncryptionConsent" (
    "friendshipId" TEXT PRIMARY KEY REFERENCES "Friendship"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "requesterEnrollment" TEXT NOT NULL,
    "addresseeEnrollment" TEXT NOT NULL,
    "requesterApproved" BOOLEAN NOT NULL DEFAULT false,
    "addresseeApproved" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL
);

-- Retiring and later reactivating the same device cannot resurrect approval.
CREATE OR REPLACE FUNCTION rotate_friend_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD."isActive" AND NOT NEW."isActive") OR
       (OLD."userId", OLD."deviceId", OLD."identityPublicKey", OLD."signingPublicKey") IS DISTINCT FROM
       (NEW."userId", NEW."deviceId", NEW."identityPublicKey", NEW."signingPublicKey") THEN
        NEW."enrollmentId" := gen_random_uuid()::text;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS rotate_friend_enrollment ON "E2EEDevice";
CREATE TRIGGER rotate_friend_enrollment BEFORE UPDATE ON "E2EEDevice"
    FOR EACH ROW EXECUTE FUNCTION rotate_friend_enrollment();

CREATE OR REPLACE FUNCTION require_friend_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD."encryptionRequired" AND NOT NEW."encryptionRequired" THEN
        RAISE EXCEPTION 'E2EE_REQUIRED' USING ERRCODE = '23514';
    END IF;
    IF NOT OLD."encryptionRequired" AND NEW."encryptionRequired" AND NOT EXISTS (
        SELECT 1 FROM "FriendEncryptionConsent" c
        JOIN "E2EEDevice" a ON a."userId" = NEW."requesterId" AND a."isActive" AND a."enrollmentId" = c."requesterEnrollment"
        JOIN "E2EEDevice" b ON b."userId" = NEW."addresseeId" AND b."isActive" AND b."enrollmentId" = c."addresseeEnrollment"
        WHERE c."friendshipId" = NEW.id AND c."requesterApproved" AND c."addresseeApproved"
          AND NEW.status = 'ACCEPTED' AND NEW."requesterId" <> NEW."addresseeId"
    ) THEN
        RAISE EXCEPTION 'E2EE_CONSENT_REQUIRED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS require_friend_consent ON "Friendship";
CREATE TRIGGER require_friend_consent BEFORE UPDATE OF "encryptionRequired" ON "Friendship"
    FOR EACH ROW EXECUTE FUNCTION require_friend_consent();

-- An older sender can pass its application check just before the second
-- approval. Serialize only content writes with the approval transaction.
-- Read receipts, delivery acknowledgements and reactions do not take this lock.
CREATE OR REPLACE FUNCTION direct_message_private_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    locked boolean;
BEGIN
    IF NEW."messageType" IN ('SYSTEM', 'TRANSFER_SENT', 'TRANSFER_REQUEST', 'TRANSFER_COMPLETED',
                              'TRANSFER_DECLINED', 'BILL_PAY_REQUEST', 'TICKET_LINK') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."deletedAt" IS NOT NULL AND NEW.content = ''
        AND NEW."editedContent" IS NULL AND NEW."replyToText" IS NULL AND NEW."mediaUrl" IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT "encryptionRequired" INTO locked FROM "Friendship" WHERE id = NEW."friendshipId" FOR SHARE;
    IF NOT locked THEN
        IF NEW.metadata ? 'e2ee' THEN
            RAISE EXCEPTION 'E2EE_CONSENT_REQUIRED' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' AND NEW."messageType" = 'TEXT' AND NEW.content = ''
       AND NEW."replyToId" IS NULL AND NEW."replyToText" IS NULL AND NEW."replyToSenderName" IS NULL
       AND NEW."editedContent" IS NULL AND NEW."forwardedFromId" IS NULL AND NEW."forwardedFromUser" IS NULL
       AND NEW."linkPreview" IS NULL AND NEW."mediaUrl" IS NULL AND NEW."stickerAssetPath" IS NULL
       AND jsonb_typeof(NEW.metadata->'e2ee') = 'object'
       AND EXISTS (
           SELECT 1 FROM "FriendEncryptionConsent" c
           JOIN "Friendship" f ON f.id = c."friendshipId" AND f.status = 'ACCEPTED'
           JOIN "E2EEDevice" a ON a."userId" = f."requesterId" AND a."isActive" AND a."enrollmentId" = c."requesterEnrollment"
           JOIN "E2EEDevice" b ON b."userId" = f."addresseeId" AND b."isActive" AND b."enrollmentId" = c."addresseeEnrollment"
           WHERE f.id = NEW."friendshipId" AND c."requesterApproved" AND c."addresseeApproved"
       ) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'E2EE_REQUIRED' USING ERRCODE = '23514';
END;
$$;
DROP TRIGGER IF EXISTS direct_message_private_guard ON "DirectMessage";
CREATE TRIGGER direct_message_private_guard BEFORE INSERT OR UPDATE OF content, "editedContent", "replyToId",
    "replyToText", "replyToSenderName", "mediaUrl", "linkPreview", "stickerAssetPath", "forwardedFromId", "forwardedFromUser"
    ON "DirectMessage" FOR EACH ROW EXECUTE FUNCTION direct_message_private_guard();
