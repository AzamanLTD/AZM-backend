// services/businessOS/repairWorkshop.js
// =============================================================================
// "Gone to the workshop" and "back" for one repair. The journal (price, owner's
// decision, cost) goes on beside it and is not touched. A vehicle may have more
// than one repair open; each has its own times.
//
// Going to the workshop does not take the vehicle off the road by itself: the
// answer has the coming trips with passengers, so the person can decide.
// =============================================================================
'use strict';

const { refusal, comingTrips } = require('./rideTrips');
const { repairView, REPAIR_SELECT } = require('./vehicleService');

async function setAtWorkshop(db, { businessProfileId, maintenanceId, gone, now = new Date() }) {
    const own = { id: String(maintenanceId), businessProfileId };
    // The same tap twice changes nothing: the first time is kept.
    await db.vehicleMaintenance.updateMany({
        where: gone
            ? { ...own, status: { not: 'COMPLETED' }, OR: [{ workshopAt: null }, { workshopBackAt: { not: null } }] }
            : { ...own, status: { not: 'COMPLETED' }, workshopAt: { not: null }, workshopBackAt: null },
        data: gone ? { status: 'IN_PROGRESS', workshopAt: now, workshopBackAt: null } : { status: 'SCHEDULED', workshopBackAt: now },
    });
    const row = await db.vehicleMaintenance.findFirst({ where: own, select: { ...REPAIR_SELECT, vehicle: { select: { id: true, isActive: true } } } });
    if (!row) throw refusal(404, 'REPAIR_NOT_FOUND', 'Maintenance record not found.');
    if (row.status === 'COMPLETED') throw refusal(409, 'REPAIR_CLOSED', 'This repair is already finished.');
    if (!gone && !row.workshopAt) throw refusal(409, 'NOT_AT_WORKSHOP', 'This vehicle was not marked as gone to the workshop.');
    const trips = gone && row.vehicle.isActive ? await comingTrips(db, { businessProfileId, vehicleId: row.vehicle.id, now }) : [];
    return {
        repair: repairView(row),
        vehicle: row.vehicle,
        comingTrips: trips.filter((trip) => trip.seatsSold + trip.seatsReserved > 0),
    };
}

module.exports = { setAtWorkshop };
