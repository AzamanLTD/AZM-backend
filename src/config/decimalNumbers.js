// src/config/decimalNumbers.js
// =============================================================================
// How an exact amount (Prisma.Decimal) is written out, for the whole process.
//
// Answers carry amounts as plain numbers: that is what the app and the portals
// have always read. JSON.stringify asks for them by calling toJSON(key).
//
// Prisma asks too, with no key, when an amount is a value in $queryRaw or
// $executeRaw. It must get the exact text it gave before this file: with a
// number it refuses the whole query ("Could not convert from JSON decimal value").
//
// Tests load this as well (jest.setup.js), so that they see what the live
// server does.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const exact = Prisma.Decimal.prototype.toJSON;

if (!exact.writesNumbers) {
    const toJSON = function toJSON(...key) {
        return key.length ? Number(this.toString()) : exact.call(this);
    };
    toJSON.writesNumbers = true;
    Prisma.Decimal.prototype.toJSON = toJSON;
    Prisma.Decimal.prototype.valueOf = function valueOf() {
        return Number(this.toString());
    };
}
