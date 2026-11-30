// =============================================================================
// admin_alert goes to the admin room only.
//
// Twenty-eight places sent admin_alert with io.emit, which reaches every
// connected socket: a disputed trade's reason, withdrawal references, user
// ids and provider errors, payout ids and amounts, treasury and hot-wallet
// balances. One more sent it to 'admin_spy', a room nobody joins, so admins
// never saw it. Now every admin_alert is sent to admin_spy_room, the room
// the admin portal joins on connect (the role-checked join_admin_spy in
// src/sockets/connectionHandler.js).
//
// The behaviour is pinned per emitter in payout-batch-worker,
// final-realtime-contracts, financial-realtime-contracts and the pg suites;
// this sweep makes sure no emitter in the runtime code is left out.
// =============================================================================

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['controllers', 'services', 'workers', 'middleware', 'routes', 'src', 'utils'];

function jsFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
            out.push(...jsFiles(full));
        } else if (entry.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

const sources = DIRS.flatMap((d) => jsFiles(path.join(ROOT, d)))
    .map((file) => ({ file: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') }));

describe('admin_alert', () => {
    test('the sweep reads the files that send it', () => {
        const senders = sources.filter((s) => /['"]admin_alert['"]/.test(s.text)).map((s) => s.file.replace(/\\/g, '/'));
        expect(senders).toEqual(expect.arrayContaining([
            'controllers/tradeController.js', 'controllers/withdrawalController.js', 'workers/payoutBatchWorker.js',
        ]));
    });

    test('is never sent to every socket', () => {
        const broadcasts = [];
        for (const { file, text } of sources) {
            const re = /(?:^|[^.\w])((?:this\.)?io)\s*\.\s*emit\(\s*['"]admin_alert['"]/g;
            let m;
            while ((m = re.exec(text))) broadcasts.push(`${file}:${text.slice(0, m.index).split('\n').length}`);
        }
        expect(broadcasts).toEqual([]);
    });

    test('is sent only to admin_spy_room', () => {
        const elsewhere = [];
        for (const { file, text } of sources) {
            const re = /\.to\(\s*([^)]*?)\s*\)\s*\.\s*emit\(\s*['"]admin_alert['"]/g;
            let m;
            while ((m = re.exec(text))) {
                if (m[1] !== "'admin_spy_room'" && m[1] !== 'ADMIN_ROOM') elsewhere.push(`${file}: ${m[1]}`);
            }
        }
        expect(elsewhere).toEqual([]);
    });
});
