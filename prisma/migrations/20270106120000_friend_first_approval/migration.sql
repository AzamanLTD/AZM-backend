-- Apply after 20270106113000_friend_encryption_consent. The existing
-- DirectMessage trigger stays attached. No chat is enabled or rewritten.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = to_regclass('"DirectMessage"')
          AND tgname = 'direct_message_private_guard'
          AND tgfoid = to_regprocedure('direct_message_private_guard()')
          AND tgenabled IN ('O', 'A') AND NOT tgisinternal
    ) THEN
        RAISE EXCEPTION 'Apply the friendship consent guard before the first approval guard';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION direct_message_private_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    locked boolean;
    requester integer;
    addressee integer;
BEGIN
    IF NEW."messageType" IN ('SYSTEM', 'TRANSFER_SENT', 'TRANSFER_REQUEST', 'TRANSFER_COMPLETED',
                              'TRANSFER_DECLINED', 'BILL_PAY_REQUEST', 'TICKET_LINK') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."deletedAt" IS NOT NULL AND NEW.content = ''
        AND NEW."editedContent" IS NULL AND NEW."replyToText" IS NULL AND NEW."mediaUrl" IS NULL THEN
        RETURN NEW;
    END IF;
    -- Approval holds FOR UPDATE on this same friendship until commit. Read
    -- consent in a separate statement after the lock, so a READ COMMITTED
    -- writer which had to wait sees the decision that just committed.
    SELECT "encryptionRequired", "requesterId", "addresseeId"
      INTO STRICT locked, requester, addressee
      FROM "Friendship" WHERE id = NEW."friendshipId" FOR SHARE;
    IF NOT locked THEN
        IF EXISTS (
            SELECT 1 FROM "FriendEncryptionConsent" c
            WHERE c."friendshipId" = NEW."friendshipId"
              AND ((NEW."senderId" = requester AND c."requesterApproved")
                OR (NEW."senderId" = addressee AND c."addresseeApproved"))
        ) THEN
            RAISE EXCEPTION 'E2EE_REQUIRED' USING ERRCODE = '23514';
        END IF;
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
