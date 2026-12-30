const { peopleWorld } = require('./helpers/peopleWorld');
const { registerUnits } = require('../services/businessOS/unitReceipts');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
run('branch stock transfers (real PostgreSQL and Business OS router)', () => {
    jest.setTimeout(60000);
    const w = peopleWorld('stocktransfer');
    const route = '/retail/stock-transfers';
    let owner, biz, from, to, origin, destination, draft;
    const branch = label => w.db.businessLocation.create({ data: { businessProfileId: biz.id, label, address: label } });
    const product = (location, sku, stockQty) => w.db.businessProduct.create({ data: {
        businessProfileId: biz.id, locationId: location?.id, name: 'Shirt', slug: biz.id + '-' + sku,
        sku, barcode: '0010010', stockQty, imageUrls: [],
    } });
    const read = (actor = owner) => w.call(actor, 'get', route);
    const send = (args = {}, actor = owner) => w.call(actor, 'post', route, { ...draft, ...args });
    const action = (id, args = {}, actor = owner) => w.call(actor, 'post', route + '/' + id + '/actions', {
        kind: 'RECEIVE', quantity: 2, expectedRemaining: 5, requestId: 'receive-001', ...args,
    });
    const stocks = async () => (await w.db.businessProduct.findMany({
        where: { id: { in: [from.id, to.id] } }, orderBy: { sku: 'asc' },
    })).map(p => p.stockQty);
    const edit = (p, data) => w.db.businessProduct.update({ where: { id: p.id }, data });
    const clean = async () => {
        const shops = await w.db.businessProfile.findMany({
            where: { bizId: { startsWith: 'BIZ-stocktransfer-' } }, select: { id: true },
        });
        const where = { businessProfileId: { in: shops.map(s => s.id) } };
        await w.db.stockTransferAction.deleteMany({ where });
        await w.db.stockTransfer.deleteMany({ where });
        await w.db.businessOrder.deleteMany({ where });
        await w.db.employeeRoleAssignment.deleteMany({ where });
        await w.db.businessRole.deleteMany({ where });
        await w.clean();
    };
    beforeAll(w.start);
    beforeEach(async () => {
        await clean();
        ({ owner, biz } = await w.business('RETAIL'));
        origin = await branch('Accra');
        destination = await branch('Tema');
        from = await product(origin, 'A1', 7);
        to = await product(destination, 'B1', 1);
        draft = {
            fromLocationId: origin.id, toLocationId: destination.id, fromProductId: from.id, toProductId: to.id,
            fromSku: from.sku, toSku: to.sku, barcode: from.barcode, quantity: 5, requestId: 'dispatch-001',
        };
    });
    afterAll(async () => { await clean(); await w.stop(); });

    test('dispatch, partial receipt and physical return balance both shelves, even after lost replies', async () => {
        const results = await Promise.all([send(), send()]);
        expect(results.map(r => r.status)).toEqual([200, 200]);
        expect(results.map(r => r.body.replayed).sort()).toEqual([false, true]);
        const { id } = results[0].body.transfer;
        expect(results[1].body.transfer.id).toBe(id);
        expect(await stocks()).toEqual([2, 1]);
        expect((await read()).body.transfers).toEqual([expect.objectContaining({
            id, fromLabel: 'Accra', toLabel: 'Tema', remainingQty: 5, receivedQty: 0, returnedQty: 0,
        })]);
        await send({ quantity: 4 }).expect(409);
        const received = await action(id).expect(200);
        expect(received.body).toMatchObject({
            businessProfileId: biz.id, replayed: false, requestId: 'receive-001',
            transfer: { receivedQty: 2, returnedQty: 0, remainingQty: 3 },
        });
        expect(await stocks()).toEqual([2, 3]);
        await action(id, { requestId: 'stale-receive' }).expect(409);
        await action(id, { kind: 'RETURN' }).expect(409);
        await action(id, { kind: 'RETURN', expectedRemaining: 3, quantity: 4, requestId: 'too-many' }).expect(400);
        await action(id, { kind: 'RETURN', expectedRemaining: 3, quantity: 3, requestId: 'return-001' }).expect(200);
        expect((await action(id)).body).toMatchObject({ replayed: true, transfer: { remainingQty: 0, returnedQty: 3 } });
        await action(id, { requestId: 'late-receive' }).expect(409);
        expect(await stocks()).toEqual([5, 3]);
        expect((await read()).body.transfers[0]).toMatchObject({ remainingQty: 0, receivedQty: 2, returnedQty: 3 });
        const actions = await w.db.stockTransferAction.findMany({ where: { transferId: id }, orderBy: { kind: 'asc' } });
        expect(actions.map(a => [a.kind, a.actorId, a.beforeQty, a.afterQty])).toEqual([
            ['DISPATCH', owner.id, 7, 2], ['RECEIVE', owner.id, 1, 3], ['RETURN', owner.id, 2, 5],
        ]);
        expect(await w.recordsOf(biz, 'RETAIL_STOCK_ADJUSTED')).toHaveLength(3);
        const history = await w.call(owner, 'get', '/retail/stock-movements').expect(200);
        expect(history.body.movements.map(m => m.transferKind).sort()).toEqual(['DISPATCH', 'RECEIVE', 'RETURN']);
    });

    test('parallel dispatches and conflicting actions cannot spend the same units twice', async () => {
        const attempts = await Promise.all([send(), send({ requestId: 'dispatch-002' })]);
        expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
        const { id } = attempts.find(r => r.status === 200).body.transfer;
        const decisions = await Promise.all([action(id), action(id, { requestId: 'return-002', kind: 'RETURN' })]);
        expect(decisions.map(r => r.status).sort()).toEqual([200, 409]);
        expect((await read()).body.transfers[0].remainingQty).toBe(3);
        expect((await stocks()).reduce((a, b) => a + b)).toBe(5);
    });

    describe('optional unit evidence', () => {
        const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map(s => 'SN-Transfer-' + s);
        // These units are already counted on the fixtures' shelves. Seed only
        // their receipt evidence, through the same register used by purchasing.
        function register(serialNumbers, p = from, location = origin, shop = biz) {
            const itemId = shop.id + '-' + p.id + '-' + serialNumbers[0];
            return w.db.$transaction(tx => registerUnits(tx, {
                businessProfileId: shop.id, receivedAt: new Date(), poNumber: 'PO-TRANSFER',
                names: new Map([[itemId, p.name]]),
                lines: [{
                    itemId, productId: p.id, before: 0,
                    receiptTrace: { serialNumbers, locationId: location.id, locationName: location.label },
                }],
            }));
        }
        const privateEvidence = body => expect(JSON.stringify(body)).not.toMatch(/SN-Transfer-/i);
        const reject = async (request, status, code) => {
            const { body } = await request.expect(status);
            expect(body.code).toBe(code);
            privateEvidence(body);
        };
        const invalid = request => reject(request, 400, 'INVALID_TRANSFER_SERIALS');
        const unavailable = request => reject(request, 409, 'SERIAL_UNAVAILABLE');
        const used = request => reject(request, 409, 'TRANSFER_REF_USED');
        const rescan = (...numbers) => numbers.reverse().map(s => s.toLowerCase());

        test('partial delivery and return move only the scanned units and keep retries independent of scan order', async () => {
            await register([a, b, c, d, e]);
            const dispatch = serialNumbers => send({ serialNumbers, quantity: 4 });
            const sent = (await dispatch([a, b, c, d]).expect(200)).body;
            privateEvidence(sent);
            const { id } = sent.transfer;
            expect(sent.transfer.serialsRequired).toBe(true);
            const desk = (await read().expect(200)).body;
            expect(desk).toMatchObject({ serialsAllowed: true, transfers: [{ id, serialsRequired: true, remainingQty: 4 }] });
            privateEvidence(desk);
            expect(await stocks()).toEqual([3, 1]);
            const receive = serialNumbers => action(id, { expectedRemaining: 4, serialNumbers });
            await invalid(receive());
            await invalid(receive([a]));
            await unavailable(receive([a, e]));
            const received = (await receive([c, a]).expect(200)).body;
            expect(received.transfer).toMatchObject({ receivedQty: 2, remainingQty: 2 });
            privateEvidence(received);
            expect(await stocks()).toEqual([3, 3]);
            const putBack = serialNumbers => action(id, {
                kind: 'RETURN', expectedRemaining: 2, requestId: 'return-serials', serialNumbers,
            });
            await invalid(putBack());
            await unavailable(putBack([a, b]));
            const returned = (await putBack(rescan(b, d)).expect(200)).body;
            expect(returned.transfer).toMatchObject({ receivedQty: 2, returnedQty: 2, remainingQty: 0 });
            privateEvidence(returned);
            for (const retry of [dispatch(rescan(a, b, c, d)), receive(rescan(c, a)), putBack([b, d])]) {
                const { body } = await retry.expect(200);
                expect(body).toMatchObject({ replayed: true, transfer: { id, remainingQty: 0 } });
                privateEvidence(body);
            }
            await used(dispatch([a, b, c, e]));
            await used(receive([a, d]));
            await used(putBack([a, b]));
            expect(await stocks()).toEqual([5, 3]);
            const records = await w.recordsOf(biz, 'RETAIL_STOCK_ADJUSTED');
            expect(records).toHaveLength(3);
            privateEvidence(records);
            privateEvidence((await w.call(owner, 'get', '/retail/stock-movements').expect(200)).body);
            const persisted = await w.db.$queryRaw`
                SELECT "requestId", "serialKey" FROM "ShopTransferUnit"
                WHERE "businessProfileId" = ${biz.id} ORDER BY "requestId", "serialKey"`;
            expect(persisted).toEqual([
                ...[a, b, c, d].map(s => ({ requestId: draft.requestId, serialKey: s.toUpperCase() })),
                ...[a, c].map(s => ({ requestId: 'receive-001', serialKey: s.toUpperCase() })),
                ...[b, d].map(s => ({ requestId: 'return-serials', serialKey: s.toUpperCase() })),
            ]);

            // A receipt at Tema changes both product ID and branch. The original
            // shop receipt alone no longer proves the unit is on the Accra shelf.
            const again = number => send({ quantity: 1, serialNumbers: [number], requestId: 'dispatch-again' });
            await unavailable(again(a));
            await again(b).expect(200);
            const reverse = number => send({
                fromProductId: to.id, fromLocationId: destination.id, fromSku: to.sku,
                toProductId: from.id, toLocationId: origin.id, toSku: from.sku,
                quantity: 1, serialNumbers: [number], requestId: 'dispatch-reverse',
            });
            await unavailable(reverse(d));
            await reverse(a).expect(200);
            expect(await stocks()).toEqual([4, 2]);
        });

        test('malformed evidence or units outside this shop, branch or product never change stock', async () => {
            await register([a, b]);
            await register([c], await product(origin, 'A2', 1));
            // Keep the product reference identical on these historical rows
            // to prove that branch and business checks each stand alone.
            await register([d], from, destination);
            const other = await w.business('RETAIL');
            await register([e], from, origin, other.biz);
            for (const serialNumbers of [a, [a], [a, 42], [a, ' '], [a, a.toLowerCase()], [a, 'x'.repeat(65)]]) {
                await invalid(send({ quantity: 2, serialNumbers }));
            }
            for (const wrong of [c, d, e, 'SN-Transfer-unknown']) {
                await unavailable(send({ quantity: 2, serialNumbers: [a, wrong] }));
            }
            expect(await stocks()).toEqual([7, 1]);
            expect((await read().expect(200)).body.transfers).toEqual([]);
            expect(await w.recordsOf(biz, 'RETAIL_STOCK_ADJUSTED')).toHaveLength(0);
            await send({ quantity: 2, serialNumbers: [a, b] }).expect(200);
        });

        test('a unit cannot be dispatched twice or received against another open transfer', async () => {
            await register([a, b]);
            const one = (requestId, number) => send({ quantity: 1, serialNumbers: [number], requestId });
            // Both requests would fit the shelf quantity. Only the unit conflicts.
            const results = await Promise.all([one('shipment-first', a), one('shipment-second', a.toLowerCase())]);
            expect(results.map(r => r.status).sort()).toEqual([200, 409]);
            const refused = results.find(r => r.status === 409).body;
            expect(refused.code).toBe('SERIAL_UNAVAILABLE');
            privateEvidence(refused);
            const { id } = results.find(r => r.status === 200).body.transfer;
            await one('shipment-third', b).expect(200);
            const receive = number => action(id, { quantity: 1, expectedRemaining: 1, serialNumbers: [number] });
            await unavailable(receive(b));
            expect(await stocks()).toEqual([5, 1]);
            await receive(a).expect(200);
            expect(await stocks()).toEqual([5, 2]);
            expect((await read().expect(200)).body.transfers).toHaveLength(2);
        });

        test('a quantity-only shipment cannot gain serials at receipt or return', async () => {
            await register([a, b]);
            const { id } = (await send().expect(200)).body.transfer;
            await invalid(action(id, { serialNumbers: [a, b] }));
            await invalid(action(id, { kind: 'RETURN', serialNumbers: [a, b] }));
            expect(await stocks()).toEqual([2, 1]);
            await action(id).expect(200);
            expect(await stocks()).toEqual([2, 3]);
        });

        test('a serial without a proven size cannot be assigned to a size at dispatch', async () => {
            await register([a]);
            const sized = S => ({ variants: [{ name: 'S' }, { name: 'M' }], sizeStock: { group: 'Size', left: { S, M: 0 } } });
            await edit(from, sized(7));
            await edit(to, sized(1));
            const choice = { sizeGroup: 'Size', size: 'S', quantity: 1 };
            await invalid(send({ ...choice, serialNumbers: [a] }));
            expect(await stocks()).toEqual([7, 1]);
            await send(choice).expect(200);
        });
    });

    test('retail management is required at each end, including on retries and previously visible transfers', async () => {
        const manager = await w.staff(biz, 'MANAGER', { permissions: ['retail.manage'] });
        const extra = await branch('Other');
        await product(extra, 'C1', 3);
        const role = await w.db.businessRole.create({ data: {
            businessProfileId: biz.id, key: 'stock', label: 'Transfer', permissions: ['retail.manage'],
        } });
        const grant = locationId => w.db.employeeRoleAssignment.create({ data: {
            employeeId: manager.row.id, businessProfileId: biz.id, locationId, roleId: role.id,
        } });
        await grant(origin.id);
        await read(manager).expect(403);
        await send({}, manager).expect(403);
        const second = await grant(destination.id);
        const desk = await read(manager).expect(200);
        expect(desk.body.products.map(p => p.id).sort()).toEqual([from.id, to.id].sort());
        const transfer = (await send({}, manager).expect(200)).body.transfer;
        await send().expect(409);
        await w.db.employeeRoleAssignment.delete({ where: { id: second.id } });
        await send({}, manager).expect(403);
        await action(transfer.id, {}, manager).expect(403);
        const other = await w.business('RETAIL');
        await action(transfer.id, {}, other.owner).expect(404);
        expect((await read(other.owner)).body.transfers).toEqual([]);
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'FOOD_BEVERAGE' } });
        await read().expect(403);
        expect(await stocks()).toEqual([2, 1]);
    });

    test('scanning a shared barcode needs one matching shelf or an exact SKU and branch rights', async () => {
        const lookup = (query, person = owner) => w.call(person, 'get', '/retail/products/lookup?' + new URLSearchParams(query));
        const barcode = from.barcode;
        const ambiguous = await lookup({ barcode }).expect(409);
        expect(ambiguous.body.code).toBe('AMBIGUOUS_BARCODE');
        expect(ambiguous.body).not.toHaveProperty('stockQty');
        expect((await lookup({ barcode, sku: from.sku }).expect(200)).body.id).toBe(from.id);
        expect((await lookup({ barcode, locationId: destination.id }).expect(200)).body.id).toBe(to.id);
        await lookup({ barcode, sku: to.sku, locationId: origin.id }).expect(404);
        await lookup({ barcode: 'wrong', sku: from.sku }).expect(404);
        await lookup({ 'barcode[not]': 'anything' }).expect(400);
        const clerk = await w.staff(biz, 'STAFF', { permissions: ['retail.manage'] });
        const role = await w.db.businessRole.create({ data: {
            businessProfileId: biz.id, key: 'branch-till', label: 'Till', permissions: ['orders.view'],
        } });
        await w.db.employeeRoleAssignment.create({ data: {
            businessProfileId: biz.id, employeeId: clerk.row.id, roleId: role.id, locationId: origin.id,
        } });
        await lookup({ barcode }, clerk).expect(400);
        const till = await lookup({ barcode, locationId: origin.id }, clerk).expect(200);
        expect(till.body.id).toBe(from.id);
        expect(till.body).not.toHaveProperty('costPriceGhs');
        await lookup({ barcode, locationId: destination.id }, clerk).expect(403);
        await product(null, 'shared', 2);
        await lookup({ barcode, locationId: origin.id }).expect(409);
        await w.db.businessLocation.update({ where: { id: destination.id }, data: { isActive: false } });
        await lookup({ sku: to.sku, locationId: destination.id }).expect(403);
        await lookup({ sku: to.sku }).expect(404);
    });

    test('only tracked matching branch products can move, and a changed destination allows only physical return', async () => {
        const shared = await product(null, 'shared', 4);
        const unknown = await product(origin, 'unknown', null);
        const noCode = await product(origin, 'no-code', 4);
        await edit(noCode, { barcode: null });
        const desk = await read().expect(200);
        expect(desk.body.products.map(p => p.id).sort()).toEqual([from.id, to.id].sort());
        for (const p of [shared, unknown, noCode]) {
            await send({ fromProductId: p.id, fromSku: p.sku, quantity: 1 }).expect(409);
        }
        for (const quantity of [0, -1, 0.5, '1', 1000001]) await send({ quantity }).expect(400);
        await send({ fromSku: 'other' }).expect(409);
        await send({ toLocationId: origin.id }).expect(400);
        await edit(to, { barcode: 'different' });
        await send().expect(409);
        await edit(to, { barcode: from.barcode });
        const { id } = (await send().expect(200)).body.transfer;
        await edit(to, { sku: 'renamed' });
        await action(id).expect(409);
        await action(id, { kind: 'RETURN', quantity: 5, requestId: 'returned-all' }).expect(200);
        expect(await stocks()).toEqual([7, 1]);
        await w.db.businessLocation.update({ where: { id: destination.id }, data: { isActive: false } });
        await send().expect(403);
    });

    test('a sale already held for a customer cannot also be sent to the other branch', async () => {
        const buyer = await w.user('buyer');
        await w.db.businessOrder.create({ data: {
            businessProfileId: biz.id, customerId: buyer.id, status: 'AWAITING_PAYMENT', orderRef: 'ORD-ST-' + Date.now(),
            title: from.name, currency: 'GHS', amountGhs: '60.00',
            items: { create: [{ productId: from.id, name: from.name, quantity: 3, unitPriceGhs: '20.00', lineTotalGhs: '60.00' }] },
        } });
        expect(await stocks()).toEqual([4, 1]);
        await send().expect(409);
        await send({ quantity: 4 }).expect(200);
        expect(await stocks()).toEqual([0, 1]);
    });

    test('size identity and counts are preserved at dispatch, receipt and return', async () => {
        const sized = (S, M) => ({ variants: [{ name: 'S' }, { name: 'M' }], sizeStock: { group: 'Size', left: { S, M } } });
        await edit(from, sized(1, 6));
        const choice = { size: 'M', sizeGroup: 'Size' };
        await send(choice).expect(409);
        await edit(to, sized(1, 0));
        await send().expect(409);
        await send({ ...choice, size: 'S' }).expect(409);
        const answer = await send(choice).expect(200);
        const { id } = answer.body.transfer;
        expect(answer.body.transfer).toMatchObject(choice);
        await action(id).expect(200);
        await action(id, { kind: 'RETURN', expectedRemaining: 3, quantity: 3, requestId: 'return-003' }).expect(200);
        expect(await stocks()).toEqual([5, 3]);
        const products = (await read()).body.products;
        const counts = p => Object.fromEntries(products.find(row => row.id === p.id).sizes.map(s => [s.name, s.left]));
        expect(counts(from)).toEqual({ S: 1, M: 4 });
        expect(counts(to)).toEqual({ S: 1, M: 2 });
    });
});
