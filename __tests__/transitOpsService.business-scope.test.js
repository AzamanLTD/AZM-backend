const { TransitOpsService } = require('../services/businessOS/transitOpsService');

// assignDriver locks and reads inside one transaction: the stub is its own tx.
const withTx = (prisma) => Object.assign(prisma, {
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((fn) => fn(prisma)),
});

describe('TransitOpsService business scoping', () => {
    const bpA = 'business-a';
    const bpB = 'business-b';

    test('rejects assignment status updates outside the business', async () => {
        const prisma = {
            driverAssignment: {
                findFirst: jest.fn().mockResolvedValue(null),
                update: jest.fn(),
            },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.updateAssignmentStatus('assignment-b', 'CHECKED_IN', bpA))
            .rejects.toThrow('Assignment not found.');
        expect(prisma.driverAssignment.findFirst).toHaveBeenCalledWith({
            where: { id: 'assignment-b', businessProfileId: bpA },
        });
        expect(prisma.driverAssignment.update).not.toHaveBeenCalled();
    });

    test('rejects maintenance updates outside the business', async () => {
        const prisma = {
            vehicleMaintenance: {
                findFirst: jest.fn().mockResolvedValue(null),
                update: jest.fn(),
            },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.updateMaintenanceStatus('maintenance-b', { status: 'COMPLETED' }, bpA))
            .rejects.toThrow('Maintenance record not found.');
        expect(prisma.vehicleMaintenance.findFirst).toHaveBeenCalledWith({
            where: { id: 'maintenance-b', businessProfileId: bpA },
            select: { id: true },
        });
        expect(prisma.vehicleMaintenance.update).not.toHaveBeenCalled();
    });

    test('rejects manifest reads outside the business', async () => {
        const prisma = {
            transitTrip: {
                findFirst: jest.fn().mockResolvedValue(null),
            },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.getTripManifest('trip-b', bpA))
            .rejects.toThrow('Trip not found.');
        expect(prisma.transitTrip.findFirst).toHaveBeenCalledWith({
            where: { id: 'trip-b', businessProfileId: bpA },
            select: { id: true },
        });
    });

    // Boarding is by the trip's transit booking (not a Reservation): another
    // business's booking reads as missing and nothing is written. The
    // same-business path is in transit-manifest-vehicle-capacity.test.js.
    test('rejects boarding a booking outside the business', async () => {
        const prisma = {
            transitBooking: {
                findFirst: jest.fn().mockResolvedValue(null),
                update: jest.fn(),
            },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.boardPassenger({ bookingId: 'booking-b', azamanId: 'AZM-1' }, bpA))
            .rejects.toThrow('Booking not found.');
        expect(prisma.transitBooking.findFirst).toHaveBeenCalledWith({
            where: { id: 'booking-b', businessProfileId: bpA },
            select: { id: true },
        });
        expect(prisma.transitBooking.update).not.toHaveBeenCalled();
    });

    test('rejects assignment to a foreign trip or vehicle', async () => {
        const prisma = {
            businessEmployee: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 'employee-a', businessProfileId: bpA, role: 'DRIVER', status: 'ACTIVE', userId: 11,
                }),
            },
            transitTrip: {
                findFirst: jest.fn().mockResolvedValue(null),
            },
            transitVehicle: { findFirst: jest.fn() },
            driverAssignment: { findFirst: jest.fn(), create: jest.fn() },
        };
        const svc = new TransitOpsService(withTx(prisma));

        await expect(svc.assignDriver({
            businessProfileId: bpA,
            employeeId: 'employee-a',
            tripId: 'trip-b',
            vehicleId: 'vehicle-b',
            assignmentDate: '2026-09-02',
        })).rejects.toThrow('Trip not found for this business.');
        expect(prisma.transitVehicle.findFirst).not.toHaveBeenCalled();
        expect(prisma.driverAssignment.create).not.toHaveBeenCalled();
    });

    test('rejects maintenance creation with a foreign vehicle', async () => {
        const prisma = {
            transitVehicle: {
                findFirst: jest.fn().mockResolvedValue(null),
            },
            vehicleMaintenance: { create: jest.fn() },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.createMaintenanceRecord({
            businessProfileId: bpA,
            vehicleId: 'vehicle-b',
            type: 'SERVICE',
            scheduledDate: '2026-09-03',
        })).rejects.toThrow('Vehicle not found for this business.');
        expect(prisma.vehicleMaintenance.create).not.toHaveBeenCalled();
    });

    test('rejects route generation when the template vehicle is foreign', async () => {
        const prisma = {
            transitRouteTemplate: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 'template-a',
                    businessProfileId: bpA,
                    vehicleId: 'vehicle-b',
                    name: 'Accra–Kumasi',
                    origin: 'Accra',
                    destination: 'Kumasi',
                    typicalFareUsdc: 10,
                    typicalDurationMins: 300,
                    defaultDepartureTimes: ['07:00'],
                }),
            },
            transitVehicle: {
                findFirst: jest.fn().mockResolvedValue(null),
            },
            transitTrip: { create: jest.fn() },
        };
        const svc = new TransitOpsService(prisma);

        await expect(svc.generateTripsFromTemplate({
            businessProfileId: bpA,
            templateId: 'template-a',
            startDate: '2026-09-03',
            daysAhead: 1,
        })).rejects.toThrow('Route template vehicle no longer belongs to this business.');
        expect(prisma.transitTrip.create).not.toHaveBeenCalled();
    });
});

