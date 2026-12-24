'use strict';

// What a receipt says about Azaman must be true: who we are, and only
// addresses that lead somewhere.

const said = [];
const drawn = [];
jest.mock('pdfkit', () => {
    const { EventEmitter } = require('events');
    return class FakeDocument extends EventEmitter {
        constructor() {
            super();
            this.page = { width: 595, height: 842 };
            return new Proxy(this, {
                get: (target, key, self) => {
                    if (key in target) return target[key];
                    if (key === 'text') return (value) => { said.push(String(value)); return self; };
                    if (key === 'image') return (...args) => { drawn.push(args); return self; };
                    if (key === 'end') return () => setImmediate(() => target.emit('end'));
                    if (key === 'heightOfString') return () => 12;
                    return () => self;
                },
            });
        }
    };
});

const { generateTransferReceipt, generateWithdrawalReceipt } = require('../services/receiptService');
const { SHARE_LINK_BASE } = require('../src/config/shareLinks');

const NOW = new Date('2026-12-24T10:00:00Z');

beforeEach(() => { said.length = 0; drawn.length = 0; });

test.each([
    ['transfer', () => generateTransferReceipt({
        id: 7, senderId: 1, receiverId: 2, amount: 5, amountUsdc: 5, status: 'COMPLETED', createdAt: NOW, updatedAt: NOW,
        sender: { id: 1, username: 'ama' }, receiver: { id: 2, username: 'kojo' },
    }, { id: 1, username: 'ama' })],
    ['withdrawal', () => generateWithdrawalReceipt({
        id: 9, userId: 1, amount: 5, status: 'COMPLETED', createdAt: NOW, updatedAt: NOW,
    }, { id: 1, username: 'ama' })],
])('a %s receipt describes Azaman and offers no address that leads nowhere', async (_, make) => {
    await expect(make()).resolves.toBeInstanceOf(Buffer);
    const text = said.join('\n');
    expect(text).not.toMatch(/crypto exchange/i);
    expect(text).not.toMatch(/verify/i);
    expect(drawn).toHaveLength(0);
    expect(text).toContain(SHARE_LINK_BASE);
});
