-- The support desk: what people write to Azaman, the people who answer and
-- when they are on. Four new tables and five new types: no existing table is
-- altered and nothing is copied.
-- Apply this before starting the server that uses it.
-- The foreign keys take a short lock on "User"; if it is not free within five
-- seconds the migration stops and can be run again.
SET lock_timeout = '5s';

BEGIN;

CREATE TYPE "SupportKind" AS ENUM ('PROBLEM', 'FEEDBACK');

CREATE TYPE "SupportTopic" AS ENUM ('PAYMENTS', 'ORDER', 'TRIP_OR_STAY', 'ACCOUNT', 'BUSINESS', 'OTHER');

CREATE TYPE "SupportStatus" AS ENUM ('NEW', 'OPEN', 'WAITING', 'SOLVED');

CREATE TYPE "SupportLinkType" AS ENUM ('ORDER', 'STAY', 'TRIP', 'PAYMENT');

CREATE TYPE "SupportMessageFrom" AS ENUM ('PERSON', 'SUPPORT', 'NOTE');

CREATE TABLE "SupportConversation" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "kind" "SupportKind" NOT NULL,
    "topic" "SupportTopic" NOT NULL,
    "status" "SupportStatus" NOT NULL DEFAULT 'NEW',
    "linkType" "SupportLinkType",
    "linkId" TEXT,
    "assignedToId" INTEGER,
    "assignedAt" TIMESTAMP(3),
    "answeredAt" TIMESTAMP(3),
    "keepWhileOff" BOOLEAN NOT NULL DEFAULT false,
    "waitingSince" TIMESTAMP(3),
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supportSeenAt" TIMESTAMP(3),
    "personSeenAt" TIMESTAMP(3),
    "sendOnceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportConversation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SupportMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "from" "SupportMessageFrom" NOT NULL,
    "authorId" INTEGER,
    "text" VARCHAR(4000) NOT NULL,
    "imageUrl" VARCHAR(500),
    "sendOnceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportMessage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SupportAgent" (
    "userId" INTEGER NOT NULL,
    "givenById" INTEGER,
    "givenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "switchedOn" BOOLEAN,
    "switchedUntil" TIMESTAMP(3),

    CONSTRAINT "SupportAgent_pkey" PRIMARY KEY ("userId")
);

CREATE TABLE "SupportShift" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "day" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportShift_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SupportConversation_number_key" ON "SupportConversation"("number");

CREATE INDEX "SupportConversation_userId_lastMessageAt_idx" ON "SupportConversation"("userId", "lastMessageAt" DESC);

CREATE INDEX "SupportConversation_status_waitingSince_idx" ON "SupportConversation"("status", "waitingSince");

CREATE INDEX "SupportConversation_assignedToId_status_idx" ON "SupportConversation"("assignedToId", "status");

CREATE UNIQUE INDEX "SupportConversation_userId_sendOnceId_key" ON "SupportConversation"("userId", "sendOnceId");

CREATE INDEX "SupportMessage_conversationId_createdAt_idx" ON "SupportMessage"("conversationId", "createdAt");

CREATE INDEX "SupportMessage_authorId_createdAt_idx" ON "SupportMessage"("authorId", "createdAt");

CREATE UNIQUE INDEX "SupportMessage_conversationId_authorId_sendOnceId_key" ON "SupportMessage"("conversationId", "authorId", "sendOnceId");

CREATE INDEX "SupportAgent_givenById_idx" ON "SupportAgent"("givenById");

CREATE UNIQUE INDEX "SupportShift_userId_day_startMinute_endMinute_key" ON "SupportShift"("userId", "day", "startMinute", "endMinute");

ALTER TABLE "SupportConversation" ADD CONSTRAINT "SupportConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupportConversation" ADD CONSTRAINT "SupportConversation_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SupportMessage" ADD CONSTRAINT "SupportMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "SupportConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupportMessage" ADD CONSTRAINT "SupportMessage_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SupportAgent" ADD CONSTRAINT "SupportAgent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupportAgent" ADD CONSTRAINT "SupportAgent_givenById_fkey" FOREIGN KEY ("givenById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SupportShift" ADD CONSTRAINT "SupportShift_userId_fkey" FOREIGN KEY ("userId") REFERENCES "SupportAgent"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupportShift" ADD CONSTRAINT "ck_supportshift_times"
  CHECK ("day" BETWEEN 0 AND 6 AND "startMinute" BETWEEN 0 AND 1439 AND "endMinute" BETWEEN 0 AND 1439 AND "startMinute" <> "endMinute");

COMMIT;
