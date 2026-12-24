'use strict';
// =============================================================================
// When each outside service last answered us, as seen by THIS server process.
//
// The adapters report here at the point where they talk to the provider. Only
// times, counts and a masked reason are kept, in memory, since the server
// started: never a recipient, a message, a file name, a key or an amount.
// =============================================================================
const { safeError } = require('./safeError');

function createProviderActivity(now = Date.now) {
    /** @type {Map<string, any>} */
    const records = new Map();
    const since = new Date(now()).toISOString();

    function entry(name) {
        if (!records.has(name)) {
            records.set(name, { successes: 0, failures: 0, lastSuccessAt: null, lastFailureAt: null, lastError: null });
        }
        return records.get(name);
    }

    function succeeded(name) {
        const record = entry(name);
        record.successes += 1;
        record.lastSuccessAt = new Date(now()).toISOString();
    }

    function failed(name, err) {
        const record = entry(name);
        record.failures += 1;
        record.lastFailureAt = new Date(now()).toISOString();
        record.lastError = safeError(err);
    }

    /**
     * Run one provider call and note how it ended. The result and the error
     * pass through untouched. An answer of { success: false } is a failure.
     */
    async function observe(name, call) {
        try {
            const result = await call();
            if (result && result.mocked) return result; // nothing left this server
            if (result && result.success === false) failed(name, result.message || result.error || 'The provider refused the request');
            else succeeded(name);
            return result;
        } catch (err) {
            failed(name, err);
            throw err;
        }
    }

    /** What is known about one provider; null when it has not been used since the start. */
    function read(name) {
        const record = records.get(name);
        return record ? { ...record } : null;
    }

    return { since, succeeded, failed, observe, read };
}

module.exports = { ...createProviderActivity(), createProviderActivity };
