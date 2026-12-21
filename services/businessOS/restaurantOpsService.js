// 📁 services/businessOS/restaurantOpsService.js
// services/businessOS/restaurantOpsService.js
// =============================================================================
// Restaurant Operations Service — Kitchen Display System (KDS),
// table management, and menu engineering (station routing, 86'd items).
// =============================================================================

const logger = require('../../src/config/logger');

// Serializable-conflict retry policy (shared with the feedback aggregate
// recompute pattern): concurrent KDS item mutations must converge on ONE
// consistent parent-order status, so the item write + parent recompute run
// under Serializable isolation and retry on serialization conflicts.
const SERIALIZABLE_RETRY_LIMIT = 3;
const isSerializableConflict = (error) => error?.code === 'P2034';

// What a kitchen ticket carries of its order. Kitchen staff are shown no
// customer details beyond a name: the order used to come with the customer's
// whole User row (password hash, 2FA secret, PIN hash, phone, balances).
// No client reads more than this.
const KDS_ORDER_SELECT = {
    id: true,
    orderRef: true,
    status: true,
    customer: { select: { id: true, username: true } },
};
// The "order ready" SMS needs the customer's phone. It is read for that and
// removed before the ticket is returned.
const KDS_ORDER_SELECT_WITH_PHONE = {
    ...KDS_ORDER_SELECT,
    customer: { select: { id: true, username: true, phoneNumber: true } },
};
const withoutCustomerPhone = (ticket) => {
    if (!ticket?.businessOrder?.customer) return ticket;
    const { phoneNumber: _phone, ...customer } = ticket.businessOrder.customer;
    return { ...ticket, businessOrder: { ...ticket.businessOrder, customer } };
};
const waitForRetry = (attempt) => new Promise((resolve) => {
    setTimeout(resolve, 10 * (2 ** attempt));
});

