CREATE TABLE "Friendship" (
    id text PRIMARY KEY, "requesterId" integer, "addresseeId" integer, status text
);
CREATE TABLE "E2EEDevice" (
    "userId" integer, "deviceId" text, "identityPublicKey" text, "signingPublicKey" text, "isActive" boolean
);
CREATE TABLE "DirectMessage" (
    id text PRIMARY KEY, "friendshipId" text REFERENCES "Friendship"(id),
    "senderId" integer, "messageType" text DEFAULT 'TEXT', content text DEFAULT '',
    "editedContent" text, "replyToId" text, "replyToText" text, "replyToSenderName" text,
    "mediaUrl" text, "linkPreview" jsonb, "stickerAssetPath" text, "forwardedFromId" text,
    "forwardedFromUser" text, "deletedAt" timestamp, metadata jsonb, "isRead" boolean
);
INSERT INTO "Friendship" VALUES ('first', 1, 2, 'ACCEPTED'), ('second', 1, 3, 'ACCEPTED');
INSERT INTO "E2EEDevice" VALUES (1, 'phone1', 'a', 'b', true), (2, 'phone2', 'c', 'd', true);
