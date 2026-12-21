'use strict';

// A search is a city pair, never a trip, a booking, a GPS trace or a payment.
function pair(body) {
    const result = {};
    for (const end of ['from', 'to']) {
        const value = body?.[end];
        if (value == null) continue;
        if (typeof value !== 'string' || value.length > 120 || /[\u0000-\u001f]/u.test(value)) return null;
        if (value.trim()) result[end] = value.trim();
    }
    return result.from || result.to ? result : null;
}

async function remember(prisma, ownerId, route) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await prisma.$transaction(async (tx) => {
                const where = { ownerId };
                const previous = await tx.rideSearchHistory.findUnique({ where });
                const routes = [route, ...(previous?.routes || []).filter((r) =>
                    r.from !== route.from || r.to !== route.to)].slice(0, 6);
                await tx.rideSearchHistory.upsert({
                    where, create: { ownerId, routes }, update: { routes },
                });
                return routes;
            }, { isolationLevel: 'Serializable' });
        } catch (error) {
            if (attempt >= 2 || !['P2034', 'P2002'].includes(error.code)) throw error;
        }
    }
}

module.exports = async function rideSearchHistory(req, res) {
    const ownerId = req.user.id;
    const prisma = req.app.get('prisma');
    res.set('Cache-Control', 'private, no-store');
    try {
        if (req.method === 'DELETE') {
            await prisma.rideSearchHistory.deleteMany({ where: { ownerId } });
            return res.json({ routes: [] });
        }
        if (req.method === 'GET') {
            const row = await prisma.rideSearchHistory.findUnique({ where: { ownerId } });
            return res.json({ routes: row?.routes || [] });
        }
        const route = pair(req.body);
        if (!route) return res.status(400).json({ message: 'Choose a departure or destination.' });
        return res.json({ routes: await remember(prisma, ownerId, route) });
    } catch {
        return res.status(503).json({ message: 'Recent routes are unavailable.' });
    }
};
