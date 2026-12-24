// services/support/rules.js — the words, limits and checks of the support desk.
'use strict';

const { readLocalId } = require('../chat/sendOnce');
const { readPhoto } = require('../hotelStaffService');

const KINDS = ['PROBLEM', 'FEEDBACK'];
const TOPICS = ['PAYMENTS', 'ORDER', 'TRIP_OR_STAY', 'ACCOUNT', 'BUSINESS', 'OTHER'];
/** Support still owes an answer. */
const OWED = ['NEW', 'OPEN'];

const MAX_TEXT = 4000;
const MAX_URL = 500;

// How much one account may write.
const LIMITS = Object.freeze({ conversationsPerDay: 5, messagesPerHour: 20, messagesPerDay: 60 });

class SupportError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'SupportError';
        this.status = status;
        this.code = code;
    }
}

const invalid = (code, message) => new SupportError(400, code, message);
const notFound = () => new SupportError(404, 'CONVERSATION_NOT_FOUND', 'This conversation could not be found.');

// What people quote. The count starts at 1001.
const FIRST = 1000;
const referenceOf = (number) => `S-${FIRST + number}`;

/** The stored number behind "S-1042" or "1042"; null when it is neither. */
function numberOf(reference) {
    const match = /^\s*(?:s-?)?(\d{4,9})\s*$/i.exec(String(reference ?? ''));
    const number = match ? Number(match[1]) - FIRST : 0;
    return number > 0 ? number : null;
}

function choice(value, allowed, code, message) {
    if (!allowed.includes(value)) throw invalid(code, message);
    return value;
}

function textOf(value) {
    // PostgreSQL cannot store a NUL character.
    const text = typeof value === 'string' ? value.replace(/\0/g, '').trim() : '';
    if (!text) throw invalid('TEXT_REQUIRED', 'Write a message first.');
    if (text.length > MAX_TEXT) throw invalid('TEXT_TOO_LONG', `A message can be at most ${MAX_TEXT} characters.`);
    return text;
}

/** Only a picture uploaded to Azaman, so opening it tells no one else. */
function imageOf(value) {
    let url = null;
    try {
        url = readPhoto(value);
    } catch (_) {
        throw invalid('INVALID_IMAGE', 'This picture could not be used. Choose it again.');
    }
    if (url && url.length > MAX_URL) throw invalid('INVALID_IMAGE', 'This picture could not be used. Choose it again.');
    return url;
}

/** The client's id for this message, which is what stops it being kept twice. */
function sendOnceIdOf(value) {
    const { ok, localId } = readLocalId(value);
    if (!ok || !localId) throw invalid('INVALID_SEND_ID', 'sendOnceId must be text of at most 100 characters.');
    return localId;
}

module.exports = {
    KINDS, TOPICS, OWED, LIMITS, SupportError, invalid, notFound,
    referenceOf, numberOf, choice, textOf, imageOf, sendOnceIdOf,
};
