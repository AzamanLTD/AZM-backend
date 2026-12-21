CREATE TABLE "RideSearchHistory" (
  "ownerId" INTEGER PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "routes" JSONB NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "RideSearchHistory_six_routes" CHECK (
    jsonb_typeof("routes") = 'array' AND jsonb_array_length("routes") <= 6
  )
);
