/**
 * What was deleted, or is past its time, really leaves (real PostgreSQL): the
 * words of a deleted message, and every file that nothing shows any more.
 */
process.env.CLOUDINARY_CLOUD_NAME = 'azm-test';
const mockRemove = jest.fn(async () => {});
const mockList = jest.fn(async () => ({ files: [], next: null }));
jest.mock('../services/cloudinaryService', () => ({
    listStored: (...a) => mockList(...a), canKeepPrivately: jest.fn(() => true), removeFromStore: (...a) => mockRemove(...a),
}));

const fs = require('node:fs');
const path = require('node:path');
const { Prisma, PrismaClient } = require('@prisma/client');
const cloudinaryService = require('../services/cloudinaryService');
const DisappearingMessageWorker = require('../workers/disappearingMessageWorker');
const files = require('../services/storedFiles');

const HOUR = 60 * 60 * 1000;
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describe('the columns that are searched for a file', () => {
    // Named like an address or a picture, and why none can hold a file that
    // leaves by itself. A new column must be added here or in storedFiles.js.
    const NOT_SEARCHED = {
        BusinessCategoryImage: ['imageUrl'], BusinessSubcategory: ['imageUrl'], CatalogSectionTaxonomy: ['pictureUrl'], Changelog: ['imageUrl'], // set by Azaman
        Badge: ['iconUrl'], DeFiYieldStrategy: ['logoUrl'],
        BusinessStorefrontTheme: ['previewImageUrl'], BusinessStorefrontLayoutTemplate: ['previewImageUrl'],
        GlobalSettings: ['forceUpdateUrl', 'qrRedirectUrl'], QrCampaign: ['destinationUrl'], BusinessWebhook: ['url'], // pages
        LinkPreviewCache: ['url', 'image'], // of other websites
        PictureInfo: ['url'], // its size and colours, not a place it is shown
        VehiclePaper: ['sealedImage'], BusinessExpenseNote: ['sealedImage'], VehicleRepairReceipt: ['sealedImage'], VehicleRepairReceiptCorrection: ['sealedImage'], // sealed bytes
        ShopReceipt: ['image'], OutsidePaymentPicture: ['image'], // the picture itself, not an address
        Vault: ['receiptSnapshot'], SusuGroup: ['rotationSnapshot'], AccountDeletionRequest: ['forfeitSnapshot'], // figures
    };

    it('are all the ones that look like an address', () => {
        const forgotten = [];
        for (const model of Prisma.dmmf.datamodel.models) {
            for (const f of model.fields) {
                if (f.kind !== 'scalar' || !['String', 'Json'].includes(f.type)) continue;
                if (!/(url|urls|image|images|idImage(Front|Back)|picture|photo|photos|screenshot|snapshot|proofOfAddress|selfieWithId|media)$/i.test(f.name)) continue;
                const known = [files.COLUMNS, files.LISTS, files.JSON_COLUMNS, NOT_SEARCHED].some((m) => m[model.name]?.includes(f.name));
                if (!known) forgotten.push(`${model.name}.${f.name}`);
            }
        }
        expect(forgotten).toEqual([]);
    });
});

