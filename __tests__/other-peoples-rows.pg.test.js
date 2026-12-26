/**
 * @jest-environment node
 *
 * What somebody can read and change of another person, through every door.
 *
 * One person owns one row of everything, each text in it marked
 * (helpers/oneOfEverything.js). A stranger who owns a business of their own
 * then knocks on every door with that person's numbers, in the address and in
 * what is sent. Only the doors in helpers/shownToOthers.json may show
 * something of theirs, and no door changes it.
 *
 * It writes its rows with the database's own checks off, so it runs only on a
 * database made for it:
 *
 *   createdb azm_doors --template azm_ci
 *   DOORS_DATABASE_URL=postgresql://…/azm_doors RIVAL=RETAIL npx jest other-peoples-rows
 *
 * RIVAL is the category of the stranger's business; run it once for each.
 * RIVAL=STAFF: the stranger works in that person's business, without one right.
 * What an employee may see all the same is in helpers/shownToStaff.json.
 */
jest.mock('../src/config/logger', () => {
    const quiet = { info() {}, warn() {}, error() {}, debug() {}, child: () => quiet };
    return quiet;
});
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const suite = process.env.DOORS_DATABASE_URL ? describe : describe.skip;
const ENDS_IT = /logout|DELETE \/api\/users|account-deletion|users\/delete|revoke-all|sign-out/;
/** Kept beside the act itself: who came, and what was done. */
const ITS_OWN = new Set(['AccountEvent', 'AuditLog', 'User', 'AttemptLimit']);

suite('another person’s rows', () => {
    test('are shown only where they are public, and changed nowhere', async () => {
        const jwt = require('jsonwebtoken');
        const { PrismaClient } = require('@prisma/client');
        const { openEveryDoor, fill } = require('./helpers/everyDoor');
        const { oneOfEverything } = require('./helpers/oneOfEverything');
        const works = process.env.RIVAL === 'STAFF';
        const shown = new Set([...require('./helpers/shownToOthers.json'), ...(works ? require('./helpers/shownToStaff.json') : [])]);
        process.env.JWT_SECRET ||= 'other-peoples-rows';
        const db = new PrismaClient({ datasources: { db: { url: process.env.DOORS_DATABASE_URL } } });
        expect((await db.$queryRaw`SELECT current_database() AS name`)[0].name).toMatch(/doors/);

        const { NUMBER, ID, picture, putBack, columnsIn, failed } = await oneOfEverything(db, { wish: ['ACTIVE', 'COMPLETED', 'OPEN', 'PENDING'] });
        expect(failed).toEqual([]);
        const house = await openEveryDoor(db);
        const stranger = await db.user.create({ data: { username: 'doorstranger', email: 'door-stranger@example.com', password: 'x', kycStatus: 'VERIFIED' } });
        if (works) await db.businessEmployee.create({ data: { businessProfileId: ID, userId: stranger.id, role: 'STAFF', status: 'ACTIVE', permissions: [] } });
        else await db.businessProfile.create({ data: { userId: stranger.id, bizId: 'BIZ-RIVAL', businessName: 'Rival', category: process.env.RIVAL || 'RETAIL', isVerified: true, kybStatus: 'VERIFIED' } });
        const signIn = async () => {
            const { tokenVersion, role } = await db.user.findUniqueOrThrow({ where: { id: stranger.id } });
            return jwt.sign({ id: stranger.id, username: stranger.username, role, tokenVersion }, process.env.JWT_SECRET);
        };
        const named = Object.fromEntries([
            ...['id', 'userId', 'friendId', 'addresseeId', 'receiverId', 'recipientId', 'employeeId', 'storyId', 'groupId'].map((key) => [key, NUMBER]),
            ...['orderId', 'invoiceId', 'businessId', 'businessProfileId', 'productId', 'tabId', 'tableId', 'reservationId', 'bookingId', 'tripId', 'roomId', 'friendshipId', 'messageId'].map((key) => [key, ID]),
        ]);
        const body = {
            ...named, amount: 1, amountGhs: 1, quantity: 1, name: 'x', title: 'x', reason: 'a good reason', message: 'x', content: 'x', text: 'x', note: 'x',
            status: 'CANCELLED', type: 'x', emoji: '👍', enabled: true, items: [], permissions: [], role: 'STAFF', rating: 5, comment: 'x', date: '2027-01-01', pin: '1234', currency: 'GHS',
        };
        const asked = `?${new URLSearchParams({ businessProfileId: ID, businessId: ID, bizId: ID, userId: NUMBER, orderId: ID, q: 'zq' })}`;

        const wrong = [];
        let token = await signIn();
        let before = await picture();
        for (const { method, path } of house.doors) {
            const door = `${method} ${path}`;
            if (ENDS_IT.test(door)) continue;
            for (const address of path.includes(':') ? [fill(path, ID), fill(path, String(NUMBER))] : [path]) {
                const get = method === 'GET';
                const send = () => house.knock(method, address + (get ? asked : ''), { token, body: get ? undefined : body, headers: works ? { 'x-azaman-business': ID } : {} });
                let answer = await send();
                if (answer.status === 401) { token = await signIn(); answer = await send(); }
                const seen = columnsIn(answer.body);
                if (seen.length && !shown.has(door)) wrong.push(`shows ${door}: ${seen.join(', ')}`);
                if (get || answer.status === 401 || answer.status === 403) continue;
                const now = await picture();
                const changed = [...now].filter(([table, hash]) => before.get(table) !== hash).map(([table]) => table);
                for (const table of changed) if (!ITS_OWN.has(table)) await putBack(table);
                const theirs = changed.filter((table) => !ITS_OWN.has(table) && !shown.has(`${door} writes ${table}`));
                if (theirs.length) wrong.push(`changes ${door}: ${theirs.join(', ')}`);
                before = changed.length ? await picture() : now;
            }
        }
        await house.close();
        await db.$disconnect();
        expect(wrong).toEqual([]);
    }, 1800000);
});
