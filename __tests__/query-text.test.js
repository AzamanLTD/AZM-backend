'use strict';

const { withoutQueryValues } = require('../src/observability/queryText');

const inFile = "\nInvalid `prisma.user.findUnique()` invocation in\nC:\\app\\x.js:78:34\n\n  75 const a = 1;\n→ 78 await prisma.user.findUnique({\n       where: {\n         email: \"efua@example.com\",\n     +   id: Int\n       }\n     })\n\nUnique constraint failed on the fields: (`email`)";

test('the call, the reason and the stack stay, the values go', () => {
    const clean = 'Invalid `prisma.user.findUnique()` invocation in C:\\app\\x.js:78:34: Unique constraint failed on the fields: (`email`)';
    expect(withoutQueryValues(inFile)).toBe(clean);
    expect(withoutQueryValues(clean)).toBe(clean);
    expect(withoutQueryValues(`Error: ${inFile}\n    at a (x.js:1:2)\n    at b (y.js:3:4)`))
        .toBe(`Error: ${clean}\n    at a (x.js:1:2)\n    at b (y.js:3:4)`);
});

test('a message cut off inside the call gives no value either', () => {
    const cut = 'Invalid `prisma.user.update()` invocation:\n\n{\n  where: {\n    phoneNumber: "+233200000001",';
    expect(withoutQueryValues(cut)).toBe('Invalid `prisma.user.update()` invocation');
    expect(withoutQueryValues('Invalid `prisma.user.update()` invocation:\n\n{\n  password: "abc"')).toBe('Invalid `prisma.user.update()` invocation');
});

test('everything else is left as it is', () => {
    for (const text of ['Insufficient balance.', '', 'a\nb\n    at c (d.js:1:1)', undefined, null, 7]) expect(withoutQueryValues(text)).toBe(text);
});
