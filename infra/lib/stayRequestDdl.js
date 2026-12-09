// infra/lib/stayRequestDdl.js
// =============================================================================
// A hotel guest's requests (2026-12-08): HotelHousekeepingTask.guestNote, the
// guest's own words for a request (services/stayRequestService), kept apart
// from the task's description, which staff may add to. Only guestNote is
// shown back to the guest.
//
// Applied by infra/install-business-os-overlay.js, which runs in the release
// chain AND at every boot (src/boot/businessOS.js). The step reads the
// catalogue first and changes only what is missing, so on a converged
// database it takes no lock. When it does alter the table it waits at most
// LOCK_TIMEOUT for its lock and then fails the installer instead of queueing
// requests behind a long transaction.
//
// The name and type match what `prisma db push` gives the same schema (CI
// runs db push before the installers), and the migration
// 20261208140000_stay_guest_request_note.
// =============================================================================
'use strict';

const { LOCK_TIMEOUT } = require('./walkInTabDdl');

const LIMIT_LOCK_WAIT = `PERFORM set_config('lock_timeout', '${LOCK_TIMEOUT}', true);`;

const STAY_REQUEST_DDL = Object.freeze([
    `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'HotelHousekeepingTask' AND column_name = 'guestNote') THEN
      ${LIMIT_LOCK_WAIT}
      ALTER TABLE "HotelHousekeepingTask" ADD COLUMN "guestNote" VARCHAR(300);
    END IF;
  END $$;`,
]);

module.exports = { STAY_REQUEST_DDL };
