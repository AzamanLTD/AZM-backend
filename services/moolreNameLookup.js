'use strict';

// =============================================================================
// Whose account is this number? Asked of Moolre
// (docs.moolre.com/api/transfers/validate-name, read 24 December 2026).
//
//   POST /open/transact/validate   X-API-USER, X-API-KEY
//        { type: 1, receiver: "0…", channel: "MTN"|"TELECEL"|"AT"|"BANK",
//          currency: "GHS", accountnumber: <Azaman's own Moolre account> }
//     → { status: 1, code: "AVD01", data: "KOFI MENSAH" }
//   An account that does not exist is answered status 0 (code AVD02), some
//   times with HTTP 400. That is an answer, not a fault.
//   A bank also needs `sublistid`, its code in
//   GET  /open/transact/data?country=gha&data=banks. The validate page does not
//   mention it, so an answer for a bank counts only when it is clearly a name.
//
// ITS OWN SWITCH. Asking a name moves no money, so it does not follow
// MOOLRE_PROVIDER: it is on when the Moolre user, key and account number are
// set, unless MOOLRE_NAME_LOOKUP=OFF. The address is chosen by MOOLRE_ENV, as
// for the other Moolre services.
//
// Never logs a number or a name.
// =============================================================================

const axios = require('axios');
const logger = require('../src/config/logger');

const HOSTS = Object.freeze({ sandbox: 'https://sandbox.moolre.com', production: 'https://api.moolre.com' });
const CHANNELS = Object.freeze({ MTN: 'MTN', TELECEL: 'TELECEL', VODAFONE: 'TELECEL', AIRTELTIGO: 'AT', AT: 'AT', BANK: 'BANK' });
const TIMEOUT_MS = 12000;
const BANKS_KEPT_MS = 6 * 60 * 60 * 1000;

const setting = (name) => {
    const value = String(process.env[name] || '').trim();
    // The value .env.example ships with.
    return value && value.toLowerCase() !== 'mock' ? value : null;
};

class NameLookupUnavailable extends Error {
    constructor(reason) {
        super('The name could not be looked up right now.');
        this.name = 'NameLookupUnavailable';
        this.code = 'NAME_LOOKUP_UNAVAILABLE';
        this.reason = reason;
    }
}

/** A name a person could have: letters in it, not a message or a number. */
const nameOf = (value) => {
    if (typeof value !== 'string') return null;
    const name = value.replace(/\s+/g, ' ').trim();
    return name.length > 0 && name.length <= 120 && /\p{L}{2}/u.test(name) ? name : null;
};

class MoolreNameLookup {
    constructor({ apiUser, apiKey, accountNumber, baseUrl, http = axios } = {}) {
        this.apiUser = apiUser ?? setting('MOOLRE_API_USER');
        this.apiKey = apiKey ?? setting('MOOLRE_API_KEY');
        this.accountNumber = accountNumber ?? setting('MOOLRE_ACCOUNT_NUMBER');
        const production = ['production', 'prod'].includes(process.env.MOOLRE_ENV);
        this.baseUrl = baseUrl ?? (process.env.MOOLRE_BASE_URL || (production ? HOSTS.production : HOSTS.sandbox));
        this.http = http;
        this.banksKept = null;
    }

    /** May the lookup be used at all? */
    isOn() {
        return Boolean(this.apiUser && this.apiKey && this.accountNumber)
            && String(process.env.MOOLRE_NAME_LOOKUP || '').trim().toUpperCase() !== 'OFF';
    }

    async _ask(method, path, options) {
        let response;
        try {
            response = await this.http.request({
                method, url: `${this.baseUrl}${path}`, timeout: TIMEOUT_MS, maxRedirects: 0,
                headers: { 'Content-Type': 'application/json', 'X-API-USER': this.apiUser, 'X-API-KEY': this.apiKey },
                validateStatus: () => true, ...options,
            });
        } catch (err) {
            logger.warn({ code: err.code || err.name, path }, '[moolreNameLookup] no answer');
            throw new NameLookupUnavailable('NO_ANSWER');
        }
        // 400 can carry "no such account". Anything else that is not a success
        // (a refused key, a limit, a broken server) says nothing of the account.
        if (response.status !== 200 && response.status !== 400) {
            logger.warn({ status: response.status, path }, '[moolreNameLookup] refused');
            throw new NameLookupUnavailable(`HTTP_${response.status}`);
        }
        return response;
    }

    /**
     * The name on an account, or null when the network says there is no such
     * account. Throws NameLookupUnavailable when nobody can say.
     */
    async nameOn({ channel, receiver, bankCode = null }) {
        const wire = CHANNELS[String(channel || '').toUpperCase()];
        if (!wire) throw new NameLookupUnavailable('UNKNOWN_CHANNEL');
        const { status, data: body } = await this._ask('POST', '/open/transact/validate', {
            data: {
                type: 1, receiver: String(receiver), channel: wire, currency: 'GHS', accountnumber: this.accountNumber,
                ...(wire === 'BANK' ? { sublistid: String(bankCode || '') } : {}),
            },
        });
        const answer = body && typeof body === 'object' ? body : {};
        if (status === 200 && Number(answer.status) === 1) {
            const name = nameOf(answer.data);
            if (!name) throw new NameLookupUnavailable('UNCLEAR_ANSWER');
            return name;
        }
        // For a bank the answer may be about the request, not the account.
        if (wire === 'BANK' && answer.code !== 'AVD02') throw new NameLookupUnavailable('UNCLEAR_ANSWER');
        if (status === 400 || Number(answer.status) === 0) return null;
        throw new NameLookupUnavailable('UNCLEAR_ANSWER');
    }

    /** The banks that can be asked about: [{ code, name }]. */
    async banks(now = Date.now()) {
        if (this.banksKept && now - this.banksKept.at < BANKS_KEPT_MS) return this.banksKept.list;
        const { status, data: body } = await this._ask('GET', '/open/transact/data', { params: { country: 'gha', data: 'banks' } });
        const rows = status === 200 && Array.isArray(body?.data) ? body.data : [];
        const list = rows
            .map((row) => ({ code: String(row?.code ?? '').trim(), name: String(row?.name ?? '').replace(/\s+/g, ' ').trim() }))
            .filter((bank) => /^[0-9A-Za-z_-]{1,16}$/.test(bank.code) && bank.name);
        if (!list.length) throw new NameLookupUnavailable('NO_BANKS');
        this.banksKept = { at: now, list };
        return list;
    }
}

module.exports = { MoolreNameLookup, NameLookupUnavailable, CHANNELS };
