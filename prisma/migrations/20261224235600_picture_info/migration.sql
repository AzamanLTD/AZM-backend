-- What is known about a stored picture: its size as a person sees it and its
-- main colour. One new table; no existing table is altered and nothing is
-- copied. A picture without a row is unknown, and apps show it as a square.
CREATE TABLE IF NOT EXISTS "PictureInfo" (
  "url" VARCHAR(2048) NOT NULL,
  "width" INTEGER,
  "height" INTEGER,
  "color" VARCHAR(7),
  "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PictureInfo_pkey" PRIMARY KEY ("url")
);
