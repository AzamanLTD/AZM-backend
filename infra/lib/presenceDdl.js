// infra/lib/presenceDdl.js
// =============================================================================
// Presence (2026-12-07).
//
// "You're at <venue>": the app proves it is near a business location and the
// server opens a short presence session there. This installs:
//
//   • GlobalSettings."presenceEnabled" BOOLEAN NOT NULL DEFAULT false — the
//     rollout switch. Every existing database starts with presence OFF.
//   • PresenceBeacon     — beacons registered to a business location.
//   • PresenceChallenge  — one-time challenges (only the nonce's SHA-256).
//   • PresenceSession    — a person at a location for a while.
//   • PresencePreference — a person's presence choices and consent.
//   • PresenceEvent      — what the app reports about discovery.
//
// plus two rules Prisma cannot express:
//
//   • PresenceBeacon_live_beaconKey_key: a live beacon key (retiredAt NULL)
//     is unique across the platform, so one beacon can never place a person
//     at two businesses. A retired key may be registered again.
//   • ck_presencebeacon_frame: an IBEACON row carries a UUID and major/minor
//     in 0..65535 and no Eddystone ids; an EDDYSTONE_UID row carries a
//     namespace and an instance and no iBeacon ids.
//   • ck_presencesession_role / ck_presencesession_method: the only values the
//     server writes.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). Every step reads the
// catalogue first and changes only what is missing, so on a converged
// database these statements take no lock on any table; a step that does alter
// a table waits at most LOCK_TIMEOUT for its lock. The new tables are empty
// when their foreign keys are added, so validating them is instant.
//
// Names match what `prisma db push` gives the same schema, so the two paths
// converge. Same DDL as prisma/migrations/20261207200000_presence.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const columnMissing = (table, column) => `NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = '${table}' AND column_name = '${column}')`;

const relationMissing = (name) =>
    `to_regclass(quote_ident(current_schema()) || '."${name}"') IS NULL`;

