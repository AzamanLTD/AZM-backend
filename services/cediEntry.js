// services/cediEntry.js
// =============================================================================
// Cedis typed by a merchant. A merchant never sees or types USDC.
//
// Staff pay is kept in cedis, exactly as typed (`keep`), and needs no rate; the
// older USDC column beside it gets the value at today's rate for older readers,
// or nothing on a day without a rate.
//
// Repeat expense entries are still kept in USDC only, so the server converts,
// at the one rate it uses for merchant figures (merchantCediText.readRate:
// GlobalSettings.liveRetailRate, refused when the last sync is older than a
// day). No usable rate: nothing is saved, and the cedi value moves with it.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { parseCediAmount, isSent } = require('./cediAmount');
const { readRate } = require('./merchantCediText');

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

/**
 * fields: { <cedi field>: { to: <stored field>, keep: <cedi column>, label, allowZero } }
 *
 * Returns { body, entered }: the body with each cedi field replaced by its
 * stored field (an exact 8dp decimal string), and the cedi amounts that were
 * taken ("2000.00"). The routes answer with `entered`, so a client can tell a
 * server that read the cedis from an older one that ignored them.
 * null or '' clears the stored field and needs no rate.
 */
async function takeCedis(prisma, source, fields) {
    const body = { ...(source || {}) };
    const entered = {};
    for (const [cediField, { to, keep, label, allowZero = false }] of Object.entries(fields)) {
        const typed = body[cediField];
        delete body[cediField];
        // The cedi column is written from what was typed, never copied from a body.
        if (keep) delete body[keep];
        if (typed === undefined) continue;
        if (isSent(body[to])) throw refuse(400, 'TWO_CURRENCIES', `Send ${label.toLowerCase()} in cedis only.`);
        if (!isSent(typed)) {
            body[to] = null;
            if (keep) body[keep] = null;
            entered[cediField] = null;
            continue;
        }
        let cedis;
        try {
            cedis = parseCediAmount(typed, label, { allowZero });
        } catch (error) {
            throw refuse(400, error.code, error.message);
        }
        entered[cediField] = cedis;
    }
    if (Object.values(entered).some((cedis) => cedis && !cedis.isZero())) {
        const rate = await readRate(prisma);
        if (rate === null && Object.entries(entered).some(([cediField, cedis]) => cedis && !cedis.isZero() && !fields[cediField].keep)) {
            throw refuse(503, 'RATE_UNAVAILABLE', 'Amounts in cedis cannot be saved right now. Nothing was saved. Try again later.');
        }
        for (const [cediField, cedis] of Object.entries(entered)) {
            if (cedis && !cedis.isZero()) body[fields[cediField].to] = rate === null ? null : cedis.div(new Prisma.Decimal(String(rate))).toFixed(8);
        }
    }
    for (const [cediField, cedis] of Object.entries(entered)) {
        if (!cedis) continue;
        if (cedis.isZero()) body[fields[cediField].to] = '0';
        entered[cediField] = cedis.toFixed(2);
        if (fields[cediField].keep) body[fields[cediField].keep] = entered[cediField];
    }
    return { body, entered };
}

const PAY_FIELDS = Object.freeze({
    salaryGhs: { to: 'salaryAmount', keep: 'salaryAmountGhs', label: 'The salary', allowZero: true },
    hourlyRateGhs: { to: 'hourlyRate', keep: 'hourlyRateGhs', label: 'The hourly rate', allowZero: true },
});
const REPEAT_ENTRY_FIELDS = Object.freeze({ amountGhs: { to: 'amount', label: 'The amount' } });

module.exports = { takeCedis, PAY_FIELDS, REPEAT_ENTRY_FIELDS };
