// services/businessOS/cediPay.js
// =============================================================================
// Pay in cedis: what a person earns, what a payslip says, what was earned so
// far this month.
//
// What was agreed in cedis is kept in cedis (BusinessEmployee.salaryAmountGhs,
// hourlyRateGhs) and decides. The figures made from it are exact to the pesewa
// and never touch a rate. A row from before that has only USDC: it is shown at
// today's rate and marked approximate, or without a figure when there is no
// rate. A figure nobody knows is null, never 0.
//
// This only works figures out. No wage is paid from here, and pay agreed in
// cedis cannot be paid or drawn early through the older USDC ways
// (payrollService.disbursePayroll, ewaService.requestWithdrawal refuse it).
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { calculatePayroll } = require('../../utils/payrollMath');
const { readRate } = require('../merchantCediText');
const { EMPLOYEE_PEER_SELECT } = require('./employeeFields');

const D = (value) => new Prisma.Decimal(value);
const known = (value) => value !== null && value !== undefined;
const cedis = (value) => D(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const text = (value) => cedis(value).toFixed(2);
// A month of work, as the older accrual counts it.
const HOURS_IN_A_MONTH = 160;

/** The cedis agreed for the way this person is paid, or null: agreed before cedis were kept. */
function agreedCedis(employee) {
    const agreed = employee?.payrollType === 'HOURLY' ? employee?.hourlyRateGhs : employee?.salaryAmountGhs;
    return known(agreed) ? D(agreed) : null;
}
const isCediPay = (employee) => agreedCedis(employee) !== null;

/** What the period comes to in cedis, or null when the pay is not agreed in cedis. */
function payrollInCedis(employee, shifts) {
    const agreed = agreedCedis(employee);
    if (agreed === null) return null;
    const sum = calculatePayroll({ payrollType: employee.payrollType, salaryAmount: agreed, hourlyRate: agreed }, shifts, { scale: 2 });
    // Taken early, before pay was kept in cedis: in USDC, so what is left in
    // cedis is not known.
    const net = D(employee.withdrawnEarly ?? 0).isZero() ? sum.netAmount : null;
    return { baseAmountGhs: sum.baseAmount, overtimeAmountGhs: sum.overtimeAmount, grossAmountGhs: sum.grossAmount, netAmountGhs: net };
}

/**
 * What a payroll row says in cedis:
 * { currency, gross, net, base, overtime, takenEarly, approximate } as
 * "2000.00", or null when there is nothing honest to say.
 */
function payOf(record, rate = null) {
    if (known(record.grossAmountGhs)) {
        return {
            currency: 'GHS',
            gross: text(record.grossAmountGhs),
            net: known(record.netAmountGhs) ? text(record.netAmountGhs) : null,
            base: text(record.baseAmountGhs ?? 0),
            overtime: text(record.overtimeAmountGhs ?? 0),
            takenEarly: D(record.ewaDeduction ?? 0).isZero() ? '0.00' : null,
            approximate: false,
        };
    }
    if (!rate || !known(record.grossAmount)) return null;
    const at = (usdc) => text(D(usdc ?? 0).times(D(String(rate))));
    return {
        currency: 'GHS',
        gross: at(record.grossAmount), net: at(record.netAmount), base: at(record.baseAmount), overtime: at(record.overtimeAmount),
        takenEarly: at(record.ewaDeduction), approximate: true,
    };
}

// What payOf reads of a payroll row, for a query that wants only the figures.
const PAY_FIGURES = Object.freeze({
    grossAmount: true, netAmount: true, baseAmount: true, overtimeAmount: true, ewaDeduction: true,
    grossAmountGhs: true, netAmountGhs: true, baseAmountGhs: true, overtimeAmountGhs: true,
});

const withoutColumns = ({ grossAmountGhs: _g, netAmountGhs: _n, baseAmountGhs: _b, overtimeAmountGhs: _o, ...row }) => row;

/** One payslip for the person it is about. Exact cedis stand in the usual names, with currency GHS. */
function payslip(record, rate) {
    const pay = payOf(record, rate);
    const row = withoutColumns(record);
    if (!pay || pay.approximate) return { ...row, currency: null, pay };
    return {
        ...row, currency: 'GHS', pay,
        grossAmount: pay.gross, netAmount: pay.net, baseAmount: pay.base, overtimeAmount: pay.overtime, ewaDeduction: pay.takenEarly,
    };
}

/** One row of the payroll page: the older columns as they were, and the cedis beside them. */
function payrollRow(record, rate) {
    const row = { ...withoutColumns(record), pay: payOf(record, rate) };
    // Agreed in cedis on a day without a rate: there is no USDC figure to give.
    if (known(record.grossAmountGhs) && !D(record.grossAmountGhs).isZero() && D(record.grossAmount ?? 0).isZero()) {
        Object.assign(row, { grossAmount: null, netAmount: null, baseAmount: null, overtimeAmount: null });
    }
    return row;
}

const needsRate = (records) => records.some((record) => !known(record.grossAmountGhs));
const rateFor = async (prisma, records) => (needsRate(records) ? readRate(prisma) : null);

async function payrollRows(prisma, records) {
    const rate = await rateFor(prisma, records);
    return records.map((record) => payrollRow(record, rate));
}

/** The month's totals in cedis. A total with a missing part is null, not a smaller number. */
async function payrollTotals(prisma, records) {
    const rate = await rateFor(prisma, records);
    const pays = records.map((record) => payOf(record, rate));
    const total = (key) => (pays.every((pay) => pay && pay[key] !== null) ? pays.reduce((sum, pay) => sum.plus(pay[key]), D(0)).toFixed(2) : null);
    return {
        currency: 'GHS', gross: total('gross'), net: total('net'), overtime: total('overtime'), takenEarly: total('takenEarly'),
        approximate: pays.some((pay) => pay?.approximate), withoutFigure: pays.filter((pay) => !pay || pay.net === null).length,
    };
}

/**
 * A person's own payslips, newest first. At a workplace they name (also one
 * they left); else at the job they have now (`currentBusinessId`); else all.
 */
async function payslipsOf(prisma, { userId, businessProfileId = null, period }) {
    const records = await prisma.payrollRecord.findMany({
        where: { userId, ...(businessProfileId ? { businessProfileId } : {}), ...(typeof period === 'string' && period ? { period } : {}) },
        include: { employee: { select: EMPLOYEE_PEER_SELECT }, businessProfile: { select: { id: true, businessName: true } } },
        orderBy: { period: 'desc' },
    });
    const rate = await rateFor(prisma, records);
    return records.map((record) => payslip(record, rate));
}

// ── Earned so far ───────────────────────────────────────────────────────────

const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The days of "2026-12", or null when it is not a month. */
function periodRange(period) {
    const match = PERIOD.exec(typeof period === 'string' ? period : '');
    if (!match) return null;
    const [year, month] = [Number(match[1]), Number(match[2])];
    return { from: new Date(year, month - 1, 1), to: new Date(year, month, 0, 23, 59, 59) };
}
const periodOf = (now) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

function earned(employee, shifts) {
    const agreed = agreedCedis(employee);
    if (agreed === null) return null;
    const sum = payrollInCedis(employee, shifts);
    if (employee.payrollType === 'HOURLY') return sum.grossAmountGhs;
    // A salary is earned hour by hour, and never more than the salary.
    const minutes = shifts.reduce((total, s) => total + Math.max(0, (s.actualMinutes || 0) - (s.breakMinutes || 0)), 0);
    return Prisma.Decimal.min(agreed, cedis(agreed.times(minutes).div(HOURS_IN_A_MONTH * 60)));
}

/**
 * Earned this month from finished shifts, in cedis: Map(employeeId → Decimal),
 * without the people whose pay is not agreed in cedis.
 */
async function earnedThisMonth(prisma, employees, now = new Date()) {
    const paid = employees.filter(isCediPay);
    if (paid.length === 0) return new Map();
    const { from, to } = periodRange(periodOf(now));
    const shifts = await prisma.shift.findMany({
        where: { employeeId: { in: paid.map((e) => e.id) }, status: 'CLOCKED_OUT', shiftDate: { gte: from, lte: to } },
        select: { employeeId: true, actualMinutes: true, breakMinutes: true },
    });
    return new Map(paid.map((e) => [e.id, earned(e, shifts.filter((s) => s.employeeId === e.id))]));
}

/**
 * What the person reads about this month: { currency, accruedWages,
 * withdrawnEarly, ewaAvailable, pay }. The first four in cedis with currency
 * GHS when the pay is agreed in cedis, else as they were with currency null;
 * `pay` always says the earned sum in cedis, or is null.
 */
async function earningsOf(prisma, employee, now = new Date()) {
    const taken = Number(employee.withdrawnEarly);
    if (isCediPay(employee)) {
        const sum = (await earnedThisMonth(prisma, [employee], now)).get(employee.id);
        return {
            currency: 'GHS', accruedWages: Number(sum), withdrawnEarly: taken ? null : 0, ewaAvailable: 0,
            pay: { currency: 'GHS', earned: text(sum), approximate: false },
        };
    }
    const accrued = Number(employee.accruedWages);
    const hasPay = known(employee.payrollType === 'HOURLY' ? employee.hourlyRate : employee.salaryAmount);
    const rate = hasPay ? await readRate(prisma) : null;
    return {
        currency: null, accruedWages: accrued, withdrawnEarly: taken, ewaAvailable: Math.max(0, accrued * 0.30 - taken),
        pay: rate ? { currency: 'GHS', earned: text(D(String(employee.accruedWages ?? 0)).times(D(String(rate)))), approximate: true } : null,
    };
}

module.exports = {
    PAY_FIGURES,
    earned, earningsOf,
    agreedCedis, isCediPay, payrollInCedis, payOf, payslip, payrollRows, payrollTotals, payslipsOf, periodRange, earnedThisMonth,
};
