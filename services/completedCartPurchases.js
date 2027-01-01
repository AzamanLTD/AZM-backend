'use strict';

const { TILL_ORDER_REF_PREFIX } = require('../src/lib/tillOrder');

// A historic till sale can name the cashier as the customer. Never award
// purchase history for ringing up somebody else's order. Keep the amount
// comparison in PostgreSQL so even one pesewa of shortfall matters.
module.exports = async function completedCartPurchases(db, { businessProfileId, customerId }) {
    const [row] = await db.$queryRaw`
        SELECT count(*)::int AS purchases
          FROM "BusinessOrder" o
         WHERE o."businessProfileId" = ${businessProfileId}
           AND o."customerId" = ${customerId}
           AND o."orderRef" NOT LIKE ${TILL_ORDER_REF_PREFIX + '%'}
           AND o.currency = 'GHS' AND o."amountGhs" > 0
           AND o.status = 'COMPLETED' AND o."completedAt" IS NOT NULL
           AND (
              (o."paymentMode" = 'DIRECT' AND o."shopStage" = 'HANDED_OVER' AND o."escrowId" IS NULL)
              OR (
                (o."paymentMode" = 'ESCROW' OR o."paymentMode" IS NULL)
                AND EXISTS (
                    SELECT 1 FROM "SmartEscrow" e
                     WHERE e.id = o."escrowId" AND e."payerId" = o."customerId"
                       AND e.status = 'SETTLED' AND e.currency = 'GHS'
                       AND e."amountGhs" >= o."amountGhs"
                )
              )
           )`;
    return row.purchases;
};
