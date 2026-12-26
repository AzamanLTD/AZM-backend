'use strict';

// A business notice of a kind the service does not know is dropped with a line in
// the log, and nobody at the business ever sees it.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('node:fs');
const path = require('node:path');
const { createNotification } = require('../services/bizNotificationService');

const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
const kinds = schema.match(/enum BizNotifType \{([\s\S]*?)\n\}/)[1].split('\n')
    .map((line) => line.replace(/\/\/.*/, '').trim()).filter(Boolean);

test.each(kinds)('a business keeps a notice of the kind %s', async (type) => {
    const create = jest.fn(async ({ data }) => data);
    const kept = await createNotification({ businessNotification: { create } }, { businessProfileId: 'b1', type, title: 'A title', body: 'A body' });
    expect(kept).toMatchObject({ type });
});

test('a kind the database does not know is refused', async () => {
    const create = jest.fn();
    expect(await createNotification({ businessNotification: { create } }, { businessProfileId: 'b1', type: 'NO_SUCH_KIND', title: 'A', body: 'B' })).toBeNull();
    expect(create).not.toHaveBeenCalled();
});
