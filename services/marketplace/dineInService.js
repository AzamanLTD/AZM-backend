// services/marketplace/dineInService.js
'use strict';

const invoiceService = require('../businessInvoiceService');
const sharedBills = require('../sharedBillService');
const { refuseSecondPayment } = require('../outsidePayments/record');
const { tableLeft, tableTaken } = require('../tableState');
const { Prisma } = require('@prisma/client');
const {
    validateConfiguredProduct,
    configuredUnitPriceExact,
    normalizedSelection,
} = require('../storefrontProductConfigurationService');

const selectionLabel = (selection) => {
    const entries = Object.entries(selection || {});
    if (!entries.length) return '';
    return entries.map(([group, value]) => `${group}: ${(Array.isArray(value) ? value : [value]).join(', ')}`).join(' · ');
};

const {
    LEGACY_WALK_IN_AZAMAN_ID,
    walkInFail,
    normalizeGuestLabel,
    isWalkInTab,
    walkInCashOnly,
    lineAuthor,
    assertCustomerId,
} = require('../dineInWalkIn');

const SERIALIZABLE_RETRY_LIMIT = 3;
const SERIALIZABLE_BACKOFF_MS = 10;

const { isTransactionConflict: isSerializableConflict } = require('../../utils/transactionConflict');

const waitForSerializableRetry = (attempt) => new Promise((resolve) => {
    setTimeout(resolve, SERIALIZABLE_BACKOFF_MS * (2 ** attempt));
});

// Keep the canonical invoice service authoritative while allowing its payment
// transaction to participate in a larger interactive transaction. The proxy
// delegates all Prisma model access to the transaction client and replaces only
// $transaction so invoiceService.payInvoice executes on the existing transaction
// instead of opening a nested transaction.
const transactionScopedPrisma = (prisma, tx) => new Proxy(prisma, {
    get(target, property, receiver) {
        if (property === '$transaction') return async (callback) => callback(tx);
        if (property in tx) return tx[property];
        return Reflect.get(target, property, receiver);
    },
});

class DineInService {
    constructor(prisma, io) { this.prisma = prisma; this.io = io; }

    // Socket events about a tab go to its customer. A walk-in tab has none, so
    // nothing is emitted (never to a "user_null" room).
    _emitToCustomer(customerId, event, payload) {
        if (customerId == null) return;
        this.io?.to(`user_${customerId}`).emit(event, payload);
    }

