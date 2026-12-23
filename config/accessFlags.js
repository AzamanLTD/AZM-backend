// config/accessFlags.js
// =============================================================================
// Switches for the access model (13 Dec 2026). Every one is OFF unless the
// environment turns it on, and read at the moment of use so a test or an
// operator change takes effect without a restart of the module cache.
//
//   ACCESS_OUTLET_SCOPING=on
//     Staff whose rights are limited to some outlets (no whole-business role
//     assignment) are refused, with OUTLET_FORBIDDEN, on every route that has
//     not been converted to name its outlet (requirePermission(key, { outlet })).
//     Off (the default): nothing changes for anyone.
// =============================================================================
'use strict';

const ON_VALUES = new Set(['1', 'true', 'on', 'yes']);

const flagIsOn = (name, env = process.env) => ON_VALUES.has(String(env[name] ?? '').trim().toLowerCase());

/** Default-deny for outlet-limited staff on unconverted routes. OFF by default. */
const outletScopingEnabled = (env = process.env) => flagIsOn('ACCESS_OUTLET_SCOPING', env);

module.exports = { outletScopingEnabled, flagIsOn };
