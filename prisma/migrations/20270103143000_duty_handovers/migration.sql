CREATE TABLE "DutyHandover" (
    "id" TEXT PRIMARY KEY,
    "businessProfileId" TEXT NOT NULL,
    "kind" TEXT NOT NULL CHECK ("kind" IN ('ROOM','STOCK')),
    "jobId" TEXT NOT NULL,
    "locationId" TEXT,
    "jobVersion" TIMESTAMP(3) NOT NULL,
    "fromUserId" INTEGER NOT NULL,
    "toUserId" INTEGER NOT NULL,
    "fromShiftId" TEXT NOT NULL,
    "toShiftId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    CHECK ("toUserId" <> "fromUserId" AND "expiresAt" > "createdAt"),
    CHECK ("status" IN ('PENDING','CANCELLED','DECLINED','ACCEPTED','EXPIRED','SUPERSEDED')),
    CHECK (("status" = 'PENDING') = ("decidedAt" IS NULL))
);
CREATE INDEX "DutyHandover_scope" ON "DutyHandover" ("businessProfileId","kind","jobId","createdAt");
CREATE UNIQUE INDEX "DutyHandover_pending" ON "DutyHandover" ("businessProfileId","kind","jobId") WHERE "status" = 'PENDING';