    // Opens a tab for an Azaman customer (azamanId) or for a walk-in guest
    // without the app (walkIn: true). A walk-in tab has no customer: it is
    // labelled with guestLabel, or with its table's label when none is given,
    // and it settles in cash at the till.
    async openTab({ businessProfileId, azamanId, locationId, tableId, currency = null, walkIn = false, guestLabel = null }) {
        if (!businessProfileId) throw new Error('businessProfileId is required.');
        let tabCurrency = currency == null || currency === '' ? null : String(currency).trim().toUpperCase();
        if (tabCurrency !== null && !['GHS', 'USDC'].includes(tabCurrency)) {
            throw new Error('currency must be GHS or USDC.');
        }
        // The portal's placeholder sends no name and often no table: such a
        // tab is called "Walk-in" rather than refused, so the live portal
        // keeps working until it sends walkIn with a name or table.
        let fallbackLabel = null;
        if (azamanId === LEGACY_WALK_IN_AZAMAN_ID) {
            azamanId = null;
            walkIn = true;
            fallbackLabel = 'Walk-in';
        }
        const isWalkIn = walkIn === true;
        if (isWalkIn && azamanId) throw walkInFail('WALK_IN_WITH_CUSTOMER', 'A walk-in tab has no customer. Send walkIn or customerAzamanId, not both.');
        // A walk-in pays cash at the till, and cash here is cedis: the tab is
        // a GHS tab, so its lines carry confirmed cedi prices and the close
        // books cedi income. A legacy USDC tab would book the cedis as USDC.
        if (isWalkIn) {
            if (tabCurrency === 'USDC') throw walkInFail('WALK_IN_GHS_ONLY', 'A walk-in tab is paid in cash, in cedis. Open it in GHS.');
            tabCurrency = 'GHS';
        }
        if (!isWalkIn && !azamanId) throw new Error('azamanId is required.');
        const label = isWalkIn ? normalizeGuestLabel(guestLabel) : null;
        if (tableId && !locationId) throw new Error('tableId requires locationId.');

        let customer = null;
        if (!isWalkIn) {
            customer = await this.prisma.user.findUnique({ where: { azamanId }, select: { id: true, username: true, displayName: true } });
            if (!customer) throw new Error(`No customer found with AZM-ID: ${azamanId}`);
        }

        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                const tab = await this.prisma.$transaction(async (tx) => {
                    if (locationId) {
                        const location = await tx.businessLocation.findFirst({
                            where: { id: locationId, businessProfileId, isActive: true },
                            select: { id: true },
                        });
                        if (!location) throw new Error('Invalid or inactive business location.');
                    }
                    let table = null;
                    if (tableId) {
                        table = await tx.businessTable.findFirst({
                            where: { id: tableId, locationId, isActive: true },
                            // A walk-in with no name is labelled by its table.
                            select: isWalkIn ? { id: true, label: true } : { id: true },
                        });
                        if (!table) throw new Error('Invalid or inactive business table for location.');
                    }

                    if (customer) {
                        const existing = await tx.dineInTab.findFirst({
                            // A room bill (a hotel stay's tab) is not a table.
                            where: { businessProfileId, customerId: customer.id, status: 'OPEN', reservationId: null },
                        });
                        if (existing) throw new Error('Customer already has an open tab at this business.');
                    }
                    const walkInLabel = isWalkIn ? (label || normalizeGuestLabel(table?.label) || fallbackLabel) : null;
                    if (isWalkIn && !walkInLabel) {
                        throw walkInFail('WALK_IN_LABEL_REQUIRED', 'A walk-in tab needs a guest name, or a table that has a label.');
                    }
                    await tableTaken(tx, tableId);
                    return tx.dineInTab.create({
                        data: {
                            businessProfileId,
                            customerId: customer ? customer.id : null,
                            ...(isWalkIn ? { guestLabel: walkInLabel } : {}),
                            locationId: locationId || null,
                            tableId: tableId || null,
                            status: 'OPEN',
                            ...(tabCurrency ? { currency: tabCurrency } : {}),
                        },
                        include: { items: true },
                    });
                }, { isolationLevel: 'Serializable' });
                this._emitToCustomer(tab.customerId, 'dine_in_tab_opened', { tabId: tab.id, businessProfileId, locationId: locationId || null, tableId: tableId || null });
                return tab;
            } catch (error) {
                // One tab per table is a database rule
                // (DineInTab_active_tab_per_table_key counts every tab that is
                // not over, services/tableState.js; a paid one is). Say so
                // plainly instead of passing Prisma's unique-constraint text to
                // the waiter.
                if (error?.code === 'P2002' && tableId) {
                    throw walkInFail('TABLE_NOT_CLEARED',
                        'This table still has an open bill. Take its payment before you seat somebody else.');
                }
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) throw error;
                await waitForSerializableRetry(attempt);
            }
        }
        throw new Error('Could not open dine-in tab after retries.');
    }

    async _productWhereForTab(tab, productId) {
        const where = { id: productId, businessProfileId: tab.businessProfileId, isActive: true, isAvailable: true };
        // A location-bound tab may use global products or exact-branch products.
        // A legacy/locationless tab may only use global products; otherwise an old
        // tab could bypass the branch boundary by omitting location context.
        if (tab.locationId) {
            where.OR = [{ locationId: null }, { locationId: tab.locationId }];
        } else {
            where.locationId = null;
        }
        return where;
    }

    async addItem({ tabId, productId, name, price, quantity, addedBy }) {
        if (!tabId) throw new Error('tabId is required.');
        const priceNum = Number(price);
        const qty = Number(quantity || 1);
        if (!Number.isInteger(qty) || qty < 1 || qty > 50) throw new Error('quantity must be an integer from 1 to 50.');

        const tab = await this.prisma.dineInTab.findUnique({
            where: { id: tabId },
            select: { id: true, businessProfileId: true, locationId: true, status: true, customerId: true },
        });
        if (!tab) throw new Error('Tab not found.');
        if (tab.status !== 'OPEN') throw new Error('Cannot add items to a tab that is not OPEN.');

        let itemName = name;
        let authoritativePrice = priceNum;
        let productPriceText = null;
        if (productId) {
            const product = await this.prisma.businessProduct.findFirst({
                where: await this._productWhereForTab(tab, productId),
                select: { id: true, name: true, priceUsdc: true },
            });
            if (!product) throw new Error('Product is unavailable for this restaurant/location.');
            authoritativePrice = Number(product.priceUsdc);
            productPriceText = String(product.priceUsdc);
            itemName = product.name;
        }
        if (!itemName) throw new Error('name is required.');
        if (!Number.isFinite(authoritativePrice) || authoritativePrice <= 0) throw new Error('price must be positive.');

        // Money is arithmetic on Decimals, never on JS numbers. The old path
        // wrote `authoritativePrice * qty` into a Decimal(20,8) column, so three
        // 0.10 items stored 0.30000000000000004 and every total built from it
        // inherited the error. The unit price is taken from the durable product
        // row as text when there is one (authoritative), and from the caller's
        // exact text when there is not.
        const unitDec = productPriceText != null
            ? new Prisma.Decimal(productPriceText)
            : new Prisma.Decimal(typeof price === 'string' ? price.trim() : String(price));
        const lineDec = unitDec.times(qty);

        const item = await this.prisma.dineInTabItem.create({
            data: {
                dineInTabId: tabId,
                productId: productId || null,
                name: String(itemName).slice(0, 200),
                // Persisted as Decimals. Exactness must survive persistence and
                // serialisation; converting back to Number here would hand the
                // column a double again and throw away the guarantee upstream.
                unitPriceUsdc: unitDec,
                quantity: qty,
                lineTotalUsdc: lineDec,
                addedBy: lineAuthor(addedBy, tab),
            },
        });
        this._emitToCustomer(tab.customerId, 'dine_in_item_added', { tabId, item });
        return item;
    }

    async addCustomerItem({ tabId, customerId, productId, selection, quantity }) {
        if (!tabId) throw new Error('tabId is required.');
        if (!productId) throw new Error('productId is required.');
        if (!customerId) throw new Error('customerId is required.');
        const tab = await this.prisma.dineInTab.findUnique({ where: { id: tabId }, select: { id: true, businessProfileId: true, locationId: true, customerId: true, status: true } });
        if (!tab) throw new Error('Tab not found.');
        if (tab.customerId !== customerId) throw new Error('Not authorized to add items to this tab.');
        if (tab.status !== 'OPEN') throw new Error('Cannot add items to a tab that is not OPEN.');
        const product = await this.prisma.businessProduct.findFirst({ where: await this._productWhereForTab(tab, productId), select: { id: true, name: true, priceUsdc: true, variants: true, modifierGroups: true } });
        if (!product) throw new Error('Product is unavailable for this restaurant/location.');
        const validation = validateConfiguredProduct(product, selection);
        if (validation.error) throw new Error(validation.error);
        const normalized = normalizedSelection(product, selection);
        // Exact: the configured price is a Decimal built from the product's own
        // price text plus each charged option's text, so variant/modifier deltas
        // are never summed as doubles.
        const unitPriceDec = configuredUnitPriceExact(product, normalized);
        if (!unitPriceDec.gt(0)) throw new Error('Product price must be positive.');
        const label = selectionLabel(normalized);
        const lineQty = Number(quantity || 1);
        if (!Number.isInteger(lineQty) || lineQty < 1) throw new Error('quantity must be a positive integer.');

        const configuredItem = await this.prisma.dineInTabItem.create({
            data: {
                dineInTabId: tabId,
                productId: product.id,
                name: String(label ? `${product.name} — ${label}` : product.name).slice(0, 200),
                unitPriceUsdc: unitPriceDec,
                quantity: lineQty,
                lineTotalUsdc: unitPriceDec.times(lineQty),
                addedBy: customerId,
            },
        });
        this._emitToCustomer(tab.customerId, 'dine_in_item_added', { tabId, item: configuredItem });
        return configuredItem;
    }

    async removeItem({ tabId, itemId }) {
        const item = await this.prisma.dineInTabItem.findUnique({ where: { id: itemId }, include: { dineInTab: { select: { status: true } } } });
        if (!item || item.dineInTabId !== tabId) throw new Error('Item not found on this tab.');
        if (item.dineInTab.status !== 'OPEN') throw new Error('Cannot remove items from a finalized tab.');
        await this.prisma.dineInTabItem.delete({ where: { id: itemId } });
        return { success: true };
    }

    async finalizeTab(tabId, expectedBusinessProfileId = null, verifyRoom = null) {
        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                const finalized = await this.prisma.$transaction(async (tx) => {
                    const tab = await tx.dineInTab.findUnique({ where: { id: tabId }, include: { items: true } });
                    if (!tab) throw new Error('Tab not found.');
                    // r32 item F: business-side finalization requires the tab
                    // to belong to the caller's effective business.
                    if (expectedBusinessProfileId && tab.businessProfileId !== expectedBusinessProfileId) {
                        throw new Error('Tab not found.');
                    }
                    if (tab.status !== 'OPEN') throw new Error('Tab is not OPEN.');
                    // A restaurant operator cannot bring a hotel bill via a table action.
                    if (tab.reservationId && !verifyRoom) throw new Error('Tab not found.');
                    const roomTotals = verifyRoom ? await verifyRoom(tx, tab) : null;
                    // A direct receipt can arrive after the desk preflight. Read it
                    // again in the transaction that would collect the same nights.
                    if (tab.reservationId && tab.status === 'OPEN') {
                        await require('../stayFolioService').assertNightsNotBeingChecked(tx, tab.reservationId);
                    }
                    // Finalizing hands the bill to the customer to pay from
                    // their wallet. A walk-in has no wallet here: their tab
                    // stays OPEN and is closed in cash at the till.
                    if (isWalkInTab(tab)) throw walkInCashOnly();
                    // Exact, and deliberately the same authority the cash-close
                    // path sums (the durable item line totals), so finalize and
                    // close can never disagree about what a tab is worth.
                    // The tab's currency decides WHICH durable line values are
                    // summed. A cedi tab's money is in the cedi columns; summing
                    // the USDC columns there would finalise it at 0.00.
                    const tabIsGhs = tab.currency === 'GHS';
                    const total = tab.items.reduce((sum, item) => {
                        if (tabIsGhs) {
                            if (item.lineTotalGhs != null) {
                                return sum.plus(new Prisma.Decimal(String(item.lineTotalGhs)));
                            }
                            const unitGhs = new Prisma.Decimal(String(item.unitPriceGhs ?? 0));
                            return sum.plus(unitGhs.times(new Prisma.Decimal(String(item.quantity ?? 0))));
                        }
                        if (item.lineTotalUsdc != null) {
                            return sum.plus(new Prisma.Decimal(String(item.lineTotalUsdc)));
                        }
                        // A row without a stored line total still totals exactly:
                        // the fallback is Decimal multiplication, not float math.
                        const unit = new Prisma.Decimal(String(item.unitPriceUsdc));
                        return sum.plus(unit.times(new Prisma.Decimal(String(item.quantity ?? 0))));
                    }, new Prisma.Decimal(0));
                    const totalQ = tabIsGhs
                        ? total.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
                        : total;
                    const claimed = await tx.dineInTab.updateMany({
                        where: { id: tabId, status: 'OPEN' },
                        data: tabIsGhs ? {
                            status: 'FINALIZED',
                            closedAt: new Date(),
                            // Cedis in the cedi columns at 2dp; the USDC columns
                            // stay at their zero defaults.
                            grandTotalGhs: roomTotals ? new Prisma.Decimal(roomTotals.totalGhs) : totalQ,
                            subtotalGhs: totalQ,
                            ...(roomTotals ? { taxTotalGhs: new Prisma.Decimal(roomTotals.taxTotalGhs) } : {}),
                        } : {
                            status: 'FINALIZED',
                            closedAt: new Date(),
                            // The exact Decimal itself (see addItem): no Number
                            // round-trip between the sum and the money column.
                            grandTotalUsdc: totalQ,
                            subtotalUsdc: totalQ,
                        },
                    });
                    if (claimed.count !== 1) throw new Error('Tab was finalized by another request.');
                    return tx.dineInTab.findUnique({ where: { id: tabId }, include: { items: true } });
                }, { isolationLevel: 'Serializable' });
                this._emitToCustomer(finalized.customerId, 'dine_in_tab_finalized', {
                    tabId,
                    currency: finalized.currency || null,
                    // The total a client displays must be the total that was stored,
                    // in its own currency.
                    totalAmount: finalized.currency === 'GHS' ? finalized.grandTotalGhs : finalized.grandTotalUsdc,
                    items: finalized.items,
                });
                return finalized;
            } catch (error) {
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) throw error;
                await waitForSerializableRetry(attempt);
            }
        }
        throw new Error('Could not finalize dine-in tab after retries.');
    }

    async confirmAndPay(tabId, customerId, { tipUsdc } = {}) {
        let tab = await this.prisma.dineInTab.findUnique({ where: { id: tabId }, include: { items: true, invoice: true } });
        if (!tab) throw new Error('Tab not found.');
        // A walk-in tab belongs to no account, so no account can pay it, be
        // invoiced for it, or review it afterwards.
        if (isWalkInTab(tab)) throw walkInCashOnly();
        if (tab.customerId !== customerId) throw new Error('Not authorized to pay this tab.');
        if (tab.status !== 'FINALIZED' && tab.status !== 'CLOSED') throw new Error('Tab must be FINALIZED before payment.');
        // Shares already paid at the table: the rest is paid share by share.
        await sharedBills.assertNoSharedPayments(this.prisma, tabId);
        await refuseSecondPayment(this.prisma, 'TABLE', tabId);
        let invoice = tab.invoice;

        if (invoice?.status === 'PAID') {
            return { tab, invoice, payment: { invoice, customerPays: Number(invoice.customerPaidUsdc), alreadyPaid: true } };
        }

        if (!invoice) {
            if (!tab.items.length) throw new Error('Cannot pay an empty dine-in tab.');
            const idempotencyKey = `DINE_IN_TAB:${tabId}`;
            try {
                const tabIsGhs = tab.currency === 'GHS';
                invoice = await invoiceService.createInvoice(this.prisma, {
                    businessProfileId: tab.businessProfileId, customerId: tab.customerId,
                    locationId: tab.locationId, tableId: tab.tableId,
                    // The bill inherits the tab's currency, and the line price is
                    // taken from the column that actually holds the money: a GHS
                    // tab's cedi price, as an exact decimal string. Number() here
                    // used to read 0.00 from the zeroed USDC column of a cedi tab
                    // and bill the customer nothing.
                    currency: tab.currency || null,
                    lineItems: tab.items.map(item => ({
                        description: item.name,
                        quantity: item.quantity,
                        unitPrice: String(tabIsGhs ? (item.unitPriceGhs ?? 0) : item.unitPriceUsdc),
                    })),
                    // A missing taxLines argument lets the invoice service use the
                    // business's current default tax preset. Explicit tax-free
                    // callers can continue to pass taxLines: [].
                    businessNote: 'Dine-in tab settlement', idempotencyKey,
                });
            } catch (error) {
                if (error?.code !== 'P2002') throw error;
                invoice = await this.prisma.businessInvoice.findUnique({ where: { idempotencyKey } });
                if (!invoice) throw error;
            }
            await this.prisma.dineInTab.updateMany({
                where: { id: tabId, invoiceId: null }, data: { invoiceId: invoice.id },
            });
            tab = await this.prisma.dineInTab.findUnique({ where: { id: tabId }, include: { items: true, invoice: true } });
            invoice = tab.invoice;
        } else if (invoice.status === 'DRAFT') {
            try { invoice = await invoiceService.sendInvoice(this.prisma, { invoiceId: invoice.id, businessProfileId: tab.businessProfileId }); }
            catch (error) {
                invoice = await this.prisma.businessInvoice.findUnique({ where: { id: invoice.id } });
                if (!invoice || invoice.status === 'DRAFT') throw error;
            }
        }

        if (invoice.status === 'DRAFT') invoice = await invoiceService.sendInvoice(this.prisma, { invoiceId: invoice.id, businessProfileId: tab.businessProfileId });

        const settlement = await this.prisma.$transaction(async (tx) => {
            // Same lock a share payment takes: a share paid between the check
            // above and here is seen, and this whole-tab payment refuses.
            if (typeof tx.$queryRawUnsafe === 'function') {
                await sharedBills.lockTabRow(tx, tabId);
                await sharedBills.assertNoSharedPayments(tx, tabId);
                // Parts of the bill too: paid to the restaurant, or being checked.
                if (await sharedBills.paidByShares(tx, tabId)) {
                    throw Object.assign(new Error('People at the table are paying their own parts of this bill.'), { status: 409, code: 'PAID_BY_SHARES' });
                }
                await refuseSecondPayment(tx, 'TABLE', tabId);
            }
            const scopedPrisma = transactionScopedPrisma(this.prisma, tx);
            const payment = await invoiceService.payInvoice(scopedPrisma, { invoiceId: invoice.id, customerId, tipUsdc });
            const settledInvoice = payment.invoice;
            const closedData = tab.currency === 'GHS'
                ? this._ghsClosedTotals(settledInvoice, invoice, tab)
                : (() => {
                    const tip = Math.max(0, Number(settledInvoice?.tipUsdc ?? invoice.tipUsdc) || 0);
                    const billTotal = Number(settledInvoice?.billTotalUsdc ?? invoice.billTotalUsdc);
                    return { tipUsdc: tip, grandTotalUsdc: billTotal + tip };
                })();
            const closedUpdate = await tx.dineInTab.updateMany({
                where: { id: tabId, status: 'FINALIZED', invoiceId: invoice.id },
                data: { status: 'CLOSED', closedAt: new Date(), ...closedData, paymentMethod: 'AZAMAN_BALANCE' },
            });
            if (closedUpdate.count !== 1) throw new Error('Tab could not be closed after payment; transaction rolled back.');
            await tableLeft(tx, tab.tableId);
            const closed = await tx.dineInTab.findUnique({ where: { id: tabId }, include: { items: true, invoice: true } });
            return { closed, payment };
        });

        this.io?.to(`user_${customerId}`).emit('dine_in_tab_paid', {
            tabId, invoiceId: invoice.id,
            customerPays: settlement.payment.customerPays,
            businessReceives: settlement.payment.businessReceives,
            fee: settlement.payment.fee,
        });
        await require('../ownerActivity').activity(this.prisma, 'dineInTab', tabId);
        return { tab: settlement.closed, invoice: settlement.payment.invoice, payment: settlement.payment };
    }

    // The totals a closed cedi tab records. Reporting only: it reads what the
    // invoice already settled and moves nothing. A GHS tab's money lives in its
    // *Ghs columns; its USDC-named columns keep their zero defaults (the
    // dine-in currency contract forbids a GHS tab carrying USDC money, and the
    // schema has them NOT NULL). Writing "billTotalUsdc + tip" there recorded a
    // USDC grand total the tab never had. A bill total that cannot be read is
    // left unwritten rather than guessed.
    _ghsClosedTotals(settledInvoice, invoice, tab) {
        const pick = (key) => (settledInvoice && settledInvoice[key] != null ? settledInvoice[key] : (invoice ? invoice[key] : null));
        const rawTip = pick('tipGhs');
        let tip = new Prisma.Decimal(rawTip == null ? 0 : String(rawTip));
        if (tip.isNegative()) tip = new Prisma.Decimal(0);
        tip = tip.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        const rawBill = pick('billTotalGhs') ?? (tab ? tab.grandTotalGhs : null);
        const data = { tipGhs: tip };
        if (rawBill != null) {
            data.grandTotalGhs = new Prisma.Decimal(String(rawBill)).plus(tip).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        }
        return data;
    }

    async confirmTab(tabId, customerId) {
        const tab = await this.prisma.dineInTab.findUnique({ where: { id: tabId } });
        if (!tab) throw new Error('Tab not found.');
        if (isWalkInTab(tab)) throw walkInCashOnly();
        if (tab.customerId !== customerId) throw new Error('Not authorized.');
        if (tab.status !== 'FINALIZED') throw new Error('Tab must be FINALIZED before confirmation.');
        await sharedBills.assertNoSharedPayments(this.prisma, tabId);
        const closed = await this.prisma.dineInTab.update({ where: { id: tabId }, data: { status: 'CLOSED', closedAt: new Date() }, include: { items: true } });
        await tableLeft(this.prisma, tab.tableId);
        return closed;
    }

    async cancelTab(tabId, expectedBusinessProfileId = null) {
        const tab = await this.prisma.dineInTab.findUnique({ where: { id: tabId }, select: { businessProfileId: true, status: true, customerId: true } });
        if (!tab) throw new Error('Tab not found.');
        // r32 item F: business-side cancellation requires the tab to belong
        // to the caller's effective business.
        if (expectedBusinessProfileId && tab.businessProfileId !== expectedBusinessProfileId) {
            throw new Error('Tab not found.');
        }
        if (tab.status === 'CLOSED') throw new Error('Cannot cancel a closed tab.');
        // A tab paid in cash at the till has its income on the business
        // ledger; marking it defaulted afterwards would leave that income
        // against a cancelled tab.
        if (tab.status === 'PAID') throw new Error('Cannot cancel a tab that has been paid.');
        // The same rule at the write: a cash close (or close) that commits
        // between the read above and this update must win, not be overwritten.
        // Money people at the table already paid stays against an open bill:
        // a tab with paid shares cannot be cancelled. The tab lock is the
        // one a share payment takes, so the two cannot both pass.
        const cancelOnce = async (client) => {
            if (typeof client.$queryRawUnsafe === 'function') await sharedBills.lockTabRow(client, tabId);
            await sharedBills.assertNoSharedPayments(client, tabId);
            return client.dineInTab.updateMany({
                where: { id: tabId, status: { notIn: ['CLOSED', 'PAID'] } },
                data: { status: 'CANCELLED' },
            });
        };
        const cancelled = typeof this.prisma.$transaction === 'function'
            ? await this.prisma.$transaction((tx) => cancelOnce(tx))
            : await cancelOnce(this.prisma);
        if (cancelled.count !== 1) throw new Error('Cannot cancel this tab: it was closed or paid just now.');
        this._emitToCustomer(tab.customerId, 'dine_in_tab_cancelled', { tabId });
        return { success: true };
    }

    async getBusinessTabs(businessProfileId, status) {
        const where = { businessProfileId };
        if (status) {
            where.status = status;
        } else {
            // "Open tabs" is an operations queue: OPEN tabs are still being
            // served and FINALIZED tabs are awaiting customer payment. CLOSED
            // and CANCELLED belong to history and must not remain in that queue.
            where.status = { in: ['OPEN', 'FINALIZED'] };
        }
        return this.prisma.dineInTab.findMany({ where, include: { items: true, customer: { select: { id: true, username: true, displayName: true, azamanId: true } }, invoice: true }, orderBy: { openedAt: 'desc' } });
    }

    async getTab(tabId) {
        return this.prisma.dineInTab.findUnique({
            where: { id: tabId },
            include: {
                items: true,
                invoice: true,
                customer: { select: { id: true, username: true, displayName: true, azamanId: true } },
                businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true } },
                // The tab's kitchen tickets, so the tab and the kitchen can be
                // read side by side: which lines went, and how far each got.
                kitchenOrders: {
                    select: {
                        id: true, ticketNumber: true, status: true, sentAt: true, startedAt: true, readyAt: true, servedAt: true, confirmedAt: true, releasedAt: true,
                        items: { select: { id: true, dineInTabItemId: true, name: true, quantity: true, status: true } },
                    },
                    orderBy: { sentAt: 'asc' },
                },
            },
        });
    }

    async getCustomerTabs(userId, status) {
        // A missing id must never become "no filter" (every tab) or
        // "customerId IS NULL" (every walk-in tab).
        assertCustomerId(userId);
        const where = { customerId: userId }; if (status) where.status = status;
        return this.prisma.dineInTab.findMany({ where, include: { items: true, invoice: true, businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true } } }, orderBy: { openedAt: 'desc' } });
    }
}

module.exports = DineInService;
