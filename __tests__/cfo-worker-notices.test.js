// The hourly CFO job wrote to user 1, an account that no longer exists, and
// failed every hour. It must write to the admins there are, once per fall below
// the threshold, never send a placeholder as a report, and rest at launch.
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockAnswer = '';
jest.mock('../utils/llmProvider', () => ({ generateText: jest.fn(async () => mockAnswer) }));
const mockSent = [];
jest.mock('../services/notificationService', () => class {
    async sendAiMaticLowWarning(userId) { mockSent.push(['low', userId]); }
    async sendNotification({ userId, body }) { mockSent.push(['report', userId, body]); }
});
const logger = require('../src/config/logger');
const { generateText } = require('../utils/llmProvider');
const CfoWorker = require('../workers/cfoWorker');

let balance;
let launchEdition;
const prisma = {
    launchEditionSetting: { findUnique: async () => ({ launchEdition, lockedFeatures: [] }) },
    operationalExpense: { findMany: async () => [] },
    systemHotWallet: { findUnique: async () => ({ balance }) },
    user: { findMany: jest.fn(async () => [{ id: 2 }, { id: 9 }]) },
};

beforeEach(() => {
    mockSent.length = 0; mockAnswer = 'Spending is steady.'; balance = 1000; launchEdition = false; jest.clearAllMocks();
});
afterEach(() => expect(logger.error).not.toHaveBeenCalled());

test('the report goes to every admin that can sign in', async () => {
    await new CfoWorker(prisma).analyzeExpenses();
    expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({ role: 'ADMIN', isDeleted: false, banStatus: 'ACTIVE' });
    expect(mockSent).toEqual([['report', 2, mockAnswer], ['report', 9, mockAnswer]]);
});

test('an unanswered report is not sent', async () => {
    mockAnswer = '[MOCK AI RESPONSE] Processed prompt: "You are"...';
    await new CfoWorker(prisma).analyzeExpenses();
    expect(mockSent).toEqual([]);
});

test('a low wallet is told once, and again after it recovered and fell', async () => {
    mockAnswer = '[MOCK AI RESPONSE]';
    const worker = new CfoWorker(prisma);
    const hour = async (b) => { balance = b; mockSent.length = 0; await worker.analyzeExpenses(); return mockSent.map((s) => s[1]); };
    expect(await hour(1)).toEqual([2, 9]);
    expect(await hour(1)).toEqual([]);
    expect(await hour(1000)).toEqual([]);
    expect(await hour(1)).toEqual([2, 9]);
});

test('nothing runs while the launch edition is on', async () => {
    launchEdition = true; balance = 0;
    expect(await new CfoWorker(prisma).analyzeExpenses()).toBeNull();
    expect(generateText).not.toHaveBeenCalled();
    expect(mockSent).toEqual([]);
});
