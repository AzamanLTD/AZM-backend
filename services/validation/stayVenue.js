'use strict';

const { z } = require('zod');

// Private venue hire is an owner's declaration. A poster or an RSVP is
// evidence of a public event only, never proof of available hire facilities.
const types = ['WEDDING', 'CONFERENCE', 'MEETING', 'PARTY', 'POOL_PARTY', 'GATHERING', 'FUNERAL', 'OTHER'];
const stayVenue = z.discriminatedUnion('enabled', [
    z.object({ enabled: z.literal(false) }).strict(),
    z.object({
        enabled: z.literal(true),
        types: z.array(z.enum(types)).min(1).max(types.length)
            .refine((values) => new Set(values).size === values.length, 'Choose each event type only once.'),
        capacity: z.number().int().min(1).max(1000000).nullable().optional(),
    }).strict(),
]);

// Project only declared public fields. Older or malformed declarations stay hidden.
function publicStayVenue(value) {
    if (value?.enabled !== true) return null;
    const result = stayVenue.safeParse({ enabled: true, types: value.types, capacity: value.capacity });
    if (!result.success) return null;
    const { types, capacity } = result.data;
    return { enabled: true, types, ...(capacity == null ? {} : { capacity }) };
}

module.exports = { stayVenue, publicStayVenue };
