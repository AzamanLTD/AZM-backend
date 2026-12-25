#!/usr/bin/env node
// Reservation-capacity authority: PostgreSQL owns all active interval claims.
// Idempotent installer for db-push managed production. Install before traffic.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

// WHEN TWO STAYS CLASH. The same rule as staysClash in
// services/hotelRoomAvailability.js; __tests__/day-stay-clash.pg.test.js holds
// the two together. A night stay is stored midnight to midnight and a day stay
// by its hours. Two of a kind clash when their times overlap as stored. A day
// and a night are compared by the clock: the night stay then runs from the
// hotel's check-in time on its first day to its check-out time on its last.
// This runs first, before the check of what is there already: on a release the
// column and the rule must exist before the trigger that reads them.
const clashRule = [
`ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "dayStay" BOOLEAN NOT NULL DEFAULT false;`,
`CREATE OR REPLACE FUNCTION azm_hotel_clock(meta jsonb, field text) RETURNS interval LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE WHEN t.said ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
              THEN make_interval(hours => left(t.said, 2)::int, mins => right(t.said, 2)::int)
              ELSE interval '0' END
  FROM (SELECT btrim(coalesce(meta ->> field, ''), E' \\t\\r\\n') AS said) t
$fn$;`,
`CREATE OR REPLACE FUNCTION azm_stays_clash(
  a_start timestamp, a_end timestamp, a_day boolean,
  b_start timestamp, b_end timestamp, b_day boolean,
  check_in interval, check_out interval) RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE
    WHEN a_day = b_day THEN a_start < b_end AND a_end > b_start
    WHEN a_day THEN a_start < date_trunc('day', b_end) + check_out AND a_end > date_trunc('day', b_start) + check_in
    ELSE b_start < date_trunc('day', a_end) + check_out AND b_end > date_trunc('day', a_start) + check_in
  END
$fn$;`,
];

