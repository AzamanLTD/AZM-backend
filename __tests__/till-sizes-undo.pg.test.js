'use strict';

/**
 * The till names a branch and a size, priced by the basket's own code, and a cash
 * sale can be undone once, with a reason, on real PostgreSQL through the real routes.
 */
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `till-${Date.now()}-${(mockUuid += 1)}` }));

const { openShopApp, unique } = require('./helpers/shopApp');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const SIZES = [{ name: 'S' }, { name: 'M', priceDeltaGhs: '10.00' }];

run('the till: branch, size and undo (PostgreSQL)', () => {
    let world; let db; let shop; let cashier; let manager;
    beforeAll(async () => {
        world = await openShopApp((app) => {
            app.use('/api/business-os', require('../routes/businessOSPosRoutes'));
            app.use('/api/business-os', require('../routes/businessOSRoutes'));
            app.use('/api/storefront', require('../routes/storefrontCheckoutIntegrityRoutes'));
            app.use('/api/storefront', require('../routes/storefrontRoutes'));
        });
        db = world.db;
        await db.$executeRawUnsafe('INSERT INTO "GlobalSettings" ("id", "updatedAt", "posCashTillEnabled") VALUES (1, now(), true) ON CONFLICT ("id") DO UPDATE SET "posCashTillEnabled" = true');
        shop = await world.shop({ branches: 2 });
        cashier = await world.staff(shop.biz, ['orders.view', 'orders.manage']);
        manager = await world.staff(shop.biz, ['orders.view', 'orders.manage', 'orders.refund']);
    }, 120000);
    afterAll(async () => {
        await db?.$executeRawUnsafe('UPDATE "GlobalSettings" SET "posCashTillEnabled" = false WHERE id = 1');
        await world?.close();
    }, 120000);

    const sell = (items, more = {}, who = cashier) => world.call(who, 'post', '/business-os/pos/order', {
        items: items.map(([product, quantity, variants]) => ({ productId: product.id, quantity, ...(variants ? { variants } : {}) })), cashGiven: '1000.00', idempotencyKey: unique(), ...more,
    });
    const undo = (order, reason, who = manager) => world.call(who, 'post', `/business-os/pos/orders/${order.id}/undo`, { reason });
    const row = (product) => db.businessProduct.findUnique({ where: { id: product.id } });

    test('a size is asked for, priced as in the basket, written down and taken from its own stock', async () => {
        const tee = await world.product(shop.biz, { name: 'Tee', variants: SIZES, stockQty: 3, sizeStock: { group: 'Size', left: { S: 1, M: 2 } }, modifierGroups: [{ name: 'Print', options: [{ name: 'Name', priceDeltaGhs: '5.50' }] }] });
        const none = await sell([[tee, 1]]);
        expect([none.status, none.body.code]).toEqual([400, 'INVALID_PRODUCT_OPTIONS']);
        expect((await sell([[tee, 1, { Size: 'XL' }]])).body.code).toBe('INVALID_PRODUCT_OPTIONS');

        const chosen = { Size: 'M', Print: 'Name' };
        const sold = await sell([[tee, 2, chosen]], { locationId: shop.places[1].id });
        expect(sold.status).toBe(201);
        expect(sold.body).toMatchObject({ computedGrand: '121.00', lines: [{ quantity: 2, unitPrice: '60.50', variants: { Size: 'M' } }] });
        expect(sold.body.lines[0].name).toContain('Size: M');
        const basket = await world.buy(await world.user(), shop.biz, [[await world.product(shop.biz, { variants: SIZES, modifierGroups: tee.modifierGroups }), 2, chosen]]);
        expect(Number(basket.order.amountGhs)).toBe(121);

        expect(await row(tee)).toMatchObject({ stockQty: 1, sizeStock: { left: { S: 1, M: 0 } } });
        expect(await db.businessOrder.findUnique({ where: { id: sold.body.order.id }, include: { items: true } })).toMatchObject({ locationId: shop.places[1].id, items: [{ variants: { Size: 'M' } }] });
        const gone = await sell([[tee, 1, { Size: 'M' }]]);
        expect([gone.status, gone.body.code, gone.body.size]).toEqual([409, 'POS_INSUFFICIENT_STOCK', 'M']);
    });

    test('the same key with another size is another request', async () => {
        const tee = await world.product(shop.biz, { variants: SIZES });
        const key = { idempotencyKey: unique() };
        const first = await sell([[tee, 1, { Size: 'S' }]], key);
        const again = await sell([[tee, 1, { Size: 'S' }]], key);
        expect([first.status, again.status, again.body.duplicate]).toEqual([201, 200, true]);
        expect(again.body.lines[0].variants).toEqual({ Size: 'S' });
        expect((await sell([[tee, 1, { Size: 'M' }]], key)).status).toBe(400);
    });

    test('an option with no cedi price refuses the sale', async () => {
        const mug = await world.product(shop.biz, { name: 'Mug', priceUsdc: '3', variants: [{ name: 'Big', priceDelta: 2 }] });
        const res = await sell([[mug, 1, { Size: 'Big' }]]);
        expect([res.status, res.body.code, res.body.productIds]).toEqual([422, 'GHS_OPTION_PRICE_UNAVAILABLE', [mug.id]]);
    });

    test('a product kept at one branch is sold there, and the branch is asked for only when there are several', async () => {
        const here = await world.product(shop.biz, { name: 'Local', locationId: shop.places[0].id });
        const unnamed = await sell([[here, 1]]);
        expect([unnamed.status, unnamed.body.code]).toEqual([422, 'BRANCH_REQUIRED']);
        expect((await sell([[here, 1]], { locationId: shop.places[1].id })).status).toBe(400);
        expect((await sell([[here, 1]], { locationId: shop.places[0].id })).status).toBe(201);

        const one = await world.shop({ pay: false });
        const only = await world.product(one.biz, { locationId: one.places[0].id });
        const sold = await sell([[only, 1]], {}, one.owner);
        expect(sold.status).toBe(201);
        expect((await db.businessOrder.findUnique({ where: { id: sold.body.order.id } })).locationId).toBe(one.places[0].id);
        // Another business's branch is not a branch.
        expect((await sell([[only, 1]], { locationId: shop.places[0].id }, one.owner)).status).toBe(400);
    });

    test('assigned cashiers sell at their own active outlet and undo only in the branch where they hold refunds', async () => {
        const [first, second] = shop.places;
        const clerk = await world.staff(shop.biz, []);
        const employee = await db.businessEmployee.findUnique({
            where: { businessProfileId_userId: { businessProfileId: shop.biz.id, userId: clerk.id } },
        });
        const grant = async (permission, locationId) => {
            const role = await db.businessRole.create({ data: {
                businessProfileId: shop.biz.id, key: unique(), label: permission, permissions: [permission],
            } });
            return db.employeeRoleAssignment.create({ data: {
                employeeId: employee.id, businessProfileId: shop.biz.id, locationId, roleId: role.id,
            } });
        };
        const saleRight = await grant('orders.manage', first.id);
        await grant('orders.refund', second.id);
        const product = await world.product(shop.biz, { name: 'Outlet soap', stockQty: 4, locationId: first.id, sku: unique() });
        const other = await world.product(shop.biz, { name: 'Outlet soap', stockQty: 3, locationId: second.id });
        const shared = await world.product(shop.biz, { name: 'Outlet soap', stockQty: 5 });
        const get = path => world.call(clerk, 'get', '/business-os/' + path);
        const picker = () => get('pos/settlement?includeBranches=1');
        const profile = (await get('employees/me').expect(200)).body.employee;
        expect(profile.canUseTill).toBe(true);
        expect(profile.effectivePermissions).not.toContain('orders.manage');
        expect((await picker().expect(200)).body).toMatchObject({
            branchRequired: true, branches: [{ id: first.id, label: first.label }],
        });
        const shelves = 'pos/products?q=Outlet%20soap';
        await get(shelves).expect(400);
        await get(shelves + '&branchId=' + second.id).expect(403);
        const listed = (await get(shelves + '&branchId=' + first.id).expect(200)).body;
        expect(listed.products.map(p => p.id).sort()).toEqual([product.id, shared.id].sort());
        expect(listed.counts.all).toBe(2);
        const scan = 'retail/products/lookup?sku=' + product.sku + '&locationId=';
        expect((await get(scan + first.id).expect(200)).body.id).toBe(product.id);
        await get(scan + second.id).expect(403);
        const alias = locationId => world.call(clerk, 'post', '/business-os/pos/cash-sale', {
            items: [{ productId: shared.id, quantity: 1 }], locationId, cashReceived: '100.00', idempotencyKey: unique(),
        });
        await alias(second.id).expect(403);
        expect((await sell([[shared, 1]], {}, clerk)).status).toBe(400);
        expect((await sell([[other, 1]], { locationId: second.id }, clerk)).status).toBe(403);
        const sale = { locationId: first.id, idempotencyKey: unique() };
        const ring = () => sell([[product, 1]], sale, clerk);
        const sold = await ring();
        expect(sold.status).toBe(201);
        expect(sold.body.order.locationId).toBe(first.id);
        expect((await ring()).status).toBe(200);
        const wrongRefund = await world.call(clerk, 'post', '/business-os/pos/orders/' + sold.body.order.id + '/undo', {
            locationId: second.id, reason: 'Wrong branch',
        });
        expect(wrongRefund.status).toBe(403);
        expect((await row(product)).stockQty).toBe(3);
        expect((await row(shared)).stockQty).toBe(5);
        const elsewhere = await sell([[other, 1]], { locationId: second.id });
        expect((await undo(elsewhere.body.order, 'Wrong item', clerk)).status).toBe(200);
        expect((await row(other)).stockQty).toBe(3);
        // A revoked shift cannot recover a receipt using its old request key,
        // even if the person's older stored grants include orders.manage.
        await db.businessEmployee.update({ where: { id: employee.id }, data: { permissions: ['orders.manage'] } });
        await db.employeeRoleAssignment.update({ where: { id: saleRight.id }, data: { locationId: second.id } });
        expect((await ring()).status).toBe(403);
        await db.businessRole.update({ where: { id: saleRight.roleId }, data: { archivedAt: new Date() } });
        await picker().expect(403);
        expect((await get('employees/me').expect(200)).body.employee.canUseTill).toBe(false);
    });

    test('undo never credits a shelf moved to another branch after the sale', async () => {
        const soap = await world.product(shop.biz, { stockQty: 4, locationId: shop.places[0].id });
        const sold = await sell([[soap, 1]], { locationId: shop.places[0].id });
        expect(sold.status).toBe(201);
        await db.businessProduct.update({ where: { id: soap.id }, data: { locationId: shop.places[1].id } });
        const reversed = await undo(sold.body.order, 'Returned at original outlet');
        expect(reversed.body).toMatchObject({ putBack: [], countByHand: [{ productId: soap.id, units: 1 }] });
        expect((await row(soap)).stockQty).toBe(3);
    });

    test('the till sees what its branch sells, without what the shop paid', async () => {
        const there = await world.product(shop.biz, { name: 'Zebra there', locationId: shop.places[1].id, costPriceGhs: '3.00' });
        await world.product(shop.biz, { name: 'Zebra hidden', isActive: false });
        const at = async (place) => (await world.call(cashier, 'get', `/business-os/pos/products?q=zebra&branchId=${place.id}`)).body.products;
        expect(await at(shop.places[0])).toEqual([]);
        const [found] = await at(shop.places[1]);
        expect(found).toMatchObject({ id: there.id, priceGhs: '45.00', branch: { id: shop.places[1].id }, variants: [] });
        expect(JSON.stringify(found)).not.toMatch(/cost|supplier/i);
        expect((await world.call(await world.staff(shop.biz, ['retail.view']), 'get', '/business-os/pos/products')).status).toBe(403);
    });

    test('somebody who only looks after the stock finds a product by its code; what it cost needs a stock right', async () => {
        await world.product(shop.biz, { name: 'Coded', barcode: '900100', costPriceGhs: '3.00', variants: SIZES });
        const look = async (rights) => world.call(await world.staff(shop.biz, rights), 'get', '/business-os/retail/products/lookup?barcode=900100');
        const keeper = await look(['retail.view']);
        expect(keeper.status).toBe(200);
        expect(keeper.body).toMatchObject({ name: 'Coded', variants: SIZES, stockBySize: null });
        expect(Number(keeper.body.costPriceGhs)).toBe(3);
        const till = await look(['orders.view']);
        expect(till.status).toBe(200);
        expect(till.body).not.toHaveProperty('costPriceGhs');
        expect((await look(['shifts.view'])).status).toBe(403);
    });

    test('a sale is undone once, with a reason: the stock and the income go back, the row stays', async () => {
        const tee = await world.product(shop.biz, { name: 'Tee', variants: SIZES, stockQty: 4, sizeStock: { group: 'Size', left: { S: 2, M: 2 } } });
        const cap = await world.product(shop.biz, { name: 'Cap', stockQty: 5 });
        const bag = await world.product(shop.biz, { name: 'Bag' });
        const { order } = (await sell([[tee, 1, { Size: 'M' }], [cap, 2], [bag, 1]])).body;
        await db.businessProduct.update({ where: { id: bag.id }, data: { stockQty: 7 } });

        expect((await undo(order, 'Wrong item', cashier)).status).toBe(403);
        expect((await undo(order, ' ')).body.code).toBe('REASON_REQUIRED');
        const other = await world.shop({ pay: false });
        expect((await undo(order, 'Mine now', other.owner)).body.code).toBe('SALE_NOT_FOUND');

        const both = await Promise.all([undo(order, 'Wrong item'), undo(order, 'Wrong item')]);
        expect(both.map((r) => [r.status, r.body.already]).sort()).toEqual([[200, false], [200, true]]);
        const { body } = both.find((r) => !r.body.already);
        expect(body).toMatchObject({ giveBackGhs: '190.00', order: { id: order.id, status: 'CANCELLED', undone: { reason: 'Wrong item' } }, countByHand: [] });
        expect(body.putBack.map((one) => [one.productId, one.size, one.units])).toEqual(expect.arrayContaining([[tee.id, 'M', 1], [cap.id, null, 2]]));

        expect(await row(tee)).toMatchObject({ stockQty: 4, sizeStock: { left: { S: 2, M: 2 } } });
        expect(await world.stock(cap)).toBe(5);
        // Not counted when it was sold, so nothing was taken and nothing goes back.
        expect(await world.stock(bag)).toBe(7);
        const book = await db.businessLedgerEntry.findMany({ where: { sourceId: order.id }, orderBy: { createdAt: 'asc' } });
        expect(book.map((entry) => entry.amountGhs.toFixed(2))).toEqual(['190.00', '-190.00']);
        expect(await db.businessOrder.findUnique({ where: { id: order.id } })).toMatchObject({ status: 'CANCELLED', cancelReason: 'TILL_UNDONE', cancelNote: 'Wrong item', cancelledById: manager.id });

        const { body: history } = await world.call(shop.owner, 'get', `/business-os/retail/stock-movements?productId=${cap.id}`);
        expect(history.movements.map((one) => [one.kind, one.ref, one.lines[0].change])).toEqual([['ADJUST', order.orderRef, 2], ['SALE_TILL', order.orderRef, -2]]);
    });

    test('the ingredients a sale took go back too, and an online order is not undone here', async () => {
        const plate = await world.product(shop.biz, { name: 'Plate' });
        const rice = await db.inventoryItem.create({ data: { businessProfileId: shop.biz.id, name: 'Rice', unit: 'kg', currentStock: 10, costPerUnit: 1 } });
        await db.recipeIngredient.create({ data: { productId: plate.id, inventoryItemId: rice.id, quantityRequired: 0.5 } });
        const { order } = (await sell([[plate, 3]])).body;
        const left = async () => (await db.inventoryItem.findUnique({ where: { id: rice.id } })).currentStock;
        expect(await left()).toBe(8.5);
        expect((await undo(order, 'Not cooked')).status).toBe(200);
        expect(await left()).toBe(10);

        const online = await world.buy(await world.user(), shop.biz, [[await world.product(shop.biz), 1]]);
        expect((await undo(online.order, 'No')).body.code).toBe('SALE_NOT_FOUND');
    });
});
