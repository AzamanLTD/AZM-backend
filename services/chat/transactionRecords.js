'use strict';

// Only server-issued record kinds belong here. Never classify a message
// using a sender-provided label, body or arbitrary metadata.
const direct = Object.freeze([
    'TRANSFER_SENT', 'TRANSFER_COMPLETED', 'TRANSFER_DECLINED',
    'TRANSFER_REQUEST', 'BILL_PAY_REQUEST', 'TICKET_LINK',
]);
const group = Object.freeze([...direct, 'FINANCE_MOMENT', 'SUSU_EVENT',
    'PAYMENT_TRANSFER', 'MONEY_REQUEST', 'ESCROW_TICKET']);
const isRecord = (message) => group.includes(message.messageType ?? message.type);

module.exports = { direct, group, isRecord };