describe('Driver schedule', () => {
    test.each(['CANCELLED', 'ARRIVED', 'COMPLETED'])('refuses a new assignment on a %s trip', async status => {
        const prisma = {
            businessEmployee: { findUnique: jest.fn().mockResolvedValue({ businessProfileId: 'shop', userId: 'u', role: 'DRIVER', status: 'ACTIVE' }) },
            transitTrip: { findFirst: jest.fn().mockResolvedValue({ status }) },
            driverAssignment: { create: jest.fn() },
        };
        await expect(new TransitOpsService(withTx(prisma)).assignDriver({
            businessProfileId: 'shop', employeeId: 'driver', tripId: 'closed', assignmentDate: '2026-12-21',
        })).rejects.toThrow('Cannot assign a driver to a closed trip.');
        expect(prisma.driverAssignment.create).not.toHaveBeenCalled();
    });
    const departureAt = new Date('2026-12-21T23:00:00Z');
    const arrivalAt = new Date('2026-12-22T03:00:00Z');
    test.each([true, false])('uses all active intervals across midnight (conflict %s)', async conflict => {
        const prisma = {
            businessEmployee: { findUnique: jest.fn().mockResolvedValue({ businessProfileId: 'shop', userId: 'u', role: 'DRIVER', status: 'ACTIVE' }) },
            transitTrip: { findFirst: jest.fn().mockResolvedValue({ departureAt, arrivalAt }) },
            driverAssignment: {
                // Only the interval query (the one with a trip filter) finds it.
                findFirst: jest.fn(async ({ where }) => (conflict && where.trip ? { id: 'overlap' } : null)),
                create: jest.fn().mockResolvedValue({ id: 'saved' }),
            },
        };
        const result = new TransitOpsService(withTx(prisma)).assignDriver({
            businessProfileId: 'shop', employeeId: 'driver', tripId: 'night', assignmentDate: '2026-12-21',
        });
        if (conflict) {
            await expect(result).rejects.toMatchObject({ statusCode: 409 });
            expect(prisma.driverAssignment.create).not.toHaveBeenCalled();
        } else {
            await expect(result).resolves.toEqual({ id: 'saved' });
        }
        expect(prisma.driverAssignment.findFirst).toHaveBeenCalledWith({
            where: {
                businessProfileId: 'shop', employeeId: 'driver',
                status: { in: ['ASSIGNED', 'CHECKED_IN', 'ON_DUTY'] },
                trip: { is: { status: { notIn: ['CANCELLED', 'ARRIVED', 'COMPLETED'] }, departureAt: { lt: arrivalAt }, arrivalAt: { gt: departureAt } } },
            },
            select: { id: true },
        });
    });
});
