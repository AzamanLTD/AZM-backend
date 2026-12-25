// services/businessOS/employeeFields.js
// =============================================================================
// Which BusinessEmployee columns an answer may carry.
//
// A BusinessEmployee row holds the kiosk PIN hash (pinCode, a bcrypt hash of a
// 4 to 8 digit PIN that can be cracked offline), pay (salary, hourly rate,
// accrued and early-withdrawn wages), the emergency contact and private notes.
// Whole rows used to be sent beside shifts, swaps, time off, feedback,
// housekeeping tasks, driver assignments and payroll records, so any coworker
// could read them. The business export (GET /export) already kept PINs,
// contacts and notes out and pay to payroll staff; these follow the same rule.
// =============================================================================

// An employee shown beside something else (a shift, a swap, a task, a driver
// assignment, a time-off request, feedback, a payroll record). The portal
// reads user.username, title, role and id; the app reads user.username.
const EMPLOYEE_PEER_SELECT = {
    id: true,
    role: true,
    title: true,
    department: true,
    status: true,
    userId: true,
    user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
};

// The name shown for a person, in records and notices.
const NAME_SELECT = { username: true, displayName: true };
const nameOf = (user) => user?.displayName?.trim() || user?.username || 'Somebody';

// Pay columns: sent only to holders of a payroll right (the export's rule).
const EMPLOYEE_PAY_FIELDS = [
    'payrollType', 'salaryAmount', 'hourlyRate', 'salaryAmountGhs', 'hourlyRateGhs', 'paymentPreference', 'accruedWages', 'withdrawnEarly', 'ewaEligible',
];
const PAY_RIGHTS = ['payroll.view', 'payroll.process'];

const holdsPayRight = (permissions) => {
    const perms = Array.isArray(permissions) ? permissions : [];
    return perms.includes('*') || PAY_RIGHTS.some((k) => perms.includes(k));
};

// The employee's own record (GET /employees/me, the worker dashboard): all of
// it but the PIN hash.
const OWN_EMPLOYEE_OMIT = { pinCode: true };

// An employee row in the team list, the employee page and the answers to
// creating or changing an employee: never the PIN hash, and pay only for
// payroll staff. Notes stay: managers read them on the team page.
const employeeOmit = (permissions) => ({
    pinCode: true,
    ...(holdsPayRight(permissions) ? {} : Object.fromEntries(EMPLOYEE_PAY_FIELDS.map((f) => [f, true]))),
});

// The answer to a change: for a person, what their rights let them see; for
// a trusted server-side caller (no person acting), the row as the service
// keeps it, still without the PIN hash. Every route passes the person.
const answerOmit = (actor) => (actor ? employeeOmit(actor.permissions) : OWN_EMPLOYEE_OMIT);

module.exports = {
    NAME_SELECT,
    nameOf,
    EMPLOYEE_PEER_SELECT,
    EMPLOYEE_PAY_FIELDS,
    OWN_EMPLOYEE_OMIT,
    holdsPayRight,
    employeeOmit,
    answerOmit,
};
