'use strict';

const express = require('express');
const request = require('supertest');
const guard = require('../middleware/phaseOnePayments');
const app = express();
app.use(express.json());
app.use('/api', guard);
app.use((req, res) => res.sendStatus(204));

test.each([
    '/savings/goals/1/deposit', '/savings/goals/1/withdraw', '/shared-vaults/2/deposit',
    '/cross-border-susu/contribute', '/cross-border-susu/payout', '/azm-stake/create',
    '/azm-stake/unstake', '/azm-auction/bid', '/susu/groups/2/contract',
    '/wallet/internal-transfer', '/deposit/fiat/initiate/moolre', '/withdraw/ghs',
    '/escrow/fund', '/shared-bills/dine-in/one/pay-rest', '/dine-in/tabs/one/pay',
    '/business/invoices/one/pay', '/business-os/payroll/disburse',
    '/conversations/chat/messages/m/accept-money', '/smart-routes/one/run-now',
    '/p2p/complete', '/storefront/shop/checkout', '/storefront/shop/order',
])('phase one rejects legacy execution at %s', async path => {
    const result = await request(app).post('/api' + path).send({}).expect(403);
    expect(result.body.code).toBe('EXTERNAL_PAYMENT_REQUIRED');
});

test('only an explicitly cedi direct cart continues', async () => {
    const cart = () => request(app).post('/api/storefront/shop/checkout');
    await cart().send({ currency: 'GHS', paymentMode: 'ESCROW' }).expect(403);
    await cart().send({ currency: 'USDC', paymentMode: 'DIRECT' }).expect(403);
    await cart().send({ currency: 'GHS', paymentMode: 'DIRECT' }).expect(204);
});

test('preserves ordinary chat, record writes, history, dispute and reconciliation', async () => {
    const message = () => request(app).post('/api/conversations/c/messages');
    await message().send({ type: 'TEXT', text: 'Hi' }).expect(204);
    for (const type of ['MONEY_SEND', 'MONEY_REQUEST', 'ESCROW_TICKET']) {
        await message().send({ type }).expect(403);
    }
    await request(app).get('/api/wallet/withdraw').expect(204);
    for (const path of ['/external-payments', '/external-payments/abc/proof', '/escrow/dispute',
        '/deposit/fiat/webhook/moolre', '/smart-routes/one/pause']) {
        await request(app).post('/api' + path).expect(204);
    }
});

test.each(['/marketplace/business/one/reservations', '/marketplace/transit/trips/one/book'])(
    'allows only an unfunded booking at %s', async path => {
        await request(app).post('/api' + path).send({ payWith: 'WALLET' }).expect(403);
        await request(app).post('/api' + path).send({}).expect(204);
    });

test('the counter cannot reserve a seat for wallet payment even when the body names no wallet', async () => {
    const result = await request(app).post('/api/business-os/transit/counter/wallet-holds')
        .send({ tripId: 'one', seatIds: ['1A'], azamanId: 'AZM-1' }).expect(403);
    expect(result.body).toMatchObject({ success: false, code: 'EXTERNAL_PAYMENT_REQUIRED' });
});

test('cash counter holds, release, sales and ticket lookup still reach their own checks', async () => {
    const counter = '/api/business-os/transit/counter';
    await request(app).post(counter + '/holds').send({ tripId: 'one', seatIds: ['1A'] }).expect(204);
    await request(app).delete(counter + '/holds/one').expect(204);
    await request(app).post(counter + '/sales').send({ tripId: 'one', seatIds: ['1A'] }).expect(204);
    await request(app).get(counter + '/sales/one/ticket').expect(204);
});

test('chat does not accept a multipart transfer', async () => {
    await request(app).post('/api/conversations/c/messages').field('type', 'MONEY_SEND').expect(403);
});

// Adding a money-limited route must explicitly decide whether it moves
// funds or merely accounts for a purchase made outside the app.
const inventory = require('../src/routes/index');
const cashAndHandover = new Set([
    '/pos/order', '/pos/cash-sale', '/pos/cash-close-tab', '/hotel/stays/:reservationId/settle-cash',
    '/shop/orders/handover', '/shop/orders/:orderId/handover',
    // Gives back what Azaman still holds from earlier, and notes what the operator
    // owes the passengers who paid it directly. It takes money from no customer.
    '/transit/trips/:id/cancel',
]);
test('phase one lets an operator cancel a trip', async () => {
    await request(app).post('/api/business-os/transit/trips/one/cancel').send({}).expect(204);
});
for (const [prefix, routes] of [
    ['business-os', inventory.BUSINESS_OS_MONEY_ROUTES],
    ['business', inventory.BUSINESS_MONEY_ROUTES],
    ['dine-in', inventory.DINE_IN_MONEY_ROUTES],
    ['shared-bills', inventory.SHARED_BILL_MONEY_ROUTES],
]) {
    for (const [method, path] of routes) {
        if (prefix === 'business-os' && cashAndHandover.has(path)) continue;
        test('phase one refuses ' + method + ' ' + prefix + path, async () => {
            const url = '/api/' + prefix + path.replace(/:\w+/g, 'one');
            await request(app)[method](url).send({}).expect(403);
        });
    }
}