const constraintMissing = (table, name) => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.conname = '${name}')`;

const createTable = (name, body) => `DO $$ BEGIN
    IF ${relationMissing(name)} THEN
      CREATE TABLE "${name}" (
${body}
      );
    END IF;
  END $$;`;

const createIndex = (name, sql) => `DO $$ BEGIN
    IF ${relationMissing(name)} THEN
      ${LIMIT_LOCK_WAIT}
      ${sql};
    END IF;
  END $$;`;

const addConstraint = (table, name, sql) => `DO $$ BEGIN
    IF ${constraintMissing(table, name)} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${sql};
    END IF;
  END $$;`;

const PRESENCE_DDL = Object.freeze([
    // ── The switch ──────────────────────────────────────────────────────────
    `DO $$ BEGIN
    IF ${columnMissing('GlobalSettings', 'presenceEnabled')} THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "GlobalSettings" ADD COLUMN "presenceEnabled" BOOLEAN NOT NULL DEFAULT false;
    END IF;
  END $$;`,

    // ── Tables ──────────────────────────────────────────────────────────────
    createTable('PresenceBeacon', `        "id" TEXT NOT NULL,
        "businessProfileId" TEXT NOT NULL,
        "locationId" TEXT NOT NULL,
        "label" VARCHAR(80) NOT NULL,
        "frameType" VARCHAR(16) NOT NULL,
        "beaconKey" VARCHAR(80) NOT NULL,
        "ibeaconUuid" VARCHAR(32),
        "major" INTEGER,
        "minor" INTEGER,
        "eddystoneNamespace" VARCHAR(20),
        "eddystoneInstance" VARCHAR(12),
        "zone" VARCHAR(60),
        "floor" VARCHAR(20),
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "lastSeenAt" TIMESTAMP(3),
        "retiredAt" TIMESTAMP(3),
        "rotatedFromId" VARCHAR(36),
        "createdById" INTEGER,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "PresenceBeacon_pkey" PRIMARY KEY ("id")`),
    createTable('PresenceChallenge', `        "id" TEXT NOT NULL,
        "userId" INTEGER NOT NULL,
        "nonceHash" VARCHAR(64) NOT NULL,
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "consumedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PresenceChallenge_pkey" PRIMARY KEY ("id")`),
    createTable('PresenceSession', `        "id" TEXT NOT NULL,
        "userId" INTEGER NOT NULL,
        "businessProfileId" TEXT NOT NULL,
        "locationId" TEXT NOT NULL,
        "role" VARCHAR(16) NOT NULL,
        "method" VARCHAR(16) NOT NULL,
        "signal" VARCHAR(20) NOT NULL,
        "beaconId" VARCHAR(36),
        "employeeId" VARCHAR(36),
        "tokenHash" VARCHAR(64),
        "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "endedAt" TIMESTAMP(3),
        CONSTRAINT "PresenceSession_pkey" PRIMARY KEY ("id")`),
    createTable('PresencePreference', `        "userId" INTEGER NOT NULL,
        "nearbyDiscovery" BOOLEAN NOT NULL DEFAULT false,
        "notifications" BOOLEAN NOT NULL DEFAULT false,
        "personalisation" BOOLEAN NOT NULL DEFAULT false,
        "shareWithVenue" BOOLEAN NOT NULL DEFAULT false,
        "consentVersion" INTEGER NOT NULL DEFAULT 0,
        "consentedAt" TIMESTAMP(3),
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "PresencePreference_pkey" PRIMARY KEY ("userId")`),
    createTable('PresenceEvent', `        "id" TEXT NOT NULL,
        "userId" INTEGER NOT NULL,
        "eventType" VARCHAR(40) NOT NULL,
        "locationId" VARCHAR(36),
        "occurredAt" TIMESTAMP(3) NOT NULL,
        "dedupeKey" VARCHAR(160) NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PresenceEvent_pkey" PRIMARY KEY ("id")`),

    // ── Indexes (Prisma's names) ────────────────────────────────────────────
    createIndex('PresenceBeacon_businessProfileId_locationId_idx',
        'CREATE INDEX "PresenceBeacon_businessProfileId_locationId_idx" ON "PresenceBeacon"("businessProfileId", "locationId")'),
    createIndex('PresenceBeacon_beaconKey_idx',
        'CREATE INDEX "PresenceBeacon_beaconKey_idx" ON "PresenceBeacon"("beaconKey")'),
    createIndex('PresenceChallenge_userId_createdAt_idx',
        'CREATE INDEX "PresenceChallenge_userId_createdAt_idx" ON "PresenceChallenge"("userId", "createdAt")'),
    createIndex('PresenceSession_userId_endedAt_idx',
        'CREATE INDEX "PresenceSession_userId_endedAt_idx" ON "PresenceSession"("userId", "endedAt")'),
    createIndex('PresenceSession_businessProfileId_locationId_expiresAt_idx',
        'CREATE INDEX "PresenceSession_businessProfileId_locationId_expiresAt_idx" ON "PresenceSession"("businessProfileId", "locationId", "expiresAt")'),
    createIndex('PresenceEvent_locationId_occurredAt_idx',
        'CREATE INDEX "PresenceEvent_locationId_occurredAt_idx" ON "PresenceEvent"("locationId", "occurredAt")'),
    createIndex('PresenceEvent_userId_dedupeKey_key',
        'CREATE UNIQUE INDEX "PresenceEvent_userId_dedupeKey_key" ON "PresenceEvent"("userId", "dedupeKey")'),

    // ── Rules Prisma cannot express ─────────────────────────────────────────
    createIndex('PresenceBeacon_live_beaconKey_key',
        'CREATE UNIQUE INDEX "PresenceBeacon_live_beaconKey_key" ON "PresenceBeacon"("beaconKey") WHERE "retiredAt" IS NULL'),
    addConstraint('PresenceBeacon', 'ck_presencebeacon_frame', `CHECK (
        ("frameType" = 'IBEACON'
          AND "ibeaconUuid" IS NOT NULL AND "major" IS NOT NULL AND "minor" IS NOT NULL
          AND "ibeaconUuid" ~ '^[0-9a-f]{32}$'
          AND "major" BETWEEN 0 AND 65535 AND "minor" BETWEEN 0 AND 65535
          AND "eddystoneNamespace" IS NULL AND "eddystoneInstance" IS NULL)
        OR ("frameType" = 'EDDYSTONE_UID'
          AND "eddystoneNamespace" IS NOT NULL AND "eddystoneInstance" IS NOT NULL
          AND "eddystoneNamespace" ~ '^[0-9a-f]{20}$' AND "eddystoneInstance" ~ '^[0-9a-f]{12}$'
          AND "ibeaconUuid" IS NULL AND "major" IS NULL AND "minor" IS NULL)
      )`),
    addConstraint('PresenceSession', 'ck_presencesession_role', `CHECK ("role" IN ('CUSTOMER', 'STAFF'))`),
    addConstraint('PresenceSession', 'ck_presencesession_method', `CHECK ("method" IN ('BEACON', 'VENUE_SIGNAL', 'GPS'))`),

    // ── Foreign keys (Prisma's names and actions) ───────────────────────────
    addConstraint('PresenceBeacon', 'PresenceBeacon_businessProfileId_fkey',
        'FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceBeacon', 'PresenceBeacon_locationId_fkey',
        'FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceChallenge', 'PresenceChallenge_userId_fkey',
        'FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceSession', 'PresenceSession_userId_fkey',
        'FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceSession', 'PresenceSession_businessProfileId_fkey',
        'FOREIGN KEY ("businessProfileId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceSession', 'PresenceSession_locationId_fkey',
        'FOREIGN KEY ("locationId") REFERENCES "BusinessLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresencePreference', 'PresencePreference_userId_fkey',
        'FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
    addConstraint('PresenceEvent', 'PresenceEvent_userId_fkey',
        'FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE'),
]);

module.exports = { PRESENCE_DDL };