const ddl = [
`ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "clientRequestKey" VARCHAR(128);`,
`ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "requestFingerprint" VARCHAR(64);`,
`CREATE UNIQUE INDEX IF NOT EXISTS "Reservation_businessProfileId_customerId_clientRequestKey_key" ON "Reservation"("businessProfileId", "customerId", "clientRequestKey");`,
`CREATE OR REPLACE FUNCTION azm_reservation_capacity_claim() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  room_status text;
  room_location text;
  room_holder text;
  check_in interval;
  check_out interval;
BEGIN
  IF NEW."status" NOT IN ('PENDING', 'CONFIRMED', 'CHECKED_IN') THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
     AND OLD."businessProfileId" IS NOT DISTINCT FROM NEW."businessProfileId"
     AND OLD."locationId" IS NOT DISTINCT FROM NEW."locationId"
     AND OLD."serviceItemId" IS NOT DISTINCT FROM NEW."serviceItemId"
     AND OLD."startDatetime" IS NOT DISTINCT FROM NEW."startDatetime"
     AND OLD."endDatetime" IS NOT DISTINCT FROM NEW."endDatetime"
     AND OLD."dayStay" IS NOT DISTINCT FROM NEW."dayStay" THEN RETURN NEW; END IF;
  IF NEW."startDatetime" IS NULL OR NEW."endDatetime" IS NULL OR NEW."startDatetime" >= NEW."endDatetime"
     OR (NEW."dayStay" AND date_trunc('day', NEW."startDatetime") <> date_trunc('day', NEW."endDatetime")) THEN
    RAISE EXCEPTION 'Invalid reservation interval' USING ERRCODE = '23514', CONSTRAINT = 'reservation_interval_valid';
  END IF;
  -- Every writer (including direct Prisma writes and multiple Node containers) takes
  -- one transaction-scoped business lock before evaluating committed availability.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."businessProfileId", 91731));
  SELECT azm_hotel_clock(b."businessMeta", 'checkInTime'), azm_hotel_clock(b."businessMeta", 'checkOutTime')
    INTO check_in, check_out FROM "BusinessProfile" b WHERE b."id" = NEW."businessProfileId";
  -- The day either side only narrows the search; azm_stays_clash decides.
  IF EXISTS (
    SELECT 1 FROM "Reservation" r
    WHERE r."businessProfileId" = NEW."businessProfileId"
      AND r."id" IS DISTINCT FROM NEW."id"
      AND r."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
      AND r."startDatetime" < NEW."endDatetime" + interval '1 day' AND r."endDatetime" > NEW."startDatetime" - interval '1 day'
      AND azm_stays_clash(NEW."startDatetime", NEW."endDatetime", NEW."dayStay", r."startDatetime", r."endDatetime", r."dayStay",
                          coalesce(check_in, interval '0'), coalesce(check_out, interval '0'))
      AND (NEW."locationId" IS NULL OR r."locationId" IS NULL OR r."locationId" = NEW."locationId"
           OR (NEW."serviceItemId" = r."serviceItemId" AND EXISTS (
             SELECT 1 FROM "HotelRoom" h WHERE h."id" = NEW."serviceItemId"
               AND h."businessProfileId" = NEW."businessProfileId")))
      AND (NEW."serviceItemId" IS NULL OR r."serviceItemId" IS NULL OR r."serviceItemId" = NEW."serviceItemId")
  ) THEN
    RAISE EXCEPTION 'Reservation interval already claimed' USING ERRCODE = '23505', CONSTRAINT = 'reservation_capacity_claim';
  END IF;
  SELECT hr."status"::text, hr."locationId", hr."currentReservationId" INTO room_status, room_location, room_holder FROM "HotelRoom" hr
    WHERE hr."id" = NEW."serviceItemId" AND hr."businessProfileId" = NEW."businessProfileId";
  IF room_status IS NOT NULL THEN
    IF NEW."locationId" IS NOT NULL AND NEW."locationId" IS DISTINCT FROM room_location THEN
      RAISE EXCEPTION 'Room is not at the requested location' USING ERRCODE = '23505', CONSTRAINT = 'reservation_room_location';
    END IF;
    -- A room is booked for its dates, not for today's status: occupied or
    -- being cleaned today, it is free for other dates. Out of service
    -- (MAINTENANCE) refuses every date; a guest still in the room (not yet
    -- checked out) keeps it for stays starting today (UTC day) or earlier. A
    -- day guest keeps it for their own hours only, which the clash above
    -- decided, until the last of them has passed.
    IF room_status = 'MAINTENANCE' THEN
      RAISE EXCEPTION 'Hotel room is unavailable' USING ERRCODE = '23505', CONSTRAINT = 'reservation_room_unavailable';
    END IF;
    IF room_holder IS NOT NULL AND room_holder IS DISTINCT FROM NEW."id"
       AND NEW."startDatetime" < date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM "Reservation" g WHERE g."id" = room_holder AND g."dayStay"
                       AND g."status" = 'CHECKED_IN' AND g."endDatetime" > now() AT TIME ZONE 'UTC') THEN
      RAISE EXCEPTION 'Hotel room is occupied' USING ERRCODE = '23505', CONSTRAINT = 'reservation_room_unavailable';
    END IF;
    IF EXISTS (SELECT 1 FROM "HotelRoomBlock" b WHERE b."roomId" = NEW."serviceItemId"
               AND b."startDate" < NEW."endDatetime" AND b."endDate" > NEW."startDatetime") THEN
      RAISE EXCEPTION 'Hotel room is blocked' USING ERRCODE = '23505', CONSTRAINT = 'reservation_room_blocked';
    END IF;
  END IF;
  RETURN NEW;
END $fn$;`,
`CREATE OR REPLACE FUNCTION azm_room_block_claim() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE biz text;
BEGIN
  SELECT hr."businessProfileId" INTO biz FROM "HotelRoom" hr WHERE hr."id" = NEW."roomId";
  IF biz IS NULL THEN RETURN NEW; END IF;
  IF NEW."startDate" >= NEW."endDate" THEN
    RAISE EXCEPTION 'Invalid room block interval' USING ERRCODE = '23514', CONSTRAINT = 'room_block_interval_valid';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(biz, 91731));
  IF EXISTS (SELECT 1 FROM "Reservation" r WHERE r."businessProfileId" = biz
             AND r."serviceItemId" = NEW."roomId"
             AND r."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
             AND r."startDatetime" < NEW."endDate" AND r."endDatetime" > NEW."startDate") THEN
    RAISE EXCEPTION 'Room block conflicts with a booking' USING ERRCODE = '23505', CONSTRAINT = 'room_block_booking_conflict';
  END IF;
  RETURN NEW;
END $fn$;`,
`CREATE OR REPLACE FUNCTION azm_room_status_claim() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  -- Housekeeping/occupancy are transient states and may coexist with future bookings.
  -- MAINTENANCE is indefinite, so it cannot supersede any committed future booking.
  IF NEW."status" <> 'MAINTENANCE' OR NEW."status" = OLD."status" THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."businessProfileId", 91731));
  IF EXISTS (SELECT 1 FROM "Reservation" r WHERE r."businessProfileId" = NEW."businessProfileId"
             AND r."serviceItemId" = NEW."id"
             AND r."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
             AND r."endDatetime" > CURRENT_TIMESTAMP) THEN
    RAISE EXCEPTION 'Room has active bookings' USING ERRCODE = '23505', CONSTRAINT = 'room_status_booking_conflict';
  END IF;
  RETURN NEW;
END $fn$;`,
`DROP TRIGGER IF EXISTS azm_reservation_capacity_trigger ON "Reservation";`,
`CREATE TRIGGER azm_reservation_capacity_trigger BEFORE INSERT OR UPDATE OF "status", "businessProfileId", "locationId", "serviceItemId", "startDatetime", "endDatetime", "dayStay" ON "Reservation" FOR EACH ROW EXECUTE FUNCTION azm_reservation_capacity_claim();`,
`DROP TRIGGER IF EXISTS azm_room_block_trigger ON "HotelRoomBlock";`,
`CREATE TRIGGER azm_room_block_trigger BEFORE INSERT OR UPDATE OF "roomId", "startDate", "endDate" ON "HotelRoomBlock" FOR EACH ROW EXECUTE FUNCTION azm_room_block_claim();`,
`DROP TRIGGER IF EXISTS azm_room_status_trigger ON "HotelRoom";`,
`CREATE TRIGGER azm_room_status_trigger BEFORE UPDATE OF "status" ON "HotelRoom" FOR EACH ROW EXECUTE FUNCTION azm_room_status_claim();`,
];

