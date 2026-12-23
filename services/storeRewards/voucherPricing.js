// services/storeRewards/voucherPricing.js
// =============================================================================
// What a voucher takes off an order, worked out in whole pesewas from the
// server's own records. One function for the quote and for applying it at
// checkout, so the two can never disagree.
//
//   - The discount is capped by the voucher's face value as it was granted and
//     by the platform maximum as it stands today; a percentage is held to
//     today's platform percentage.
//   - It never exceeds the order's cedi total, and it never takes the total
//     below MIN_PAYABLE_PESEWAS: a cedi escrow cannot hold nothing, and an
//     order that is free is not an order the escrow can carry.
//   - A percentage rounds DOWN to the pesewa (the customer never gets a
//     pesewa the rule did not give). Nothing here ever rounds up.
// =============================================================================
'use strict';

const engine = require('./engine');

/** The least a customer must still pay once a voucher is applied: GHS 1.00. */
const MIN_PAYABLE_PESEWAS = 100;

/**
 * @param reward        the StoreReward row
 * @param grant         the StoreRewardGrant row (faceValueCedi)
 * @param limits        platform limits (maxRewardValueCedi, maxPercentOff)
 * @param totalPesewas  the order's cedi total in pesewas (null when unknown)
 * @returns { off, applicable, reason } off is pesewas, or null when it cannot be worked out here
 */
function priceVoucher({ reward, grant, limits, totalPesewas }) {
    const caps = [engine.toPesewas(String(grant.faceValueCedi)), engine.toPesewas(limits.maxRewardValueCedi)].filter((v) => v !== null);
    const maxOff = caps.length ? Math.min(...caps) : null;
    const percent = reward.percentOff === null || reward.percentOff === undefined ? null
        : Math.min(Number(reward.percentOff), Number(limits.maxPercentOff));
    let off = engine.discountFor({ ...reward, percentOff: percent }, totalPesewas, maxOff);
    if (off === null) return { off: null, applicable: false, reason: 'AT_THE_TILL' }; // a free item or similar: the till works it out
    if (off === 0) return { off: 0, applicable: false, reason: 'BELOW_MINIMUM' };
    off = Math.min(off, totalPesewas - MIN_PAYABLE_PESEWAS);
    if (off <= 0) return { off: 0, applicable: false, reason: 'ORDER_TOO_SMALL' };
    return { off, applicable: true, reason: null };
}

module.exports = { priceVoucher, MIN_PAYABLE_PESEWAS };
