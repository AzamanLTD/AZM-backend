-- A separate vote keeps the voter private and cannot change event attendance.
CREATE TABLE "StayEventLike" (
    "storyId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StayEventLike_pkey" PRIMARY KEY ("storyId", "userId"),
    CONSTRAINT "StayEventLike_storyId_fkey" FOREIGN KEY ("storyId") REFERENCES "Story"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "StayEventLike_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "StayEventLike_userId_createdAt_idx" ON "StayEventLike"("userId", "createdAt");