async function install() {
  // DDL and trigger replacement are one atomic change. A release must never
  // expose a brief interval with the old triggers dropped but new ones absent.
  await prisma.$transaction(async tx => {
    // Freeze legacy writers during preflight and trigger replacement. Existing
    // overlaps must be resolved explicitly; installing a trigger only guards
    // future writes and must not masquerade as a historical invariant.
    await tx.$executeRawUnsafe('LOCK TABLE "Reservation", "HotelRoom", "HotelRoomBlock" IN SHARE ROW EXCLUSIVE MODE');
    for (const statement of clashRule) await tx.$executeRawUnsafe(statement);
    // A day and a night on one room were let in by the hotel's times of that
    // moment, and changing those times never changes a stay already booked. So
    // here such a pair is a conflict only when it clashes whatever the times
    // are: the day lies wholly inside the night stay (check-in as late as the
    // next midnight, check-out as early as midnight).
    const priorConflicts = await tx.$queryRawUnsafe(`SELECT a."id" AS first_id, b."id" AS second_id
      FROM "Reservation" a JOIN "Reservation" b
        ON a."id" < b."id" AND a."businessProfileId" = b."businessProfileId"
       AND a."startDatetime" < b."endDatetime" AND a."endDatetime" > b."startDatetime"
       AND azm_stays_clash(a."startDatetime", a."endDatetime", a."dayStay", b."startDatetime", b."endDatetime", b."dayStay",
                           interval '1 day', interval '0')
       AND (a."serviceItemId" IS NULL OR b."serviceItemId" IS NULL OR a."serviceItemId" = b."serviceItemId")
       AND (a."locationId" IS NULL OR b."locationId" IS NULL OR a."locationId" = b."locationId"
            OR (a."serviceItemId" = b."serviceItemId" AND EXISTS (
              SELECT 1 FROM "HotelRoom" h WHERE h."id" = a."serviceItemId"
                AND h."businessProfileId" = a."businessProfileId")))
      WHERE a."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
        AND b."status" IN ('PENDING', 'CONFIRMED', 'CHECKED_IN') LIMIT 1`);
    if (priorConflicts.length) {
      const { first_id, second_id } = priorConflicts[0];
      throw new Error(`Existing overlapping active reservations ${first_id} / ${second_id}; reconcile them before enabling capacity authority.`);
    }
    for (const statement of ddl) await tx.$executeRawUnsafe(statement);
  }, { timeout: 120000 });
  console.log('Reservation capacity authority installed.');
}
if (require.main === module) install().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => prisma.$disconnect());
module.exports = { install };
