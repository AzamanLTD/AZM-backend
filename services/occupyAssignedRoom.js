'use strict';

// Use the same transaction as the reservation transition. A walk-in, room
// move or other check-in can claim the room between the read and the write.
async function occupyAssignedRoom(tx, reservation, checkedInAt) {
    const { serviceItemId: id, businessProfileId } = reservation;
    if (!id) return;
    const scope = { id, businessProfileId };
    const room = await tx.hotelRoom.findFirst({ where: scope, select: { id: true } });
    // Other reservation types also use serviceItemId for their products.
    if (!room && reservation.metadata?.paidStay !== true) return;
    if (room) {
        const claim = await tx.hotelRoom.updateMany({
            where: { ...scope, status: 'AVAILABLE', currentReservationId: null },
            data: {
                status: 'OCCUPIED', currentReservationId: reservation.id,
                checkedInAt, checkoutDueAt: reservation.endDatetime,
            },
        });
        if (claim.count === 1) return;
    }
    throw Object.assign(new Error('The assigned room is not ready. Check the room before trying again.'), {
        code: 'RESERVATION_NOT_CHECKIN_READY', httpStatus: 409,
    });
}

module.exports = { occupyAssignedRoom };
