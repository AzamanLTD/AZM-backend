// utils/transactionConflict.js
// Did the database refuse a transaction because another one got there first?
//
// Prisma says so itself with P2034. A raw statement inside the transaction (a
// SELECT ... FOR UPDATE that takes a row lock) is reported differently: the code
// is P2010 and the database's own code is in `meta.code` or in the message.
// 40001 is a serialization failure and 40P01 a deadlock. In every case nothing
// was written, and running the whole transaction again is the right answer.
'use strict';

const isTransactionConflict = (error) => {
    if (!error) return false;
    if (error.code === 'P2034') return true;
    if (error.code !== 'P2010') return false;
    const said = error.meta?.code || '';
    return said === '40001' || said === '40P01' || /\b(40001|40P01)\b/.test(String(error.message || ''));
};

module.exports = { isTransactionConflict };
