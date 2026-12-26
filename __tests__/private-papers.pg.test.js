/**
 * Identity and business papers (real PostgreSQL). They are kept where no plain
 * address opens them, and opened only by the person they belong to and by staff
 * who decide on identity checks: for five minutes, with a row in the audit log.
 * The picture store's own library is the only stand-in.
 */
Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'azm-test', CLOUDINARY_API_KEY: 'key', CLOUDINARY_API_SECRET: 'secret', SERVER_BASE_URL: 'https://api.azaman.test' });
process.env.JWT_SECRET = process.env.JWT_SECRET || 'private-papers';

const mockStore = { kept: [], copied: [], removed: [], fail: false };
jest.mock('cloudinary', () => {
    const { v2 } = jest.requireActual('cloudinary');
    const keep = (list, options, more) => {
        if (mockStore.fail) throw new Error('store is down');
        list.push({ options, ...more });
        return { public_id: options.public_id, resource_type: options.resource_type, format: options.resource_type === 'raw' ? undefined : 'jpg', secure_url: 'https://res.cloudinary.com/azm-test/image/upload/v1/public.jpg' };
    };
    return { v2: {
        config: v2.config, utils: v2.utils, url: v2.url,
        uploader: {
            upload_stream: (options, done) => ({ end: (bytes) => done(null, keep(mockStore.kept, options, { bytes })) }),
            upload: async (from, options) => keep(mockStore.copied, options, { from }),
            destroy: async (publicId) => { mockStore.removed.push(publicId); },
        },
    } };
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { PrismaClient } = require('@prisma/client');
const ProofOfResidencyService = require('../services/susu/proofOfResidency.service');
const store = require('../services/cloudinaryService');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('private papers (real PostgreSQL)', () => {
    const TAG = 'papers-user';
    let db;
    let app;
    let photo;
    let seq = 0;
    const people = {};

    const cleanup = async () => {
        const ids = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        await db.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await db.adminRoleAssignment.deleteMany({ where: { userId: { in: ids } } });
        await db.vendorApplication.deleteMany({ where: { userId: { in: ids } } });
        await db.businessVerificationDocument.deleteMany({ where: { businessProfile: { userId: { in: ids } } } });
        await db.businessProfile.deleteMany({ where: { userId: { in: ids } } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    };
    const person = (name, over = {}) => {
        seq += 1;
        return db.user.create({ data: { username: `${TAG}-${name}-${seq}`, email: `${TAG}-${seq}@example.com`, password: 'x', ...over } });
    };
    const staff = async (role) => {
        const user = await person(role.toLowerCase(), { role: 'ADMIN' });
        await db.adminRoleAssignment.create({ data: { userId: user.id, role } });
        return user;
    };

    beforeAll(async () => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('proofOfResidencyService', new ProofOfResidencyService(db));
        const home = require('../routes/proofOfResidencyRoutes');
        app.use('/api/vendor', require('../routes/vendorStatsRoutes'));
        app.use('/api/business', require('../routes/businessRoutes'));
        app.use('/api/users/proof-of-residency', home.userRouter);
        app.use('/api/admin/proof-of-residency', home.adminRouter);
        app.use('/api/admin', require('../routes/adminRoutes'));
        app.use('/api/papers', require('../routes/paperRoutes'));
        require('../src/routes/index').mountBusinessImageUpload(app, { generalLimiter: (req, res, next) => next() });
        // Noise, so that the file is larger than the smallest paper allowed.
        photo = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } })
            .withExif({ IFD0: { Make: 'TestPhone' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '5/1 33/1 0/1' } }).jpeg({ quality: 95 }).toBuffer();
    });
    beforeEach(async () => {
        Object.assign(mockStore, { kept: [], copied: [], removed: [], fail: false });
        await cleanup();
        people.applicant = await person('applicant');
        people.owner = await person('owner');
        people.otherOwner = await person('other-owner');
        people.reviewer = await staff('COMPLIANCE_ADMIN');
        people.reader = await staff('READ_ONLY_ADMIN');
        people.money = await staff('FINANCE_ADMIN');
        for (const who of ['owner', 'otherOwner']) {
            seq += 1;
            people[`${who}Biz`] = await db.businessProfile.create({ data: { userId: people[who].id, bizId: `BIZ-PAPERS-${seq}`, businessName: `Papers ${seq}`, category: 'FREELANCE_SERVICES' } });
        }
    });
    afterAll(async () => { await cleanup(); await db.$disconnect(); });

    const as = (user) => ({ Authorization: `Bearer ${jwt.sign({ id: user.id, role: user.role, tokenVersion: 0 }, process.env.JWT_SECRET)}` });
    const link = (user, of) => request(app).get('/api/papers/link').query({ of }).set(as(user));
    const openDoor = (address) => request(app).get(address.replace('https://api.azaman.test', '')).redirects(0);
    const opened = (user) => db.auditLog.findMany({ where: { action: 'PAPER_OPENED', actorId: user.id }, orderBy: { createdAt: 'asc' } });
    const APPLY = {
        legalName: 'Ama Test', dateOfBirth: '1990-01-01', country: 'GH', idType: 'NATIONAL_ID', addressStreet: '1 Road', addressCity: 'Accra',
        addressRegion: 'Accra', acceptedTerms: true, paymentMethods: ['MOMO', 'BANK'],
    };
    const uploadPapers = (user, fields = ['idFront', 'selfie']) => fields.reduce(
        (req, field) => req.attach(field, photo, { filename: 'a.jpg', contentType: 'image/jpeg' }),
        request(app).post('/api/vendor/upload-docs').set(as(user)),
    );
    const applied = async () => {
        const { body: { urls } } = await uploadPapers(people.applicant);
        const res = await request(app).post('/api/vendor/apply').set(as(people.applicant)).send({ ...APPLY, idImageFront: urls.idFront, selfieWithId: urls.selfie });
        expect(res.status).toBe(201);
        return { id: res.body.applicationId, urls };
    };
    const lastsSeconds = (address) => Number(new URL(address).searchParams.get('expires_at')) - Date.now() / 1000;

    it('the app\'s own way of applying: uploaded privately, cleaned, and kept by a name that opens nothing', async () => {
        const { id, urls } = await applied();
        expect(Object.keys(urls).sort()).toEqual(['idFront', 'selfie']);
        for (const name of Object.values(urls)) expect(name).toMatch(new RegExp(`^paper:image:jpg:azaman/private/${people.applicant.id}/[a-f0-9-]{36}$`));
        expect(mockStore.kept.map((k) => [k.options.type, k.options.overwrite, k.options.folder])).toEqual([['authenticated', false, undefined], ['authenticated', false, undefined]]);
        expect((await sharp(mockStore.kept[0].bytes).metadata()).exif).toBeUndefined();
        const row = await db.vendorApplication.findUnique({ where: { id } });
        expect([row.idImageFront, row.idImageBack, row.selfieWithId]).toEqual([urls.idFront, null, urls.selfie]);
    });

    it('opens for the applicant and for a reviewer, for five minutes, and each opening is written down', async () => {
        const { id } = await applied();
        const of = `application:${id}:front`;
        for (const [who, role] of [['applicant', 'OWNER'], ['reviewer', 'REVIEWER']]) {
            const res = await link(people[who], of);
            expect([who, res.status, res.body.kind, res.body.outside]).toEqual([who, 200, 'image', false]);
            expect(res.headers['cache-control']).toBe('private, no-store');
            const seconds = lastsSeconds(res.body.url);
            expect(seconds).toBeGreaterThan(290);
            expect(seconds).toBeLessThanOrEqual(300);
            expect(new URL(res.body.url).searchParams.get('type')).toBe('authenticated');
            expect((await opened(people[who])).map((r) => [r.targetType, r.targetId, r.metadata.as, r.metadata.personId]))
                .toEqual([['PAPER', of, role, people.applicant.id]]);
        }
    });

    it('a stranger, another owner and staff without the right get the answer of a paper that is not there', async () => {
        const { id } = await applied();
        const nothing = await link(people.reviewer, 'application:no-such-one:front');
        expect(nothing.status).toBe(404);
        for (const who of ['owner', 'otherOwner', 'reader', 'money']) {
            const res = await link(people[who], `application:${id}:front`);
            expect([who, res.status, res.body]).toEqual([who, 404, nothing.body]);
            expect(await opened(people[who])).toEqual([]);
        }
        expect((await request(app).get('/api/papers/link').query({ of: `application:${id}:front` })).status).toBe(401);
        for (const of of ['', 'application', `application:${id}`, `application:${id}:constructor`, `application:${id}:back`, `user:${people.applicant.id}:password`, 'user:0:front', 'residency:99999999999', `business:${id}:x`]) {
            expect([of, (await link(people.reviewer, of)).status]).toEqual([of, 404]);
        }
    });

    it('no paper is opened when the opening cannot be written down', async () => {
        const { id } = await applied();
        app.set('prisma', new Proxy(db, { get: (t, k) => (k === 'auditLog' ? { create: async () => { throw new Error('no log'); } } : t[k]) }));
        const res = await link(people.reviewer, `application:${id}:front`);
        app.set('prisma', db);
        expect([res.status, res.body.code, res.body.url]).toEqual([503, 'PAPER_NOT_OPENED', undefined]);
    });

    it('the lists carry door addresses the portals can show, made for the asking person alone', async () => {
        const { id, urls } = await applied();
        const list = await request(app).get('/api/vendor/applications').set(as(people.reviewer));
        const row = list.body.applications.find((a) => a.id === id);
        expect(row.idImageFront).toMatch(/^https:\/\/api\.azaman\.test\/api\/papers\/open\/paper\.jpg\?t=/);
        expect(row.idImageBack).toBeNull();
        expect(JSON.stringify(list.body)).not.toContain(urls.idFront);

        const res = await openDoor(row.idImageFront);
        expect(res.status).toBe(302);
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers.location).toMatch(/^https:\/\/api\.cloudinary\.com\/v1_1\/azm-test\/image\/download\?/);
        expect(lastsSeconds(res.headers.location)).toBeLessThanOrEqual(300);
        expect(await opened(people.reviewer)).toHaveLength(1);

        // A list read by staff who may look but not decide: their doors stay shut.
        const seen = await request(app).get('/api/vendor/applications').set(as(people.reader));
        expect((await openDoor(seen.body.applications.find((a) => a.id === id).idImageFront)).status).toBe(404);

        // A changed seal, a right taken away, and five minutes gone by.
        expect((await openDoor(`${row.idImageFront}x`)).status).toBe(403);
        expect((await openDoor('/api/papers/open/paper.jpg')).status).toBe(403);
        await db.adminRoleAssignment.update({ where: { userId: people.reviewer.id }, data: { role: 'READ_ONLY_ADMIN' } });
        expect((await openDoor(row.idImageFront)).status).toBe(404);
        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000 + 1);
        const late = await openDoor(row.idImageFront);
        clock.mockRestore();
        expect([late.status, late.headers.location]).toEqual([403, undefined]);
    });

    describe('business papers', () => {
        const submit = (user, documentUrl, documentType = 'TAX_IDENTIFICATION') => request(app).post('/api/business/kyb/submit').set(as(user)).send({ documents: [{ documentType, documentUrl }] });
        const documentOf = (biz) => db.businessVerificationDocument.findFirst({ where: { businessProfileId: biz.id } });

        it('the app\'s own way: ?folder=kyb answers a name, submitting it keeps it, and the owner and a reviewer can open it', async () => {
            const up = await request(app).post('/api/business/upload/image?folder=kyb').set(as(people.owner)).attach('file', photo, { filename: 'a.jpg', contentType: 'image/jpeg' });
            expect([up.status, up.body.success]).toEqual([200, true]);
            const res = await submit(people.owner, up.body.url);
            expect([res.status, res.body.kybStatus]).toEqual([201, 'PENDING']);
            const doc = await documentOf(people.ownerBiz);
            expect(doc.documentUrl).toBe(up.body.url);
            expect(res.body.documents[0].documentUrl).toMatch(/\/api\/papers\/open\/paper\.jpg/);
            const status = await request(app).get('/api/business/kyb/status').set(as(people.owner));
            expect((await openDoor(status.body.documents[0].documentUrl)).status).toBe(302);
            const queue = await request(app).get('/api/admin/business-kyb').set(as(people.reviewer));
            const shown = queue.body.businesses.find((b) => b.id === people.ownerBiz.id).verificationDocuments[0];
            expect((await openDoor(shown.documentUrl)).status).toBe(302);
            expect((await link(people.otherOwner, `business:${doc.id}`)).status).toBe(404);
        });

        it('a paper sent as an address in our picture store is copied to the private one, and the first copy goes', async () => {
            const res = await submit(people.owner, ' https://res.cloudinary.com/azm-test/image/upload/v17/azaman-kyb/tin.png ');
            expect(res.status).toBe(201);
            const { from, options } = mockStore.copied[0];
            expect(from).toMatch(/^https:\/\/api\.cloudinary\.com\/v1_1\/azm-test\/image\/download\?.*azaman-kyb%2Ftin/);
            expect([options.type, options.overwrite]).toEqual(['authenticated', false]);
            expect((await documentOf(people.ownerBiz)).documentUrl).toMatch(new RegExp(`^paper:image:jpg:azaman/private/${people.owner.id}/`));
            await new Promise((r) => { setTimeout(r, 100); });
            expect(mockStore.removed).toEqual(['azaman-kyb/tin']);
        });

        it('the first copy stays while another row still names it, or when it was never a paper', async () => {
            const shared = 'https://res.cloudinary.com/azm-test/image/upload/v17/azaman-kyb/shared.png';
            await db.businessVerificationDocument.create({ data: { businessProfileId: people.otherOwnerBiz.id, documentType: 'OTHER', documentUrl: shared } });
            expect((await submit(people.owner, shared)).status).toBe(201);
            expect((await submit(people.owner, 'https://res.cloudinary.com/azm-test/image/upload/v17/azaman/business/products/p.png')).status).toBe(201);
            await new Promise((r) => { setTimeout(r, 100); });
            expect(mockStore.removed).toEqual([]);
        });

        it.each([
            ['another website', 'https://drive.example/tin.png'],
            ['another account of the same store', 'https://res.cloudinary.com/someone-else/image/upload/v1/a.png'],
            ['words', 'my certificate'],
            ['a script', 'javascript:alert(1)'],
        ])('refuses %s, and writes nothing', async (_name, documentUrl) => {
            const res = await submit(people.owner, documentUrl);
            expect([res.status, res.body.code]).toEqual([400, 'OUTSIDE_ADDRESS']);
            expect(await documentOf(people.ownerBiz)).toBeNull();
            expect((await db.businessProfile.findUnique({ where: { id: people.ownerBiz.id } })).kybStatus).toBe('UNVERIFIED');
        });

        it('refuses a paper that belongs to someone else', async () => {
            const { urls } = await applied();
            expect((await submit(people.owner, urls.idFront)).status).toBe(404);
            expect((await submit(people.owner, `paper:image:jpg:azaman/private/${people.owner.id}/../1/x`)).status).toBe(404);
        });

        it('says so when the store is down, and writes nothing', async () => {
            mockStore.fail = true;
            const res = await submit(people.owner, 'https://res.cloudinary.com/azm-test/image/upload/v17/azaman-kyb/tin.png');
            expect([res.status, res.body.code]).toEqual([502, 'PAPER_NOT_SAVED']);
            expect(await documentOf(people.ownerBiz)).toBeNull();
        });

        it('a row that holds an address opens through the same door, the PDF named as one', async () => {
            const doc = await db.businessVerificationDocument.create({ data: { businessProfileId: people.ownerBiz.id, documentType: 'OTHER', documentUrl: 'https://res.cloudinary.com/azm-test/image/upload/v3/azaman-kyb/old.pdf' } });
            const status = await request(app).get('/api/business/kyb/status').set(as(people.owner));
            expect(status.body.documents[0].documentUrl).toMatch(/\/paper\.pdf\?t=/);
            const res = await link(people.reviewer, `business:${doc.id}`);
            const url = new URL(res.body.url);
            expect([res.body.kind, url.searchParams.get('type'), url.searchParams.get('public_id'), url.searchParams.get('format')]).toEqual(['pdf', 'upload', 'azaman-kyb/old', 'pdf']);
            // One that was only ever an address on another website: given as it is, and said to be so.
            await db.businessVerificationDocument.update({ where: { id: doc.id }, data: { documentUrl: 'https://drive.example/old.png' } });
            expect((await link(people.reviewer, `business:${doc.id}`)).body).toMatchObject({ url: 'https://drive.example/old.png', outside: true, expiresAt: null });
            await db.businessVerificationDocument.update({ where: { id: doc.id }, data: { documentUrl: 'javascript:alert(1)' } });
            expect((await link(people.reviewer, `business:${doc.id}`)).status).toBe(404);
        });
    });

    it('a proof of residency is kept privately and opens for its owner and staff', async () => {
        const send = () => request(app).post('/api/users/proof-of-residency').set(as(people.applicant)).attach('file', photo, { filename: 'bill.jpg', contentType: 'image/jpeg' });
        expect((await send()).status).toBe(201);
        const row = await db.user.findUnique({ where: { id: people.applicant.id } });
        expect(row.proofOfResidencyUrl).toMatch(/^paper:image:jpg:/);
        const own = await request(app).get('/api/users/proof-of-residency/me').set(as(people.applicant));
        expect(JSON.stringify(own.body)).not.toMatch(/paper:|https?:/);
        const queue = await request(app).get('/api/admin/proof-of-residency/queue').set(as(people.reviewer));
        const shown = queue.body.data.queue.find((r) => r.id === people.applicant.id);
        expect((await openDoor(shown.proofOfResidencyUrl)).status).toBe(302);
        const of = `residency:${people.applicant.id}`;
        expect([(await link(people.applicant, of)).status, (await link(people.owner, of)).status]).toEqual([200, 404]);
    });

    it('the KYC list and the Susu member page show doors, not addresses', async () => {
        const old = 'https://res.cloudinary.com/azm-test/image/upload/v3/azaman/kyc/front.jpg';
        await db.user.update({ where: { id: people.applicant.id }, data: { kycStatus: 'PENDING', idImageFront: old } });
        const list = await request(app).get('/api/admin/kyc/pending').set(as(people.reviewer));
        const row = list.body.applications.find((u) => u.id === people.applicant.id);
        expect((await openDoor(row.idImageFront)).headers.location).toMatch(/type=upload/);
        expect(row.idImageBack).toBeNull();
        // Whoever watches over the Susu circles sees a member's own two papers there.
        expect((await link(people.money, `user:${people.applicant.id}:front`)).status).toBe(200);
        const ctrl = require('../controllers/susu/adminSusuMonitorController');
        const Monitor = require('../services/susu/adminSusuMonitor.service');
        const res = { status() { return this; }, json(b) { this.body = b; return this; } };
        await ctrl.getMemberDetail({ params: { userId: people.applicant.id }, user: people.money, app: { get: (name) => (name === 'prisma' ? db : new Monitor(db)) } }, res);
        // The page shows the whole ID number, so opening it is kept.
        const kept = { action: 'READ_ID_NUMBER', targetId: String(people.applicant.id), actorId: people.money.id };
        expect(await db.auditLog.count({ where: kept })).toBe(1);
        await db.auditLog.deleteMany({ where: kept });
        expect(res.body.data.user.idImageFront).toMatch(/\/api\/papers\/open\//);
    });

    it('without the store\'s settings papers are refused plainly, never put among the public files', async () => {
        const { id } = await applied();
        const kept = mockStore.kept.length;
        process.env.CLOUDINARY_CLOUD_NAME = 'mock';
        try {
            expect(store.canKeepPrivately()).toBe(false);
            const up = await uploadPapers(people.owner, ['idFront']);
            expect([up.status, up.body.code, up.body.urls]).toEqual([503, 'PAPERS_NOT_SET_UP', undefined]);
            expect((await link(people.reviewer, `application:${id}:front`)).status).toBe(503);
            expect(mockStore.kept).toHaveLength(kept);
        } finally {
            process.env.CLOUDINARY_CLOUD_NAME = 'azm-test';
        }
    });

    describe('moving the old ones (scripts/move-old-papers.js)', () => {
        const { moveOldPapers, removeOriginals, main } = require('../scripts/move-old-papers');
        const OLD = 'https://res.cloudinary.com/azm-test/image/upload/v3/azaman/vendor-docs/';
        const rows = async () => {
            await db.user.update({ where: { id: people.applicant.id }, data: { idImageFront: `${OLD}front.jpg`, proofOfResidencyUrl: `${OLD}bill.pdf` } });
            const application = await db.vendorApplication.create({ data: { userId: people.owner.id, legalName: 'x', dateOfBirth: 'x', country: 'GH', idType: 'x', addressStreet: 'x', addressCity: 'x', addressRegion: 'x', idImageFront: `${OLD}a.jpg`, selfieWithId: 'https://drive.example/me.jpg' } });
            return application.id;
        };
        const now = () => Promise.all([db.user.findUnique({ where: { id: people.applicant.id } }), db.vendorApplication.findFirst({ where: { userId: people.owner.id } })]);

        it('counts without --write and changes nothing', async () => {
            const id = await rows();
            const before = await now();
            const count = await moveOldPapers({ prisma: db });
            expect(count.toMove).toBeGreaterThanOrEqual(3);
            expect([count.moved, count.records.elsewhere.includes(`application:${id}:selfie`)]).toEqual([0, true]);
            expect(await now()).toEqual(before);
            expect(mockStore.copied).toEqual([]);
        });

        it('moves each once, a few at a time, and the paper opens throughout', async () => {
            const id = await rows();
            expect((await moveOldPapers({ prisma: db, write: true, limit: 1 })).moved).toBe(1);
            await moveOldPapers({ prisma: db, write: true });
            const [user, application] = await now();
            expect(user.proofOfResidencyUrl).toMatch(new RegExp(`^paper:raw:pdf:azaman/private/${people.applicant.id}/`));
            expect(application.idImageFront).toMatch(new RegExp(`^paper:image:jpg:azaman/private/${people.owner.id}/`));
            expect(application.selfieWithId).toBe('https://drive.example/me.jpg');
            expect((await link(people.reviewer, `application:${id}:front`)).status).toBe(200);
            const again = await moveOldPapers({ prisma: db, write: true });
            expect([again.toMove, again.moved]).toEqual([0, 0]);
            expect(mockStore.removed).toEqual([]); // the originals are a step of their own
        });

        it('leaves a paper that was replaced meanwhile, and one the store would not copy', async () => {
            await rows();
            const copy = async (address, personId) => {
                if (address.endsWith('a.jpg')) throw new Error('store is down');
                await db.user.update({ where: { id: people.applicant.id }, data: { idImageFront: `${OLD}newer.jpg`, proofOfResidencyUrl: null } });
                return `paper:image:jpg:azaman/private/${personId}/00000000-0000-0000-0000-000000000000`;
            };
            const count = await moveOldPapers({ prisma: db, write: true, copy });
            expect([count.moved, count.failed]).toEqual([0, 1]);
            expect((await now())[0].idImageFront).toBe(`${OLD}newer.jpg`);
        });

        it('removes only old files that no row names, and only with --write', async () => {
            await rows();
            const day = 24 * 60 * 60 * 1000;
            const file = (name, age) => ({ public_id: `azaman/vendor-docs/${name}`, created_at: new Date(Date.now() - age).toISOString() });
            const list = async (folder, type) => (folder === 'azaman/vendor-docs/' && type === 'image' ? [file('front', 9 * day), file('left', 9 * day), file('new', 1000), { public_id: 'azaman/vendor-docs/no-date' }] : []);
            const removed = [];
            const remove = async (id) => { removed.push(id); };
            expect(await removeOriginals({ prisma: db, list, remove })).toEqual({ found: 4, named: 1, young: 2, left: 1, removed: 0 });
            expect(removed).toEqual([]);
            await removeOriginals({ prisma: db, list, remove, write: true });
            expect(removed).toEqual(['azaman/vendor-docs/left']);
        });

        it('stops at an option it does not know', async () => {
            await expect(main(['--wirte'])).rejects.toThrow('unknown option');
        });
    });

    it('a paper must be a photo or a PDF', async () => {
        const send = (bytes) => request(app).post('/api/vendor/upload-docs').set(as(people.owner)).attach('idFront', bytes, { filename: 'a.jpg', contentType: 'image/jpeg' });
        const pdf = await send(Buffer.from('%PDF-1.4 page'));
        expect(pdf.body.urls.idFront).toMatch(/^paper:raw:pdf:azaman\/private\/\d+\/[a-f0-9-]{36}\.pdf$/);
        const bad = await send(Buffer.from('<html>'));
        expect([bad.status, bad.body.code]).toEqual([400, 'INVALID_PAPER']);
    });
});
