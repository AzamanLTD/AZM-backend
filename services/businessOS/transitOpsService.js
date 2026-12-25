// 📁 services/businessOS/transitOpsService.js
// services/businessOS/transitOpsService.js
// =============================================================================
// Transit Operations Service — driver rostering, fleet management,
// route/trip management, and live manifests.
// =============================================================================

// The driver beside an assignment: the drivers page reads user.username,
// title and id. Never the PIN hash, pay or contacts.
const { EMPLOYEE_PEER_SELECT, OWN_EMPLOYEE_OMIT } = require('./employeeFields');
const { attentionOf, repairView, picturesOf } = require('./vehicleService');
const { paperView, PAPER_SELECT } = require('./vehiclePapers');

const _status = (err, statusCode, code) => Object.assign(err, { statusCode, ...(code ? { code } : {}) });
const _withStatus = async (fn) => {
    try { return await fn(); } catch (err) {
        if (err && Number.isInteger(err.httpStatus) && !err.statusCode) err.statusCode = err.httpStatus;
        throw err;
    }
};

// A typed cedi amount that fails to parse is a 400, not a 500.
const _cedi = (fn) => {
    try { return fn(); } catch (err) {
        if (err && Number.isInteger(err.httpStatus) && !err.statusCode) err.statusCode = err.httpStatus;
        throw err;
    }
};

const CREW_ROLES = ['DRIVER', 'CONDUCTOR', 'ASSISTANT'];
const ASSIGNMENT_STATUSES = ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY', 'COMPLETED', 'CANCELLED'];
const ASSIGNMENT_INCLUDE = {
    employee: { select: EMPLOYEE_PEER_SELECT },
    user: { select: { id: true, username: true } },
    trip: true,
    vehicle: true,
};
// An owner who drives has no staff record. Pages read employee.user.username,
// so the owner is shown in the same place, with no id.
const _shownAssignment = ({ user, ...row }) => (row.employeeId || !user ? row : {
    ...row, employee: { id: null, role: 'OWNER', title: 'Owner', department: null, status: 'ACTIVE', userId: row.userId, user },
});
const ENDED_TRIP_STATUSES = ['CANCELLED', 'ARRIVED', 'COMPLETED'];
// A trip nobody has tapped as departed stays on the driver's work list this
// long after its departure; older untapped trips are not upcoming work.
const WORK_VIEW_LATE_MS = 24 * 60 * 60 * 1000;

