'use strict';

/**
 * The money phase: one number says how Azaman takes part in money. It only takes
 * a refusal away, never goes further than this release can, and anything unclear
 * is phase 1.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { PHASE, HIGHEST, effectivePhase, moneyPhase, phaseReached } = require('../services/moneyPhase');
const { untilPhase } = require('../middleware/externalPaymentsOnly');
const { MONEY_ACTIONS, moneyActions } = require('../services/moneyActions');
const { updateLaunchEdition, getLaunchEdition } = require('../services/earlyAccess/launchEdition');

const saying = (phase) => ({ launchEditionSetting: { findUnique: jest.fn(async () => (phase === undefined ? null : { launchEdition: true, lockedFeatures: [], moneyPhase: phase })) } });
const failing = (err) => ({ launchEditionSetting: { findUnique: async () => { throw err; } } });

describe('which phase it is', () => {
    test('this release keeps records only, whatever is stored', async () => {
        expect(HIGHEST).toBe(PHASE.RECORDS);
        const db = saying(3);
        expect(await moneyPhase(db)).toBe(1);
        expect(db.launchEditionSetting.findUnique).not.toHaveBeenCalled();
        expect((await getLaunchEdition(db))).toMatchObject({ moneyPhase: 1, storedMoneyPhase: 3, highestMoneyPhase: 1 });
    });

    test('a later release goes as far as the choice, and never further than itself', async () => {
        expect(await moneyPhase(saying(2), 3)).toBe(2);
        expect(await moneyPhase(saying(3), 2)).toBe(2);
        expect([await phaseReached(saying(2), 3, 3), await phaseReached(saying(3), 3, 3)]).toEqual([false, true]);
    });

    test('anything unclear is phase 1', async () => {
        for (const odd of [undefined, null, 0, 4, 1.5, '3']) expect(effectivePhase(odd, 3)).toBe(1);
        expect(await moneyPhase(saying(undefined), 3)).toBe(1);
        expect(await moneyPhase(failing(new Error('connection reset')), 3)).toBe(1);
        expect(await moneyPhase({}, 3)).toBe(1);
    });
});

describe('a route that waits for a phase', () => {
    const ask = (first, highest, db) => {
        const app = express();
        app.set('prisma', db);
        app.post('/pay', untilPhase(first, highest), (req, res) => res.json({ paid: true }));
        return request(app).post('/pay');
    };

    test('is refused before it and runs from it on', async () => {
        const early = await ask(3, 3, saying(2));
        expect([early.status, early.body.code]).toEqual([403, 'EXTERNAL_PAYMENT_REQUIRED']);
        expect((await ask(3, 3, saying(3))).body).toEqual({ paid: true });
        expect((await ask(2, 3, saying(2))).body).toEqual({ paid: true });
    });

    test('is refused when the release cannot do it, or the phase cannot be read', async () => {
        expect((await ask(3, 1, saying(3))).status).toBe(403);
        expect((await ask(3, 3, failing(new Error('connection reset')))).status).toBe(403);
    });

    test('what a page is told follows the same phase', () => {
        // Cancelling a trip takes money from nobody: it is open from phase 1 on.
        for (const phase of [1, 2]) expect(Object.entries(moneyActions(undefined, phase)).filter(([, open]) => open).map(([name]) => name)).toEqual(['tripCancel']);
        expect(Object.values(moneyActions(undefined, 3))).toEqual(Object.keys(MONEY_ACTIONS).map(() => true));
    });
});

describe('choosing it', () => {
    const change = (body) => updateLaunchEdition({ ...saying(1), $transaction: async () => { throw new Error('nothing may be written'); } }, { adminId: 1, body });

    test('a phase this release cannot do is refused, and so is anything that is not one', async () => {
        await expect(change({ moneyPhase: 2 })).rejects.toMatchObject({ code: 'PHASE_NOT_READY', status: 409 });
        for (const moneyPhase of [0, 4, '1', null, 1.5]) await expect(change({ moneyPhase })).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    });

    test('the launch edition does not change it', async () => {
        const db = saying(1);
        const upsert = jest.fn(async ({ update }) => ({ launchEdition: false, lockedFeatures: [], moneyPhase: 1, ...update }));
        db.$transaction = (work) => work({ launchEditionSetting: { upsert }, auditLog: { create: async () => ({}) } });
        const after = await updateLaunchEdition(db, { adminId: 1, adminName: 'Ama', body: { launchEdition: false } });
        expect(upsert.mock.calls[0][0].update).not.toHaveProperty('moneyPhase');
        expect(after).toMatchObject({ launchEdition: false, moneyPhase: 1 });
    });
});

describe('jobs', () => {
    const none = async () => false;

    test('vaults: nothing is put in, and a matured one is still paid out', async () => {
        const VaultWorker = require('../workers/vaultWorker');
        const vault = { id: 'v1', userId: 1 };
        const db = { vault: { findMany: jest.fn(async ({ where }) => (where.maturityDate ? [vault] : [{ ...vault, id: 'due' }])) } };
        const service = { runAutoRule: jest.fn(async () => ({ ok: true })), completeMatured: jest.fn(async () => {}) };
        const worker = new VaultWorker(db, service, {});
        await worker._tick({ mayStart: none });
        expect(service.runAutoRule).not.toHaveBeenCalled();
        expect(service.completeMatured).toHaveBeenCalledWith(vault);
        await worker._tick();
        expect(service.runAutoRule).toHaveBeenCalledTimes(1);
    });

    test.each([['susuWorker', 'COLLECTING'], ['susuCycleSchedulerV2', 'COLLECTING_GRACE']])('%s: no cycle begins, and one that began is finished', async (file, underWay) => {
        const Worker = require(`../workers/${file}`);
        const findMany = jest.fn(async () => []);
        const worker = new Worker({ susuCycle: { findMany } }, { processCycle: jest.fn() });
        const states = async (options) => { await worker._tick(options); return findMany.mock.calls.pop()[0].where.OR.map((o) => o.status); };
        const waiting = await states({ mayStart: none });
        expect(waiting).toContain(underWay);
        expect(waiting).not.toContain('PENDING');
        expect(await states()).toEqual(expect.arrayContaining(['PENDING', underWay]));
    });

    test('every job that starts to move held money asks first', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'index.js'), 'utf8');
        const held = [...source.matchAll(/held\.register\('([^']+)'/g)].map((m) => m[1]).sort();
        expect(held).toEqual(['azm-auction', 'payout-batch', 'smart-route']);
        for (const call of ['vaultWorker', 'susuWorker', 'cycleSchedulerV2']) expect(source).toContain(`${call}._tick({ mayStart })`);
    });
});
