'use strict';

// This migration rewrites historical payments and removes a cascading FK.
// The additive overlay must never perform that work on the owner's behalf.
async function verifyPaymentParticipants(client) {
    const { rows } = await client.query(`
        SELECT
            (SELECT count(*) FROM pg_attribute
             WHERE attrelid = '"ExternalPayment"'::regclass
               AND attname IN ('requesterId', 'addresseeId')
               AND attnotnull AND NOT attisdropped) = 2
            AND EXISTS (SELECT FROM pg_constraint
                        WHERE conrelid = '"ExternalPayment"'::regclass
                          AND conname = 'payment_participants' AND convalidated)
            AND NOT EXISTS (SELECT FROM pg_constraint
                            WHERE conrelid = '"ExternalPayment"'::regclass
                              AND confrelid = '"Friendship"'::regclass AND contype = 'f')
            AND EXISTS (SELECT FROM pg_trigger
                        WHERE tgrelid = '"ExternalPayment"'::regclass
                          AND tgname = 'payment_participants_on_insert'
                          AND tgenabled IN ('O', 'A')) AS ready
    `);
    if (rows[0]?.ready !== true) {
        throw new Error('Owner migration 20261227180000_payment_participants is missing or incomplete. Verify the migration before retrying release.');
    }
}

module.exports = { verifyPaymentParticipants };