class TransitOpsService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ═══ FLEET MANAGEMENT ═════════════════════════════════════════════════════

    // ═══ DRIVER ROSTERING ═════════════════════════════════════════════════════

    // One transaction holds the trip row, then the employee row, until commit.
    // The employee row puts two assignments of the same person one after the
    // other, so the second sees the first; the trip row does the same with a
    // cancellation, an arrival or a new departure time. Everything is read
    // after the locks, so a suspension or a closed trip that committed while
    // this waited is seen. Always trip first, so two calls cannot deadlock.
    //
    // `asOwner` puts the owner themselves on the trip: they have no staff
    // record, so the row has no employeeId and the business row is held.
    async assignDriver({ businessProfileId, employeeId, asOwner = false, tripId, vehicleId, assignmentDate, role = 'DRIVER' }) {
        if (!CREW_ROLES.includes(role)) throw _status(new Error('Choose driver or conductor.'), 400, 'ROLE_INVALID');
        const byOwner = asOwner === true;
        return this.prisma.$transaction(async (tx) => {
            if (tripId) {
                await tx.$queryRawUnsafe(
                    'SELECT "id" FROM "TransitTrip" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE',
                    String(tripId), businessProfileId,
                );
            }
            let person; // whose assignments these are
            let userId;
            if (byOwner) {
                await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessProfile" WHERE "id" = $1 FOR NO KEY UPDATE', businessProfileId);
                const business = await tx.businessProfile.findUnique({ where: { id: businessProfileId }, select: { userId: true } });
                if (!business) throw _status(new Error('Business not found.'), 404, 'NOT_FOUND');
                userId = business.userId;
                person = { employeeId: null, userId };
            } else {
                await tx.$queryRawUnsafe(
                    'SELECT "id" FROM "BusinessEmployee" WHERE "id" = $1 AND "businessProfileId" = $2 FOR UPDATE',
                    String(employeeId), businessProfileId,
                );

                const employee = await tx.businessEmployee.findUnique({
                    where: { id: String(employeeId) },
                });
                // Another business's employee answers like one that does not exist.
                if (!employee || employee.businessProfileId !== businessProfileId) throw _status(new Error('Employee not found.'), 404, 'EMPLOYEE_NOT_FOUND');
                if (employee.status !== 'ACTIVE') {
                    throw _status(new Error('Only active employees can be assigned to trips.'), 409, 'EMPLOYEE_NOT_ACTIVE');
                }
                // Anybody active may be the conductor; the wheel is for drivers.
                if (role === 'DRIVER' && employee.role !== 'DRIVER' && employee.role !== 'MANAGER') {
                    throw _status(new Error('Only drivers or managers can be assigned to trips.'), 409, 'NOT_A_DRIVER');
                }
                userId = employee.userId;
                person = { employeeId: String(employeeId) };
            }

            const closedTripStatuses = ['CANCELLED', 'ARRIVED', 'COMPLETED'];
            const liveStatuses = ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'];
            let trip = null;
            if (tripId) {
                trip = await tx.transitTrip.findFirst({
                    where: { id: tripId, businessProfileId },
                });
                if (!trip) throw _status(new Error('Trip not found for this business.'), 404, 'TRIP_NOT_FOUND');
                if (closedTripStatuses.includes(trip.status)) {
                    throw _status(new Error('Cannot assign a driver to a closed trip.'), 409, 'TRIP_CLOSED');
                }
            }

            if (vehicleId) {
                const vehicle = await tx.transitVehicle.findFirst({
                    where: { id: vehicleId, businessProfileId },
                });
                if (!vehicle) throw _status(new Error('Vehicle not found for this business.'), 404, 'VEHICLE_NOT_FOUND');
                if (trip && trip.vehicleId !== vehicleId) {
                    throw _status(new Error('This vehicle is not the one making the trip.'), 409, 'VEHICLE_NOT_ON_TRIP');
                }
            }

            // Checked apart from the overlap below, which cannot see a trip
            // without an arrival time.
            if (trip) {
                const already = await tx.driverAssignment.findFirst({
                    where: { businessProfileId, ...person, tripId, status: { in: liveStatuses } },
                    select: { id: true },
                });
                if (already) {
                    throw _status(new Error('This person is already assigned to this trip.'), 409, 'DRIVER_ALREADY_ASSIGNED');
                }
            }

            // Match the intervals in the database so an earlier, non-overlapping
            // assignment cannot mask a conflict, including one across midnight.
            if (trip?.departureAt && trip.arrivalAt) {
                const conflict = await tx.driverAssignment.findFirst({
                    where: {
                        businessProfileId,
                        ...person,
                        status: { in: liveStatuses },
                        trip: { is: {
                            status: { notIn: closedTripStatuses },
                            departureAt: { lt: trip.arrivalAt },
                            arrivalAt: { gt: trip.departureAt },
                        } },
                    },
                    select: { id: true },
                });
                if (conflict) throw _status(new Error('Driver has a conflicting trip at this time.'), 409, 'DRIVER_TRIP_CONFLICT');
            }

            const day = assignmentDate ? new Date(assignmentDate) : new Date(trip ? trip.departureAt : NaN);
            if (Number.isNaN(day.getTime())) throw _status(new Error('Choose the day.'), 400, 'DATE_INVALID');
            return _shownAssignment(await tx.driverAssignment.create({
                data: {
                    businessProfileId,
                    employeeId: person.employeeId,
                    userId,
                    tripId,
                    // The vehicle making the trip, when none was named.
                    vehicleId: vehicleId || (trip ? trip.vehicleId : null),
                    assignmentDate: day,
                    role,
                },
                include: ASSIGNMENT_INCLUDE,
            }));
        });
    }

    async getDriverRoster(businessProfileId, { startDate, endDate, employeeId, vehicleId } = {}) {
        const where = { businessProfileId };
        if (startDate && endDate) {
            where.assignmentDate = { gte: new Date(startDate), lte: new Date(endDate) };
        }
        if (employeeId) where.employeeId = employeeId;
        if (vehicleId) where.vehicleId = vehicleId;

        return (await this.prisma.driverAssignment.findMany({
            where,
            include: ASSIGNMENT_INCLUDE,
            orderBy: { assignmentDate: 'asc' },
        })).map(_shownAssignment);
    }

    async updateAssignmentStatus(assignmentId, status, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const assignment = await this.prisma.driverAssignment.findFirst({
            where: { id: assignmentId, businessProfileId },
        });
        if (!assignment) throw new Error('Assignment not found.');

        if (!ASSIGNMENT_STATUSES.includes(status)) throw _status(new Error('Choose a valid step.'), 400, 'STATUS_INVALID');

        const updates = { status };
        if (status === 'CHECKED_IN') updates.checkedInAt = new Date();
        if (status === 'ON_DUTY') updates.startedAt = new Date();
        if (status === 'COMPLETED') updates.completedAt = new Date();

        return this.prisma.driverAssignment.update({
            where: { id: assignmentId },
            data: updates,
        });
    }

    // The caller's assignments at the workplaces where they are ACTIVE now:
    // one when `businessProfileId` is named, else all of them. The assignment's
    // userId, employee and workplace are separate columns, so all three must
    // agree; a row where they do not is never answered.
    async getDriverSchedule(userId, { startDate, endDate, view } = {}, { businessProfileId = null, now = new Date() } = {}) {
        if (userId === undefined || userId === null) throw _status(new Error('Authentication required.'), 401);
        const jobs = await this.prisma.businessEmployee.findMany({
            where: { userId, status: 'ACTIVE', ...(businessProfileId ? { businessProfileId } : {}) },
            select: { id: true, businessProfileId: true },
        });
        // An owner who drives: their own assignments have no staff record.
        const owned = await this.prisma.businessProfile.findMany({
            where: { userId, ...(businessProfileId ? { id: businessProfileId } : {}) }, select: { id: true },
        });
        jobs.push(...owned.map((business) => ({ id: null, businessProfileId: business.id })));
        if (!jobs.length) {
            if (businessProfileId) {
                throw _status(new Error('You are not an active employee at this business.'), 403, 'NOT_ACTIVE_EMPLOYEE');
            }
            return [];
        }
        if (view === 'work') return this._driverWorkView(userId, jobs, now);

        const where = {
            userId,
            OR: jobs.map((job) => ({ employeeId: job.id, businessProfileId: job.businessProfileId })),
        };
        if (startDate && endDate) {
            where.assignmentDate = { gte: new Date(startDate), lte: new Date(endDate) };
        }

        const rows = await this.prisma.driverAssignment.findMany({
            where,
            include: {
                trip: true,
                vehicle: true,
                // The caller's own employee record: all but the PIN hash.
                employee: {
                    omit: OWN_EMPLOYEE_OMIT,
                    include: {
                        businessProfile: { select: { businessName: true, logoUrl: true } },
                    },
                },
            },
            orderBy: { assignmentDate: 'asc' },
        });
        // Another business's trip or vehicle is never shown.
        const own = (row, linked) => (linked && linked.businessProfileId === row.businessProfileId ? linked : null);
        return rows.map((row) => ({ ...row, trip: own(row, row.trip), vehicle: own(row, row.vehicle) }));
    }

    // What a driver still has to do, in the fields the work screen shows.
    // A trip's own times decide, not assignmentDate: that stays at the first
    // plan when a departure is moved or delayed.
    async _driverWorkView(userId, jobs, now) {
        const recent = new Date(now.getTime() - WORK_VIEW_LATE_MS);
        const today = new Date(now);
        today.setUTCHours(0, 0, 0, 0); // Ghana keeps UTC all year.

        const rows = await this.prisma.driverAssignment.findMany({
            where: {
                userId,
                status: { in: ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'] },
                OR: jobs.flatMap((job) => {
                    const mine = { employeeId: job.id, businessProfileId: job.businessProfileId };
                    const trip = (when) => ({ trip: { is: {
                        businessProfileId: job.businessProfileId,
                        status: { notIn: ENDED_TRIP_STATUSES },
                        ...when,
                    } } });
                    return [
                        { ...mine, ...trip({ OR: [
                            { status: 'DEPARTED' },
                            { departureAt: { gte: recent } },
                            { arrivalAt: { gte: now } },
                        ] }) },
                        { ...mine, status: 'ON_DUTY', ...trip({}) },
                        { ...mine, tripId: null, OR: [{ assignmentDate: { gte: today } }, { status: 'ON_DUTY' }] },
                    ];
                }),
            },
            select: {
                id: true, businessProfileId: true, status: true, role: true, assignmentDate: true,
                trip: { select: {
                    id: true, routeName: true, origin: true, destination: true,
                    departureAt: true, arrivalAt: true, status: true,
                } },
                vehicle: { select: { businessProfileId: true, licensePlate: true } },
            },
        });
        const startsAt = (row) => new Date(row.trip ? row.trip.departureAt : row.assignmentDate).getTime();
        return rows
            .map(({ vehicle, ...row }) => ({
                ...row,
                vehicle: vehicle && vehicle.businessProfileId === row.businessProfileId
                    ? { licensePlate: vehicle.licensePlate } : null,
            }))
            .sort((a, b) => startsAt(a) - startsAt(b) || a.id.localeCompare(b.id));
    }

    // ═══ FLEET MANAGEMENT ═════════════════════════════════════════════════════

    async createMaintenanceRecord({ businessProfileId, vehicleId, type, scheduledDate, description, cost, costGhs, odometer, serviceProvider, notes }) {
        const vehicle = await this.prisma.transitVehicle.findFirst({
            where: { id: vehicleId, businessProfileId },
            select: { id: true },
        });
        if (!vehicle) throw new Error('Vehicle not found for this business.');
        // No day given: the repair is for now.
        const day = scheduledDate ? new Date(scheduledDate) : new Date();
        if (Number.isNaN(day.getTime())) throw _status(new Error('Choose the day.'), 400, 'DATE_INVALID');

        // The cost in cedis (authoritative), stored as typed; never converted.
        const { parseCediAmount, isSent } = require('../cediAmount');
        const cediCost = isSent(costGhs) ? _cedi(() => parseCediAmount(costGhs, 'The cost', { allowZero: true })) : null;

        // VehicleMaintenance uses `description` not `notes`; merge if both provided
        const finalDescription = description || notes;
        return this.prisma.vehicleMaintenance.create({
            data: {
                businessProfileId,
                vehicleId,
                type,
                scheduledDate: day,
                description: finalDescription,
                cost: parseFloat(cost) || 0,
                costGhs: cediCost,
                odometerAtService: odometer ? parseInt(odometer) : null,
                serviceProvider,
                status: 'SCHEDULED',
            },
        });
    }

    async getMaintenanceRecords(businessProfileId, { vehicleId, status, type } = {}) {
        const where = { businessProfileId };
        if (vehicleId) where.vehicleId = vehicleId;
        if (status) where.status = status;
        if (type) where.type = type;

        return this.prisma.vehicleMaintenance.findMany({
            where,
            include: { vehicle: true },
            orderBy: { scheduledDate: 'desc' },
        });
    }

    async updateMaintenanceStatus(maintenanceId, { status, completedDate, actualCost, costGhs, notes, performedBy }, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const maintenance = await this.prisma.vehicleMaintenance.findFirst({
            where: { id: maintenanceId, businessProfileId },
            select: { id: true },
        });
        if (!maintenance) throw new Error('Maintenance record not found.');

        const { parseCediAmount, isSent } = require('../cediAmount');
        const updates = { status };
        // The cost in cedis can be set or corrected at any status.
        if (isSent(costGhs)) updates.costGhs = _cedi(() => parseCediAmount(costGhs, 'The cost', { allowZero: true }));
        if (status === 'COMPLETED') {
            updates.completedDate = completedDate ? new Date(completedDate) : new Date();
            if (actualCost) updates.cost = parseFloat(actualCost);
        }
        if (notes) updates.description = notes;
        // if (performedBy) — no performedBy field in schema, skip

        // Once a quote exists the journal owns completion and actual cost.
        // Include the version in the write so a concurrent first quote wins safely.
        try {
            return await this.prisma.vehicleMaintenance.update({
                where: { id: maintenanceId, businessProfileId, journalVersion: 0 },
                data: updates,
            });
        } catch (err) {
            if (err.code !== 'P2025') throw err;
            throw Object.assign(new Error('Open the repair journal to update this service.'), {
                statusCode: 409, code: 'REPAIR_JOURNAL_REQUIRED',
            });
        }
    }

    async getFleetOverview(businessProfileId) {
        const vehicles = await this.prisma.transitVehicle.findMany({
            where: { businessProfileId },
            include: {
                maintenances: {
                    where: { status: { in: ['SCHEDULED', 'IN_PROGRESS', 'OVERDUE'] } },
                    orderBy: { scheduledDate: 'asc' },
                    include: { repairEvents: { orderBy: { revision: 'desc' }, take: 1, select: { action: true, amountGhs: true } } },
                },
                papers: { select: PAPER_SELECT, orderBy: { endsOn: 'asc' } },
                driverAssignments: {
                    where: { status: { in: ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'] } },
                    take: 1,
                },
                seatMap: { select: { layout: true, rows: true, cols: true, updatedAt: true } },
            },
        });

        return vehicles.map(v => ({
            id: v.id,
            type: v.type,
            make: v.make,
            model: v.model,
            year: v.year,
            color: v.color,
            licensePlate: v.licensePlate,
            capacity: v.capacity,
            isActive: v.isActive,
            driverName: v.driverName,
            driverPhone: v.driverPhone,
            imageUrl: v.imageUrl,
            imageUrls: picturesOf(v),
            // Sent back when the vehicle is saved (expectedUpdatedAt).
            updatedAt: v.updatedAt,
            currentStatus: v.isActive ? 'ACTIVE' : 'INACTIVE',
            activeAssignment: v.driverAssignments?.[0] || null,
            pendingMaintenance: (v.maintenances || []).map(({ repairEvents, ...record }) => record),
            needsMaintenance: (v.maintenances || []).length > 0,
            seatMap: v.seatMap || null,
            // What needs somebody, worst first: [{ kind, text }].
            attention: attentionOf({ ...v, seatMap: v.seatMap || null }, {
                papers: (v.papers || []).map((p) => paperView(p)), repairs: (v.maintenances || []).map(repairView),
            }),
        }));
    }

    // A vehicle's seat map, saved from the fleet page. Same checks as the
    // trip seat-map save (transitSeatLayout): a valid grid, and never
    // removing, blanking or blocking a seat that has an active booking.
    async saveSeatMap(vehicleId, { layout, rows, cols } = {}, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const vehicle = await this.prisma.transitVehicle.findFirst({
            where: { id: vehicleId, businessProfileId },
            select: { id: true },
        });
        if (!vehicle) throw _status(new Error('Vehicle not found.'), 404);
        const { saveVehicleSeatMap } = require('../transitSeatLayout');
        const { seatMap } = await _withStatus(() => saveVehicleSeatMap(this.prisma, { vehicleId, layout, rows, cols }));
        return seatMap;
    }

    // ═══ LIVE MANIFESTS ═══════════════════════════════════════════════════════

    // The business's passenger list for one of its trips: the same manifest
    // the owner's app shows (transitBoardingService.buildTripManifest), built
    // from the trip's transit bookings, by seat. Staff reach it through the
    // business routes' permission check (transit.manifests.view); the trip
    // must belong to the business in context. (It used to read
    // trip.reservations, a relation transit trips do not have, so every
    // manifest request failed.)
    async getTripManifest(tripId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const trip = await this.prisma.transitTrip.findFirst({
            where: { id: tripId, businessProfileId },
            select: { id: true },
        });
        if (!trip) throw _status(new Error('Trip not found.'), 404);
        // The business in context, by id (it was the owner's user id, which
        // matches every business that owner has).
        const { buildTripManifest } = require('../transitBoardingService');
        return _withStatus(() => buildTripManifest(this.prisma, { tripId, businessProfileId }));
    }

    // Boarding from the manifest by ID check: staff compared the passenger's
    // photo and ID with the booking. Same rule as the owner's app
    // (transitBoardingService.boardByIdCheck): the business must allow ID
    // check boarding, the AZM-ID must be the passenger's, and the booking must
    // be CONFIRMED. The booking must belong to the business in context;
    // actorUserId (who boarded them) is recorded on the boarding.
    async boardPassenger({ bookingId, azamanId, actorUserId = null } = {}, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        if (!bookingId) throw _status(new Error('bookingId is required.'), 400);
        const booking = await this.prisma.transitBooking.findFirst({
            where: { id: bookingId, businessProfileId },
            select: { id: true },
        });
        if (!booking) throw _status(new Error('Booking not found.'), 404);
        const { boardByIdCheck } = require('../transitBoardingService');
        return _withStatus(() => boardByIdCheck(this.prisma, { bookingId, businessProfileId, actorUserId, azamanId }));
    }

    // Get all manifests for a date
    async getDailyManifests(businessProfileId, date) {
        const targetDate = new Date(date);
        const nextDay = new Date(targetDate);
        nextDay.setDate(nextDay.getDate() + 1);

        const trips = await this.prisma.transitTrip.findMany({
            where: {
                businessProfileId,
                departureAt: { gte: targetDate, lt: nextDay },
            },
            orderBy: { departureAt: 'asc' },
        });

        const manifests = [];
        for (const trip of trips) {
            const manifest = await this.getTripManifest(trip.id, businessProfileId);
            manifests.push(manifest);
        }

        return manifests;
    }
    // ═══ MODULE 05: ROUTE TEMPLATES ═════════════════════════════════════════

    async createRouteTemplate({ businessProfileId, name, origin, destination, typicalFareUsdc, typicalDurationMins, vehicleId, defaultDepartureTimes, notes }) {
        if (vehicleId) {
            const vehicle = await this.prisma.transitVehicle.findFirst({
                where: { id: vehicleId, businessProfileId },
                select: { id: true },
            });
            if (!vehicle) throw new Error('Vehicle not found for this business.');
        }

        return this.prisma.transitRouteTemplate.create({
            data: {
                businessProfileId,
                name,
                origin,
                destination,
                typicalFareUsdc: typicalFareUsdc || 0,
                typicalDurationMins,
                vehicleId: vehicleId || null,
                defaultDepartureTimes: defaultDepartureTimes || null,
                notes,
                isActive: true,
            },
        });
    }

    async getRouteTemplates(businessProfileId) {
        return this.prisma.transitRouteTemplate.findMany({
            where: { businessProfileId },
            include: { vehicle: true },
            orderBy: { createdAt: 'desc' },
        });
    }

    async deleteRouteTemplate(businessProfileId, templateId) {
        const tpl = await this.prisma.transitRouteTemplate.findFirst({
            where: { id: templateId, businessProfileId },
        });
        if (!tpl) throw new Error('Route template not found.');
        return this.prisma.transitRouteTemplate.delete({ where: { id: templateId } });
    }

    async generateTripsFromTemplate({ businessProfileId, templateId, startDate, daysAhead = 30 }) {
        const tpl = await this.prisma.transitRouteTemplate.findFirst({
            where: { id: templateId, businessProfileId },
        });
        if (!tpl) throw new Error('Route template not found.');

        let vehicleCapacity = 0;
        if (tpl.vehicleId) {
            const vehicle = await this.prisma.transitVehicle.findFirst({
                where: { id: tpl.vehicleId, businessProfileId },
                select: { capacity: true },
            });
            if (!vehicle) throw new Error('Route template vehicle no longer belongs to this business.');
            vehicleCapacity = vehicle.capacity || 0;
        }

        const start = new Date(startDate);
        const created = [];
        const departureTimes = tpl.defaultDepartureTimes || ['07:00'];

        for (let d = 0; d < daysAhead; d++) {
            const day = new Date(start);
            day.setDate(day.getDate() + d);

            for (const timeStr of departureTimes) {
                const [hh, mm] = timeStr.split(':').map(Number);
                const departureAt = new Date(day);
                departureAt.setHours(hh, mm || 0, 0, 0);

                const arrivalAt = tpl.typicalDurationMins
                    ? new Date(departureAt.getTime() + tpl.typicalDurationMins * 60000)
                    : null;

                const trip = await this.prisma.transitTrip.create({
                    data: {
                        businessProfileId,
                        vehicleId: tpl.vehicleId,
                        routeName: tpl.name,
                        origin: tpl.origin,
                        destination: tpl.destination,
                        departureAt,
                        arrivalAt,
                        fareUsdc: tpl.typicalFareUsdc,
                        availableSeats: vehicleCapacity,
                        status: 'SCHEDULED',
                    },
                });
                created.push(trip);
            }
        }
        return { count: created.length, trips: created };
    }

    // ═══ MODULE 05: TRIP CANCEL WITH REFUND ═════════════════════════════════

    async cancelTripWithRefund({ businessProfileId, tripId }) {
        const trip = await this.prisma.transitTrip.findFirst({
            where: { id: tripId, businessProfileId },
            include: {
                bookings: { where: { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } } },
            },
        });
        if (!trip) throw new Error('Trip not found.');
        if (trip.status === 'CANCELLED') throw new Error('Trip already cancelled.');

        const affectedBookings = trip.bookings;

        // Cancel the trip
        await this.prisma.transitTrip.update({
            where: { id: tripId },
            data: { status: 'CANCELLED' },
        });

        // Cancel all active bookings
        if (affectedBookings.length > 0) {
            await this.prisma.transitBooking.updateMany({
                where: { transitTripId: tripId, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
                data: { status: 'CANCELLED' },
            });
        }

        return {
            tripId,
            cancelledBookings: affectedBookings.length,
            bookings: affectedBookings.map(b => ({
                id: b.id,
                userId: b.userId,
                amountUsdc: b.amountUsdc,
                status: 'CANCELLED',
            })),
            note: 'Trip cancelled. Bookings marked CANCELLED — escrow refund should be triggered via existing dispute/refund path.',
        };
    }

    // ═══ MODULE 05: VEHICLE MAINTENANCE OVERDUE CHECK ════════════════════════

    async getMaintenanceOverdueVehicles(businessProfileId) {
        const vehicles = await this.prisma.transitVehicle.findMany({
            where: { businessProfileId, isActive: true },
            include: {
                maintenances: {
                    where: { status: 'SCHEDULED' },
                    orderBy: { scheduledDate: 'asc' },
                },
            },
        });

        const now = new Date();
        return vehicles.filter(v => {
            const overdueMaint = v.maintenances.some(m => new Date(m.scheduledDate) < now);
            return overdueMaint;
        }).map(v => ({
            id: v.id,
            make: v.make,
            model: v.model,
            licensePlate: v.licensePlate,
            overdueSince: v.maintenances.find(m => new Date(m.scheduledDate) < now)?.scheduledDate,
        }));
    }

    // ═══ MODULE 05: PROOF OF DELIVERY ═══════════════════════════════════════

    async updateCargoProofOfDelivery({ businessProfileId, cargoId, proofOfDeliveryUrl }) {
        const cargo = await this.prisma.cargoParcel.findFirst({
            where: { id: cargoId, businessProfileId },
        });
        if (!cargo) throw new Error('Cargo parcel not found.');

        return this.prisma.cargoParcel.update({
            where: { id: cargoId },
            data: {
                proofOfDeliveryUrl,
                status: cargo.status === 'IN_TRANSIT' ? 'DELIVERED' : cargo.status,
                deliveredAt: cargo.status === 'IN_TRANSIT' ? new Date() : cargo.deliveredAt,
            },
        });
    }

}

module.exports = { TransitOpsService };
