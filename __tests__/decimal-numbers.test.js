// An amount goes out as a number, and into a raw query as its exact text. The
// live server did the first to both, and every raw query with an amount failed.
'use strict';

require('../src/config/decimalNumbers');
const { Prisma } = require('@prisma/client');

const amount = new Prisma.Decimal('1234567890.12345678');

test('an answer carries plain numbers, at any depth', () => {
    expect(JSON.stringify({ a: new Prisma.Decimal('62.50'), b: [new Prisma.Decimal('0')], c: { d: new Prisma.Decimal('1.1') } }))
        .toBe('{"a":62.5,"b":[0],"c":{"d":1.1}}');
    expect(JSON.stringify(new Prisma.Decimal('7'))).toBe('7');
});

test('a raw query is given the exact text', () => {
    // How @prisma/client writes a value of $queryRaw: value.toJSON().
    expect(amount.toJSON()).toBe('1234567890.12345678');
});
