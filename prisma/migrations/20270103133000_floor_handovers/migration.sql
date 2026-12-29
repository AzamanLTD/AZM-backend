CREATE TABLE "FloorHandover" (
    "id" TEXT PRIMARY KEY,
    "businessProfileId" TEXT NOT NULL,
    "tabId" TEXT NOT NULL,
    "locationId" TEXT,
    "assignedAt" TIMESTAMP(3),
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
CREATE INDEX "FloorHandover_businessProfileId_status_expiresAt_idx"
    ON "FloorHandover" ("businessProfileId", "status", "expiresAt");
CREATE INDEX "FloorHandover_tabId_status_idx" ON "FloorHandover" ("tabId", "status");
CREATE UNIQUE INDEX "FloorHandover_open_tab" ON "FloorHandover" ("tabId") WHERE "status" = 'PENDING';
