// A transaction the database refused because another one got there first is
// tried again, however Prisma words it (utils/transactionConflict.js).
const { isTransactionConflict } = require('../utils/transactionConflict');

test.each([
    ['Prisma says so', { code: 'P2034' }, true],
    ['a raw row lock lost to another writer', { code: 'P2010', meta: { code: '40001' }, message: 'Raw query failed.' }, true],
    ['a raw row lock in a deadlock', { code: 'P2010', meta: { code: '40P01' } }, true],
    ['the code only in the words', { code: 'P2010', message: 'Raw query failed. Code: `40001`. Message: `could not serialize access`' }, true],
    ['a raw statement that is wrong', { code: 'P2010', meta: { code: '42P01' }, message: 'relation 140001 does not exist' }, false],
    ['a unique rule', { code: 'P2002' }, false],
    ['the words alone, from something else', { message: '40001' }, false],
    ['nothing', null, false],
])('%s', (_name, error, answer) => {
    expect(isTransactionConflict(error)).toBe(answer);
});
