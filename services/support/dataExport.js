// services/support/dataExport.js — the person's own support conversations for
// their data export: what they and Azaman wrote. Staff notes and names stay out.
'use strict';

const { referenceOf } = require('./rules');

async function supportDataOf(prisma, userId, limit) {
    const [conversations, agent] = await Promise.all([
        prisma.supportConversation.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            take: limit,
            select: {
                number: true, kind: true, topic: true, status: true, linkType: true, linkId: true, createdAt: true,
                messages: {
                    where: { from: { not: 'NOTE' } }, orderBy: { createdAt: 'asc' },
                    select: { from: true, text: true, imageUrl: true, createdAt: true },
                },
            },
        }),
        prisma.supportAgent.findUnique({
            where: { userId },
            select: { givenAt: true, shifts: { select: { day: true, startMinute: true, endMinute: true, createdAt: true } } },
        }),
    ]);
    return {
        conversations: conversations.map(({ number, ...conversation }) => ({ reference: referenceOf(number), ...conversation })),
        supportRight: agent,
    };
}

module.exports = { supportDataOf };
