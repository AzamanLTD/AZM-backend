// test-support/mutatingRoutes.js
// Reads every route file and the mount table, and lists each POST / PUT / PATCH / DELETE route with its
// full path, so a test can check that the freeze list (services/accountDeletion/freezeRoutes.js) has
// classified every one. Text-based on purpose: it needs no database and no running app.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ROUTES_DIR = path.join(ROOT, 'routes');
const INDEX_FILE = path.join(ROOT, 'src', 'routes', 'index.js');

/** [{ file, method, route }] for every mutating route in one route file. */
function scanFile(file) {
    const src = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
    const out = [];
    const direct = /\b([A-Za-z_]\w*)\.(post|put|patch|delete)\s*\(\s*(['"`])([^'"`]*)\3/g;
    let m;
    while ((m = direct.exec(src))) out.push({ file, receiver: m[1], method: m[2].toUpperCase(), route: m[4] });
    // router.route('/x').post(...).delete(...)
    const chained = /\b([A-Za-z_]\w*)\.route\(\s*(['"`])([^'"`]*)\2\)((?:\s*\.\s*\w+\([^)]*\))+)/g;
    while ((m = chained.exec(src))) {
        for (const verb of m[4].matchAll(/\.\s*(post|put|patch|delete)\(/g)) out.push({ file, receiver: m[1], method: verb[1].toUpperCase(), route: m[3] });
    }
    return out;
}

/** { 'sharedVaultRoutes.js': ['/api/shared-vaults'], ... } from the mount table in src/routes/index.js. */
function mountsByFile() {
    const src = fs.readFileSync(INDEX_FILE, 'utf8');
    const out = {};
    for (const line of src.split(/\r?\n/)) {
        const m = line.match(/app\.use\(\s*'(\/[^']*)'.*require\('\.\.\/\.\.\/routes\/([A-Za-z0-9_]+)'\)/);
        if (m) (out[`${m[2]}.js`] = out[`${m[2]}.js`] || []).push(m[1]);
    }
    return out;
}

function allMutatingRoutes() {
    const out = [];
    for (const file of fs.readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.js')).sort()) out.push(...scanFile(file));
    return out;
}

module.exports = { scanFile, mountsByFile, allMutatingRoutes, ROUTES_DIR };
