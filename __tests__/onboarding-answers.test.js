// =============================================================================
// Onboarding answers (14 Dec 2026): howHeard, and primaryUseCase mapped to the
// five verticals. completeOnboarding used to drop the body.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { makeFakePrisma, schemaFields, writtenKeys } = require('../test-support/onboarding-fake-prisma');
const { parseOnboardingAnswers, answersFromRow } = require('../services/onboarding/onboardingAnswers');
const profile = require('../controllers/profileController');

const reply = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const baseUser = () => ({ id: 7, onboardingCompleted: false, onboardingStep: 0, howHeard: null, howHeardDetail: null, onboardingInterests: null });
const call = async (fn, body, prisma = makeFakePrisma({ users: [baseUser()] })) => {
    const res = reply();
    await fn({ body, user: { id: 7 }, app: { get: () => prisma } }, res);
    return { res, prisma };
};

describe('parseOnboardingAnswers', () => {
    test.each([
        ['EAT', ['EAT']], ['eat', ['EAT']], ['Shop', ['SHOP']], ['stay', ['STAY']], ['HOSPITALITY', ['STAY']], ['ride', ['RIDE']], ['Fuel', ['FUEL']],
    ])('primaryUseCase %s maps to %j', (input, expected) => {
        expect(parseOnboardingAnswers({ primaryUseCase: input }).data.onboardingInterests).toEqual(expected);
    });

    test('interests keep the order and drop repeats', () => {
        expect(parseOnboardingAnswers({ interests: ['ride', 'eat', 'RIDE'] }).data.onboardingInterests).toEqual(['RIDE', 'EAT']);
    });

    test.each(['P2P', 'P2P Trading', 'Susu', 'Susu Savings', 'Remittances'])('the old value %s is ignored, not stored, not an error', (old) => {
        const r = parseOnboardingAnswers({ primaryUseCase: old });
        expect(r.errors).toEqual([]);
        expect(r.data.onboardingInterests).toBeUndefined();
        expect(r.ignored).toEqual([old]);
    });

    test('something that is neither a vertical nor an old value is an error', () => {
        expect(parseOnboardingAnswers({ primaryUseCase: 'crypto' }).errors).toHaveLength(1);
        expect(parseOnboardingAnswers({ interests: ['eat', 42] }).errors).toHaveLength(1);
    });

    test('howHeard takes a code; the free text rides only with OTHER', () => {
        expect(parseOnboardingAnswers({ howHeard: 'friend_or_family', howHeardDetail: 'ignored' }).data)
            .toEqual({ howHeard: 'FRIEND_OR_FAMILY', howHeardDetail: null });
        expect(parseOnboardingAnswers({ howHeard: 'OTHER', howHeardDetail: '  a bus\nstop poster ' }).data)
            .toEqual({ howHeard: 'OTHER', howHeardDetail: 'a bus stop poster' });
        expect(parseOnboardingAnswers({ howHeard: 'NO_ANSWER' }).data.howHeard).toBe('NO_ANSWER');
    });

    test('howHeard rejects an unknown code and a too-long detail', () => {
        expect(parseOnboardingAnswers({ howHeard: 'telepathy' }).errors).toHaveLength(1);
        expect(parseOnboardingAnswers({ howHeard: 'OTHER', howHeardDetail: 'x'.repeat(81) }).errors).toHaveLength(1);
    });

    test('an empty body asks for nothing', () => {
        expect(parseOnboardingAnswers(undefined)).toEqual({ data: {}, errors: [], ignored: [] });
    });
});

describe('POST /users/onboarding/complete', () => {
    test('saves the use case and how they heard, and reads them back from the row', async () => {
        const { res, prisma } = await call(profile.completeOnboarding, { primaryUseCase: 'ride', howHeard: 'CREATOR' });
        expect(res.statusCode).toBe(200);
        expect(res.body.data).toEqual({
            completed: true, currentStep: 3,
            answers: { howHeard: 'CREATOR', howHeardDetail: null, primaryUseCase: 'RIDE', interests: ['RIDE'] },
        });
        expect(prisma._db.users[0]).toMatchObject({ onboardingCompleted: true, onboardingStep: 3, howHeard: 'CREATOR', onboardingInterests: ['RIDE'] });
    });

    test('an old build sending P2P still completes, and is told it was ignored', async () => {
        const { res, prisma } = await call(profile.completeOnboarding, { primaryUseCase: 'P2P Trading' });
        expect(res.statusCode).toBe(200);
        expect(res.body.data.answers.primaryUseCase).toBeNull();
        expect(res.body.data.ignored).toEqual(['P2P Trading']);
        expect(prisma._db.users[0].onboardingCompleted).toBe(true);
    });

    test('no body still completes, as before', async () => {
        const { res } = await call(profile.completeOnboarding, undefined);
        expect(res.statusCode).toBe(200);
        expect(res.body.data.completed).toBe(true);
    });

    test('a bad answer is a 400 and nothing is written', async () => {
        const { res, prisma } = await call(profile.completeOnboarding, { primaryUseCase: 'crypto' });
        expect(res.statusCode).toBe(400);
        expect(prisma._writes).toHaveLength(0);
    });
});

describe('PUT /users/onboarding', () => {
    test('an answer alone is saved without moving the step', async () => {
        const { res, prisma } = await call(profile.updateOnboarding, { howHeard: 'FRIEND_OR_FAMILY' });
        expect(res.statusCode).toBe(200);
        expect(res.body.data.answers.howHeard).toBe('FRIEND_OR_FAMILY');
        expect(res.body.data.currentStep).toBe(0);
        expect(res.body.data.completed).toBe(false);
        expect(prisma._writes[0].data).not.toHaveProperty('onboardingStep');
    });

    test('the step still works as before', async () => {
        const { res } = await call(profile.updateOnboarding, { step: 3 });
        expect(res.body.data).toMatchObject({ currentStep: 3, completed: true });
        const bad = await call(profile.updateOnboarding, { step: 9 });
        expect(bad.res.statusCode).toBe(400);
    });

    test('nothing to save is a 400', async () => {
        expect((await call(profile.updateOnboarding, {})).res.statusCode).toBe(400);
    });
});

describe('GET /users/onboarding', () => {
    test('returns the saved answers (null when never answered)', () => {
        expect(answersFromRow(baseUser())).toEqual({ howHeard: null, howHeardDetail: null, primaryUseCase: null, interests: null });
        expect(answersFromRow({ ...baseUser(), onboardingInterests: ['FUEL', 'bogus', 'EAT'] }).interests).toEqual(['FUEL', 'EAT']);
    });
});

describe('written columns exist in schema.prisma', () => {
    test('onboarding writes use real User columns', async () => {
        const { prisma } = await call(profile.completeOnboarding, { interests: ['eat'], howHeard: 'OTHER', howHeardDetail: 'radio' });
        const fields = schemaFields('User');
        expect(writtenKeys(prisma, 'User').filter((k) => !fields.has(k))).toEqual([]);
        for (const k of ['howHeard', 'howHeardDetail', 'onboardingInterests']) expect(writtenKeys(prisma, 'User')).toContain(k);
    });
});
