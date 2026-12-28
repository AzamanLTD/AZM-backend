'use strict';

// Legacy sales may carry the network name instead of the channel. Unknown
// labels must never be reported as mobile money or exposed verbatim.
const mobile = new Set(['MOMO', 'MOBILE_MONEY', 'MTN', 'MTN_MOMO', 'TELECEL',
    'VODAFONE', 'AIRTELTIGO', 'AIRTEL_TIGO', 'AT']);

function methodOf(row) {
    const value = row.metadata?.paymentMethod;
    const how = typeof value === 'string' ? value.trim().toUpperCase().replace(/[- ]+/g, '_') : '';
    if (row.sourceType === 'DINE_IN_CASH' || how === 'CASH') return 'CASH';
    if (how === 'BANK' || how === 'BANK_TRANSFER') return 'BANK';
    if (how === 'CARD') return 'CARD';
    if (how.startsWith('AZAMAN')) return 'AZAMAN';
    return mobile.has(how) ? 'MOMO' : 'OTHER';
}

module.exports = { methodOf };
