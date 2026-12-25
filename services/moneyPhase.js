// services/moneyPhase.js
// =============================================================================
// How Azaman takes part in money, one number for the server, the app and the
// portals (GET /api/config/launch-edition):
//
//   1 RECORDS   customers pay businesses directly; Azaman keeps the record
//   2 PROVIDER  a payment provider takes the payment inside Azaman
//   3 HOLDS     Azaman holds money: wallet, held payments, savings, Susu
//
// Chosen by an administrator, stored beside the launch edition. The launch
// edition says which features are shown; this says how money moves.
//
// It only ever takes a refusal away. An action still has its own switch, rights,
// identity checks and provider mode. And the choice cannot go further than the
// code: HIGHEST is the last phase this release can do. Raise it only in the
// change that makes a phase work, with its rows of the phase register done.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const PHASE = Object.freeze({ RECORDS: 1, PROVIDER: 2, HOLDS: 3 });
const HIGHEST = PHASE.RECORDS;

const isPhase = (value) => Number.isInteger(value) && value >= PHASE.RECORDS && value <= PHASE.HOLDS;

/** What a stored choice comes to in this release. Anything unclear is phase 1. */
const effectivePhase = (stored, highest = HIGHEST) => (isPhase(stored) ? Math.min(stored, highest) : PHASE.RECORDS);

/** The phase now. No row, no table or a failed read is phase 1: nothing opens by accident. */
async function moneyPhase(prisma, highest = HIGHEST) {
    if (highest === PHASE.RECORDS) return PHASE.RECORDS;
    try {
        const row = await prisma.launchEditionSetting.findUnique({ where: { id: 1 }, select: { moneyPhase: true } });
        return effectivePhase(row?.moneyPhase, highest);
    } catch (err) {
        logger.warn({ err: err.message }, '[moneyPhase] could not be read; phase 1');
        return PHASE.RECORDS;
    }
}

const phaseReached = async (prisma, first, highest = HIGHEST) => (await moneyPhase(prisma, highest)) >= first;

module.exports = { PHASE, HIGHEST, isPhase, effectivePhase, moneyPhase, phaseReached };
