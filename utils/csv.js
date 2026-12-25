// =============================================================================
// Rows as a spreadsheet file (CSV).
//
// A spreadsheet runs a cell that begins with = + - @ as a formula. A customer
// chooses their own name and writes their own notes, so a name such as
// =HYPERLINK(...) would run on the owner's computer when they open their copy
// of the data. Words that begin that way get an apostrophe in front, which
// tells the spreadsheet it is text. Numbers are left as numbers, so -12.50
// still adds up.
// =============================================================================

const { Prisma } = require('@prisma/client');

const _isDecimal = (v) => Boolean(Prisma && Prisma.Decimal && v instanceof Prisma.Decimal);
const _NUMBER = /^[+-]?\d+(\.\d+)?$/;

function csvCell(value) {
    if (value === null || value === undefined) return '';
    let text;
    if (value instanceof Date) text = Number.isNaN(value.getTime()) ? '' : value.toISOString();
    else if (_isDecimal(value)) text = value.toFixed();
    else text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    // A leading tab or line break is skipped by the spreadsheet, so what comes
    // after it counts as the beginning.
    if (/^[\s]*[=+\-@]/.test(text) && !_NUMBER.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCSV(rows) {
    if (!rows.length) return '';
    const keys = Object.keys(rows[0]);
    return [keys.join(','), ...rows.map((row) => keys.map((k) => csvCell(row[k])).join(','))].join('\n');
}

module.exports = { toCSV, csvCell };
