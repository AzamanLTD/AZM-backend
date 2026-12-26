/**
 * @jest-environment node
 *
 * Every door of the server, knocked on. The doors are read from the server's
 * own routes, so a route added tomorrow is knocked on tomorrow.
 *
 *   signed out   a door refuses, or it stands in helpers/openDoors.json. To
 *                open one on purpose, add its line there: it is then seen in
 *                the review. A door that is gone or now refuses must leave
 *                the list too.
 *   signed in    numbers and words that belong to nothing never break a door:
 *                it says what is wrong, or that a service is not set up (503).
 */
jest.mock('../src/config/logger', () => {
    const quiet = { info() {}, warn() {}, error() {}, debug() {}, child: () => quiet };
    return quiet;
});
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const { openEveryDoor, fill } = require('./helpers/everyDoor');
const OPEN = require('./helpers/openDoors.json');

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
jest.setTimeout(420000);

/** What ends the sign-in it is asked with; those have tests of their own. */
const ENDS_IT = /logout|revoke|sign-out|deletion-request/;
const NOTHING = '00000000-0000-4000-8000-000000000000';
const WORDS = {
    amount: 1, amountGhs: 1, quantity: 1, name: 'x', title: 'x', reason: 'a good reason', message: 'x', text: 'x',
    status: 'x', type: 'x', items: [], permissions: [], date: '2027-01-01', id: NOTHING, userId: 2147483000,
};

suite('every door of the server', () => {
    let db;
    let house;
    beforeAll(async () => {
        process.env.JWT_SECRET ||= 'every-door';
        db = new PrismaClient();
        house = await openEveryDoor(db);
    });
    afterAll(async () => {
        await house?.close();
        await db?.$disconnect();
    });

    test('there are doors to knock on', () => {
        expect(house.doors.length).toBeGreaterThan(1400);
    });

    test('signed out, only the doors on the list answer', async () => {
        const answered = [];
        for (const { method, path } of house.doors) {
            const { status } = await house.knock(method, fill(path, '1'), { body: method === 'GET' ? undefined : {} });
            if (status !== 401 && status !== 403) answered.push(`${method} ${path}`);
        }
        if (process.env.OPEN_DOORS_OUT) require('node:fs').writeFileSync(process.env.OPEN_DOORS_OUT, JSON.stringify(answered.sort(), null, 2));
        expect(answered.sort()).toEqual([...OPEN].sort());
    });

    test('signed in, no door breaks on a number or a word that belongs to nothing', async () => {
        const person = await db.user.create({ data: { username: `door_${Date.now()}`, email: `door-${Date.now()}@example.com`, password: 'x' } });
        const token = jwt.sign({ id: person.id, username: person.username, role: person.role, tokenVersion: person.tokenVersion }, process.env.JWT_SECRET);
        const broke = [];
        try {
            for (const { method, path } of house.doors) {
                if (ENDS_IT.test(path) || (method === 'DELETE' && /\/users\/(me)?$/.test(path))) continue;
                for (const value of path.includes(':') ? [NOTHING, '2147483000', 'x'] : ['']) {
                    const { status, body } = await house.knock(method, fill(path, value), { token, body: method === 'GET' ? undefined : WORDS });
                    if (status === 0 || (status >= 500 && status !== 503)) broke.push(`${status} ${method} ${path} (${value}) ${body.slice(0, 120)}`);
                }
            }
        } finally {
            await db.user.delete({ where: { id: person.id } }).catch(() => {});
        }
        expect(broke).toEqual([]);
    });
});