class RestaurantOpsService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ═══ KITCHEN DISPLAY SYSTEM (KDS) ═══════════════════════════════════════

    // Create a kitchen order from a BusinessOrder
    async createKitchenOrder({ businessProfileId, locationId, businessOrderId, tableNumber, serverName, items, station, specialInstructions, isRush }) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (locationId) {
            const location = await this.prisma.businessLocation.findFirst({
                where: { id: locationId, businessProfileId },
                select: { id: true },
            });
            if (!location) throw new Error('Location not found for this business.');
        }
        if (businessOrderId) {
            const businessOrder = await this.prisma.businessOrder.findFirst({
                where: { id: businessOrderId, businessProfileId },
                select: { id: true },
            });
            if (!businessOrder) throw new Error('Business order not found for this business.');
        }

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const todayCount = await this.prisma.kitchenOrder.count({
            where: {
                businessProfileId,
                locationId,
                sentAt: { gte: today, lt: tomorrow },
            },
        });

        const allergyAlerts = [];
        const orderItems = [];

        for (const item of items) {
            const product = await this.prisma.businessProduct.findFirst({
                where: { id: item.productId, businessProfileId, isActive: true },
            });
            if (!product) throw new Error('Product not found for this business: ' + item.productId);

            const allergens = product.metadata?.allergens || [];
            if (allergens.length > 0) allergyAlerts.push(...allergens);
            const itemStation = item.station || product.metadata?.station || station || 'HOT';
            orderItems.push({
                productId: item.productId,
                name: product.name,
                quantity: item.quantity,
                station: itemStation,
                modifiers: item.modifiers || [],
                status: 'NEW',
            });
        }

        const uniqueAllergies = [...new Set(allergyAlerts)];

        return this.prisma.kitchenOrder.create({
            data: {
                businessProfileId,
                locationId,
                businessOrderId,
                ticketNumber: todayCount + 1,
                tableNumber,
                serverName,
                station: station || 'HOT',
                allergyAlerts: uniqueAllergies,
                specialInstructions,
                isRush: isRush || false,
                items: { create: orderItems },
            },
            include: {
                businessOrder: { select: KDS_ORDER_SELECT },
                items: true,
            },
        });
    }

    async getKDSBoard(businessProfileId, { locationId, status } = {}) {
        const where = {
            businessProfileId,
            status: status || { in: ['NEW', 'PREPARING'] },
        };
        if (locationId) where.locationId = locationId;

        const orders = await this.prisma.kitchenOrder.findMany({
            where,
            orderBy: { ticketNumber: 'asc' },
            include: { items: true, businessOrder: { select: KDS_ORDER_SELECT } },
        });

        orders.sort((a, b) => {
            if (a.isRush && !b.isRush) return -1;
            if (!a.isRush && b.isRush) return 1;
            return a.ticketNumber - b.ticketNumber;
        });

        const byStation = {};
        orders.forEach(order => {
            // r32: KitchenOrder's item relation is `items` (KitchenOrderItem
            // rows). The legacy `orderItems` reads returned nothing, so the
            // station projection was permanently empty.
            const items = order.items || [];
            items.forEach(item => {
                const itemStation = item.station || order.station || 'HOT';
                if (!byStation[itemStation]) byStation[itemStation] = [];
                if (!byStation[itemStation].find(o => o.id === order.id)) {
                    byStation[itemStation].push({
                        ...order,
                        stationItems: items.filter(i => (i.station || order.station) === itemStation),
                    });
                }
            });
        });

        return {
            allOrders: orders,
            byStation,
            totalActive: orders.length,
            rushCount: orders.filter(o => o.isRush).length,
        };
    }

    // KDS bump bar — business scope is mandatory for portal callers.
    // r32: canonical forward-only kitchen order progression. Re-submitting
    // the CURRENT status is an idempotent no-op; skipping states, jumping
    // backwards, or unknown values are refused.
    static ORDER_FLOW = ['NEW', 'PREPARING', 'READY', 'SERVED'];

    async updateOrderStatus(orderId, status, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        if (!FLOW.includes(status)) throw new Error('Invalid kitchen order status: ' + status);

        const order = await this.prisma.kitchenOrder.findFirst({
            where: { id: orderId, businessProfileId },
        });
        if (!order) throw new Error('Kitchen order not found.');

        // Idempotent re-submit of the current status: converge, don't error.
        if (order.status === status) return this.prisma.kitchenOrder.findUnique({ where: { id: orderId }, include: { businessOrder: { select: KDS_ORDER_SELECT } } });

        const currentIdx = FLOW.indexOf(order.status);
        const nextIdx = FLOW.indexOf(status);
        if (currentIdx === -1 || nextIdx !== currentIdx + 1) {
            throw new Error(`Invalid status transition ${order.status} → ${status}.`);
        }

        const updates = { status };
        if (status === 'PREPARING' && !order.startedAt) updates.startedAt = new Date();
        if (status === 'READY') updates.readyAt = new Date();
        if (status === 'SERVED') updates.servedAt = new Date();

        const updated = await this.prisma.kitchenOrder.update({
            where: { id: orderId },
            data: updates,
            include: { businessOrder: { select: KDS_ORDER_SELECT_WITH_PHONE } },
        });

        if (status === 'READY') {
            const messagingChannelsService = require('../messagingChannels');
            const customerPhone = updated.businessOrder?.customer?.phoneNumber;
            if (customerPhone) {
                messagingChannelsService.notifyOrderReady(
                    updated.businessProfileId,
                    customerPhone,
                    updated.businessOrder?.orderRef || updated.ticketNumber.toString(),
                ).catch(err => logger.error('[MessagingChannels] Error:', err));
            }
        }

        return withoutCustomerPhone(updated);
    }

    // r32 audit item D — CANONICAL ITEM IDENTIFIER CONTRACT.
    // The live Business Portal sends `itemId` (a KitchenOrderItem row id);
    // the schema models items as real rows, so a durable row id is the
    // canonical mutation key — NOT a positional index (indices reorder and
    // race). The item is resolved THROUGH its tenant-scoped parent order:
    // a foreign item id can never be addressed.
    // Status follows the same forward-only FLOW as the order; re-submitting
    // the current item status is an idempotent no-op. The item write and the
    // derived parent-order status recompute are ONE transaction.
    // r32: bump (advance one step along the canonical FLOW). The pre-read is
    // tenant-scoped: a foreign order id is refused before any state is
    // observed or mutated. A SERVED order stays SERVED (idempotent).
    async bumpOrderStatus(orderId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        const order = await this.prisma.kitchenOrder.findFirst({
            where: { id: orderId, businessProfileId },
            select: { id: true, status: true },
        });
        if (!order) throw new Error('Kitchen order not found.');
        const currentIdx = FLOW.indexOf(order.status);
        const nextStatus = currentIdx >= 0 && currentIdx < FLOW.length - 1 ? FLOW[currentIdx + 1] : order.status;
        return this.updateOrderStatus(orderId, nextStatus, businessProfileId);
    }

    async updateItemStatus(orderId, itemId, status, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (!itemId || typeof itemId !== 'string') throw new Error('A kitchen item id is required.');
        const FLOW = RestaurantOpsService.ORDER_FLOW;
        if (!FLOW.includes(status)) throw new Error('Invalid kitchen item status: ' + status);

        const order = await this.prisma.kitchenOrder.findFirst({
            where: { id: orderId, businessProfileId },
            select: { id: true, status: true },
        });
        if (!order) throw new Error('Order not found.');

        const item = await this.prisma.kitchenOrderItem.findFirst({
            where: { id: itemId, kitchenOrderId: orderId },
            select: { id: true, status: true },
        });
        if (!item) throw new Error('Kitchen item not found.');

        // Idempotent re-submit: no-op unless the parent order derives a new
        // aggregate status below.
        if (item.status !== status) {
            const currentIdx = FLOW.indexOf(item.status);
            const nextIdx = FLOW.indexOf(status);
            if (currentIdx === -1 || nextIdx !== currentIdx + 1) {
                throw new Error(`Invalid item status transition ${item.status} → ${status}.`);
            }
        }

        // Serializable so concurrent item mutations cannot each observe a
        // partial item set and lose the parent recompute: the last writer
        // always re-reads ALL items and converges the parent status.
        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                return await this.prisma.$transaction(async (tx) => {
                    if (item.status !== status) {
                        await tx.kitchenOrderItem.update({
                            where: { id: itemId },
                            data: { status, bumpedAt: status === 'SERVED' ? new Date() : undefined },
                        });
                    }

                    // Recompute the parent order status from ALL its item rows.
                    const items = await tx.kitchenOrderItem.findMany({
                        where: { kitchenOrderId: orderId },
                        select: { status: true },
                    });
                    const allServed = items.length > 0 && items.every(i => i.status === 'SERVED');
                    const allReady = items.length > 0 && items.every(i => i.status === 'READY' || i.status === 'SERVED');

                    const updates = {};
                    if (allServed) { updates.status = 'SERVED'; updates.servedAt = new Date(); }
                    else if (allReady) { updates.status = 'READY'; updates.readyAt = new Date(); }

                    // The parent may already have advanced past the derived
                    // status (e.g. a chef bumped the whole ticket): only move
                    // it FORWARD, never backwards, and skip equal states.
                    const parentNow = await tx.kitchenOrder.findUnique({ where: { id: orderId }, select: { status: true } });
                    const FLOW = RestaurantOpsService.ORDER_FLOW;
                    if (updates.status
                        && FLOW.indexOf(updates.status) > FLOW.indexOf(parentNow.status)) {
                        await tx.kitchenOrder.update({ where: { id: orderId }, data: updates });
                    }

                    return tx.kitchenOrder.findUnique({ where: { id: orderId }, include: { items: true } });
                }, { isolationLevel: 'Serializable' });
            } catch (error) {
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) {
                    throw error;
                }
                await waitForRetry(attempt);
            }
        }
        throw new Error('Kitchen item update failed after retries.');
    }

    async assignChef(orderId, employeeId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
        });
        if (!employee) throw new Error('Employee not found.');
        if (employee.role !== 'CHEF' && employee.role !== 'MANAGER') {
            throw new Error('Only chefs or managers can be assigned to orders.');
        }

        const order = await this.prisma.kitchenOrder.findFirst({
            where: { id: orderId, businessProfileId },
            select: { id: true, status: true, startedAt: true },
        });
        if (!order) throw new Error('Kitchen order not found.');

        // Assigning a chef starts a NEW ticket (NEW -> PREPARING). It used to
        // set PREPARING whatever the status, so assigning a chef to a READY,
        // SERVED or CANCELLED ticket sent it back to the kitchen.
        const data = { employeeId };
        if (order.status === 'NEW') {
            data.status = 'PREPARING';
            if (!order.startedAt) data.startedAt = new Date();
        }
        return this.prisma.kitchenOrder.update({
            where: { id: orderId },
            data,
        });
    }

    async getKDSStats(businessProfileId, { startDate, endDate } = {}) {
        const where = { businessProfileId };
        if (startDate && endDate) {
            where.sentAt = { gte: new Date(startDate), lte: new Date(endDate) };
        }

        const orders = await this.prisma.kitchenOrder.findMany({ where });
        const total = orders.length;
        const avgPrepTime = orders
            .filter(o => o.readyAt && o.sentAt)
            .reduce((sum, o) => sum + ((new Date(o.readyAt) - new Date(o.sentAt)) / (1000 * 60)), 0)
            / (orders.filter(o => o.readyAt && o.sentAt).length || 1);

        return {
            totalOrders: total,
            newCount: orders.filter(o => o.status === 'NEW').length,
            preparingCount: orders.filter(o => o.status === 'PREPARING').length,
            readyCount: orders.filter(o => o.status === 'READY').length,
            servedCount: orders.filter(o => o.status === 'SERVED').length,
            cancelledCount: orders.filter(o => o.status === 'CANCELLED').length,
            rushCount: orders.filter(o => o.isRush).length,
            avgPrepTimeMinutes: Math.round(avgPrepTime * 10) / 10,
        };
    }

    // ═══ TABLE MANAGEMENT ═════════════════════════════════════════════════════

    async getTableFloor(businessProfileId, { locationId } = {}) {
        const tables = await this.prisma.businessTable.findMany({
            where: {
                isActive: true,
                location: { businessProfileId, ...(locationId ? { id: locationId } : {}) },
            },
            include: {
                dineInTabs: {
                    where: { status: { not: 'CLOSED' } },
                    include: { items: true, customer: { select: { username: true } } },
                    orderBy: { openedAt: 'desc' },
                },
            },
            orderBy: { label: 'asc' },
        });

        return tables.map(table => {
            const activeTab = table.dineInTabs?.[0] || null;
            return {
                id: table.id,
                label: table.label,
                locationId: table.locationId,
                isActive: table.isActive,
                metadata: table.metadata,
                status: activeTab?.status || 'OPEN',
                dineInTabs: table.dineInTabs || [],
                currentTab: activeTab ? {
                    id: activeTab.id,
                    status: activeTab.status,
                    customerName: activeTab.customer?.username || 'Walk-in',
                    itemCount: activeTab.items.length,
                    totalAmount: activeTab.items.reduce((s, i) => s + parseFloat(i.unitPriceUsdc) * i.quantity, 0),
                    openedAt: activeTab.openedAt,
                    durationMinutes: Math.round((new Date() - new Date(activeTab.openedAt)) / (1000 * 60)),
                } : null,
            };
        });
    }

    // ═══ MENU ENGINEERING ═════════════════════════════════════════════════════

    async toggleItem86({ businessProfileId, productId, is86ed, reason }) {
        const product = await this.prisma.businessProduct.findUnique({
            where: { id: productId },
        });
        if (!product) throw new Error('Product not found.');
        if (product.businessProfileId !== businessProfileId) {
            throw new Error('Product does not belong to this business.');
        }

        return this.prisma.businessProduct.update({
            where: { id: productId },
            data: { isAvailable: !is86ed },
        });
    }

    async get86edItems(businessProfileId) {
        return this.prisma.businessProduct.findMany({
            where: { businessProfileId, isAvailable: false },
        });
    }

    async updateTableStatus(tableId, businessProfileId, status) {
        const valid = ['AVAILABLE', 'OCCUPIED', 'RESERVED', 'DIRTY', 'CLEANING'];
        if (!valid.includes(status)) {
            throw new Error(`Invalid table status: ${status}`);
        }
        return this.prisma.restaurantTable.update({
            where: { id: tableId, businessProfileId },
            data: { status },
        });
    }
}

module.exports = { RestaurantOpsService };