run('what was deleted leaves (real PostgreSQL)', () => {
    const TAG = 'left-user';
    const file = (name, folder = 'chat/images') => `https://res.cloudinary.com/azm-test/image/upload/v1/azaman/${folder}/${TAG}-${name}.jpg`;
    const id = (name, folder = 'chat/images') => `azaman/${folder}/${TAG}-${name}`;
    let db; let me; let friend; let chat; let group;

    const cleanup = async () => {
        const people = { in: (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id) };
        await db.contentHide.deleteMany({ where: { targetUserId: people } });
        await db.contentReport.deleteMany({ where: { reporterId: people } });
        await db.groupChat.deleteMany({ where: { createdById: people } });
        await db.story.deleteMany({ where: { userId: people } });
        await db.friendship.deleteMany({ where: { requesterId: people } });
        await db.user.deleteMany({ where: { id: people } });
        await db.fileLeftover.deleteMany({});
    };
    const say = (over = {}) => db.directMessage.create({
        data: { friendshipId: chat.id, senderId: me.id, receiverId: friend.id, content: 'hello', messageType: 'TEXT', ...over },
    });
    const ago = (hours) => new Date(Date.now() - hours * HOUR);
    const later = () => ({ now: new Date(Date.now() + 11 * 60 * 1000) });
    const listed = async () => (await db.fileLeftover.findMany({ orderBy: { address: 'asc' } })).map((r) => r.address);
    const taken = () => mockRemove.mock.calls.map(([f]) => f.publicId).sort();

    beforeAll(async () => {
        db = new PrismaClient();
        // `prisma db push` makes the table without the database's own rules; a
        // release installs them from the migration, so they are read from there.
        const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20270102090000_file_leftovers', 'migration.sql'), 'utf8').replace(/\r\n/g, '\n');
        const rules = sql.match(/CREATE OR REPLACE (?:FUNCTION[\s\S]*?\$\$;|TRIGGER[\s\S]*?;)/g);
        expect(rules).toHaveLength(12);
        for (const rule of rules) await db.$executeRawUnsafe(rule);
        await cleanup();
    });
    afterAll(async () => {
        await cleanup();
        for (const table of ['Message', 'DirectMessage', 'GroupMessage', 'TicketMessage', 'Story', 'StoryHighlightItem', 'StoryHighlight', 'BusinessAdPost', 'User', 'GroupChat', 'SupportMessage']) {
            await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS azm_file_left ON "${table}"`);
        }
        await db.$disconnect();
    });
    beforeEach(async () => {
        await cleanup();
        mockRemove.mockReset().mockResolvedValue(undefined);
        cloudinaryService.canKeepPrivately.mockReturnValue(true);
        const person = (n) => db.user.create({ data: { username: `${TAG}-${n}`, email: `${TAG}-${n}@example.com`, password: 'x' } });
        me = await person('me');
        friend = await person('friend');
        chat = await db.friendship.create({ data: { requesterId: me.id, addresseeId: friend.id, status: 'ACCEPTED' } });
        group = await db.groupChat.create({ data: { name: 'Left', createdById: me.id } });
    });

    it('a message deleted a day ago keeps its place and nothing else', async () => {
        const old = await say({
            content: 'secret', mediaUrl: file('old'), messageType: 'IMAGE', editedContent: 'before', metadata: { a: 1 },
            replyToText: 'quoted', deletedAt: ago(25), reactions: { '👍': [friend.id] },
        });
        const fresh = await say({ content: 'just now', deletedAt: ago(1) });
        const kept = await say({ content: 'not deleted' });
        const inGroup = await db.groupMessage.create({
            data: { groupId: group.id, senderId: me.id, type: 'TEXT', content: 'group words', deletedAt: ago(30) },
        });

        expect(await files.blankDeletedMessages(db)).toBe(2);
        expect(await db.directMessage.findUnique({ where: { id: old.id } })).toMatchObject({
            id: old.id, senderId: me.id, content: '', mediaUrl: null, editedContent: null, metadata: null, replyToText: null, reactions: {},
        });
        expect((await db.groupMessage.findUnique({ where: { id: inGroup.id } })).content).toBeNull();
        expect((await db.directMessage.findUnique({ where: { id: fresh.id } })).content).toBe('just now');
        expect((await db.directMessage.findUnique({ where: { id: kept.id } })).content).toBe('not deleted');
        // Once is enough.
        expect(await files.blankDeletedMessages(db)).toBe(0);

        await files.removeLeftFiles(db, later());
        expect(mockRemove).toHaveBeenCalledWith(expect.objectContaining({ publicId: id('old'), resourceType: 'image' }));
        expect(await listed()).toEqual([]);
    });

    it('a money card, and what Azaman hid, stay whole', async () => {
        const card = await say({ content: 'GH₵ 20', messageType: 'TRANSFER_SENT', deletedAt: ago(48) });
        const hidden = await say({ content: 'an insult', deletedAt: ago(48) });
        await db.contentHide.create({
            data: { targetType: 'DIRECT_MESSAGE', targetId: hidden.id, targetUserId: me.id, openKey: `DIRECT_MESSAGE:${hidden.id}`, reason: 'x', hiddenAt: ago(48) },
        });
        expect(await files.blankDeletedMessages(db)).toBe(0);
        expect((await db.directMessage.findUnique({ where: { id: card.id } })).content).toBe('GH₵ 20');
        expect((await db.directMessage.findUnique({ where: { id: hidden.id } })).content).toBe('an insult');
    });

    it('files leave with a disappearing message, a story, a whole group and an old profile picture', async () => {
        await say({ mediaUrl: file('gone'), messageType: 'IMAGE', expiresAt: ago(1) });
        await db.story.create({ data: { userId: me.id, mediaUrl: file('day', 'stories'), expiresAt: ago(1) } });
        await db.groupMessage.create({ data: { groupId: group.id, senderId: me.id, type: 'IMAGE', mediaUrl: file('of-group') } });
        await db.user.update({ where: { id: me.id }, data: { profilePictureUrl: file('first', 'users/avatars') } });
        await db.user.update({ where: { id: me.id }, data: { profilePictureUrl: file('second', 'users/avatars') } });

        await new DisappearingMessageWorker(db)._tick();
        await db.story.deleteMany({ where: { userId: me.id } });
        await db.groupChat.delete({ where: { id: group.id } });

        // Not in the same minute: a file may be on its way somewhere else.
        expect(await files.removeLeftFiles(db)).toEqual({ removed: 0, kept: 0, failed: 0 });
        expect(await files.removeLeftFiles(db, later())).toEqual({ removed: 4, kept: 0, failed: 0 });
        expect(taken()).toEqual([
            id('gone'), id('of-group'), id('day', 'stories'), id('first', 'users/avatars'),
        ].sort());
    });

    it('a file that something still shows stays, and leaves with the last one', async () => {
        const first = await say({ mediaUrl: file('twice'), messageType: 'IMAGE' });
        const second = await say({ mediaUrl: file('twice'), messageType: 'IMAGE' });
        await db.directMessage.delete({ where: { id: first.id } });
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ removed: 0, kept: 1 });
        expect(await listed()).toEqual([]);

        const report = await db.contentReport.create({
            data: { reporterId: friend.id, targetType: 'DIRECT_MESSAGE', targetId: second.id, targetUserId: me.id, reason: 'HATE', snapshot: { mediaUrl: file('twice') } },
        });
        await db.directMessage.delete({ where: { id: second.id } });
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ removed: 0, kept: 1 });
        expect(mockRemove).not.toHaveBeenCalled();
        await db.contentReport.delete({ where: { id: report.id } });
    });

    describe('the daily search for forgotten files', () => {
        const stored = (name, folder, hours) => ({ resourceType: 'image', publicId: id(name, folder), address: file(name, folder), madeAt: ago(hours) });
        const holding = (...rows) => mockList.mockImplementation(async ({ prefix, resourceType }) => ({
            files: resourceType === 'image' ? rows.filter((r) => r.publicId.startsWith(prefix)) : [], next: null,
        }));
        afterEach(() => mockList.mockReset().mockResolvedValue({ files: [], next: null }));

        it('lists only what is old, passing and named nowhere', async () => {
            await say({ mediaUrl: file('named').replace('/upload/v1/', '/upload/w_300/v7/'), messageType: 'IMAGE' });
            holding(stored('lost', 'stories', 72), stored('unsent', 'chat/images', 50), stored('new', 'chat/images', 5), stored('named', 'chat/images', 90));
            expect(await files.findForgottenFiles(db, { live: true })).toEqual({ seen: 4, listed: 2 });
            await files.removeLeftFiles(db, later());
            expect(taken()).toEqual([id('unsent'), id('lost', 'stories')].sort());
        });

        it('does nothing on a server that is not the live one', async () => {
            holding(stored('lost', 'stories', 72));
            expect(await files.findForgottenFiles(db)).toEqual({ seen: 0, listed: 0 });
            expect(mockList).not.toHaveBeenCalled();
        });
    });

    it('a story kept in a highlight keeps its picture until the highlight goes', async () => {
        const story = await db.story.create({ data: { userId: me.id, mediaUrl: file('kept', 'stories'), expiresAt: ago(1) } });
        const highlight = await db.storyHighlight.create({
            data: { userId: me.id, title: 'Best', items: { create: [{ storyId: story.id, mediaUrl: story.mediaUrl }] } },
        });
        await db.story.delete({ where: { id: story.id } });
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ removed: 0, kept: 1 });
        await db.storyHighlight.delete({ where: { id: highlight.id } });
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ removed: 1 });
    });

    it('a shop\'s product picture, and an address elsewhere, are never taken away', async () => {
        const logo = await say({ mediaUrl: file('tea', 'business/products'), messageType: 'IMAGE' });
        const link = await say({ mediaUrl: 'https://example.com/a.jpg', messageType: 'LINK' });
        await db.directMessage.deleteMany({ where: { id: { in: [logo.id, link.id] } } });
        expect(await listed()).toEqual([file('tea', 'business/products')]);
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ removed: 0, kept: 1 });
        expect(mockRemove).not.toHaveBeenCalled();
    });

    it('a store that does not answer is asked again later, and without a store the list waits', async () => {
        const message = await say({ mediaUrl: file('slow'), messageType: 'IMAGE' });
        await db.directMessage.delete({ where: { id: message.id } });

        cloudinaryService.canKeepPrivately.mockReturnValue(false);
        await files.removeLeftFiles(db, later());
        expect(await listed()).toEqual([file('slow')]);

        cloudinaryService.canKeepPrivately.mockReturnValue(true);
        mockRemove.mockRejectedValueOnce(new Error('down'));
        expect(await files.removeLeftFiles(db, later())).toMatchObject({ failed: 1 });
        expect(await db.fileLeftover.findFirst()).toMatchObject({ tries: 1 });
        expect(await files.removeLeftFiles(db, later())).toEqual({ removed: 0, kept: 0, failed: 0 });
        expect(await files.removeLeftFiles(db, { now: new Date(Date.now() + 2 * HOUR) })).toMatchObject({ removed: 1 });
    });
});
