'use strict';

// This module records claims and acknowledgements only. The caller resolves
// identities, destination versions and private proof assets from server data.
// Persist each result conditionally against its previous version.
const { normalizeAmount, parseAmountToPesewas } = require('./paymentRequestService');

// Allows for a phone clock that runs slightly ahead of the server.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

function required(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(field);
    return value.trim();
}

function begin({ id, payer, recipient, amount, description, destination }, actor) {
    id = required(id, 'record');
    payer = required(payer, 'payer');
    recipient = required(recipient, 'recipient');
    if (payer === recipient || ![payer, recipient].includes(actor)) throw new Error('participants');
    if (!destination || destination.owner !== recipient || destination.active !== true) {
        throw new Error('Ask the recipient to add receiving details.');
    }
    return {
        id, payer, recipient, createdBy: actor,
        kind: actor === payer ? 'SEND' : 'REQUEST',
        currency: 'GHS', amount: normalizeAmount(amount),
        description: required(description, 'description'),
        destinationVersion: required(destination.versionId, 'destination version'),
        status: 'AWAITING_PROOF', version: 1,
    };
}

function report(record, actor, version, evidence, asset) {
    if (record.status !== 'AWAITING_PROOF' || record.version !== version ||
        record.payer !== actor) throw new Error('report not permitted');
    if (!asset || asset.owner !== actor || asset.recordId !== record.id ||
        asset.ready !== true) throw new Error('private proof required');
    const proof = {
        assetId: required(asset.id, 'proof'),
        reference: required(evidence.reference, 'reference'),
        sender: required(evidence.sender, 'sender'),
        paidAt: required(evidence.paidAt, 'payment time'),
        amount: normalizeAmount(evidence.amount),
    };
    // A receipt reports a payment that already happened.
    const paidAt = Date.parse(proof.paidAt);
    if (!Number.isFinite(paidAt) || paidAt > Date.now() + CLOCK_SKEW_MS) throw new Error('payment time');
    return { ...record, proof, status: 'AWAITING_RECIPIENT', version: version + 1 };
}

function review(record, actor, version, decision) {
    if (record.status !== 'AWAITING_RECIPIENT' || record.version !== version ||
        record.recipient !== actor || !record.proof) throw new Error('review not permitted');
    const result = { ...record, reviewedBy: actor, version: version + 1 };
    if (decision.type === 'CONFIRM') {
        const received = normalizeAmount(decision.received);
        if (record.amount !== received || record.proof.amount !== received) {
            throw new Error('amount mismatch');
        }
        return { ...result, status: 'RECIPIENT_CONFIRMED', received };
    }
    if (decision.type !== 'DISPUTE') throw new Error('invalid decision');
    const reason = required(decision.reason, 'reason');
    if (!['NOT_RECEIVED', 'LESS', 'MORE', 'OTHER'].includes(reason)) throw new Error('reason');
    const dispute = { reason };
    if (reason === 'OTHER') dispute.note = required(decision.note, 'explanation');
    if (reason === 'LESS' || reason === 'MORE') {
        const delta = parseAmountToPesewas(decision.received) - parseAmountToPesewas(record.amount);
        if (reason === 'LESS' ? delta >= 0n : delta <= 0n) throw new Error('dispute amount');
        dispute.received = normalizeAmount(decision.received);
    }
    return { ...result, status: 'DISPUTED', dispute };
}

module.exports = { begin, report, review };
