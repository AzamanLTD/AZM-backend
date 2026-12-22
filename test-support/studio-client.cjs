'use strict';
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');

async function run() {
    const portal = path.resolve(process.argv[2]);
    const lab = fork(path.join(__dirname, 'publishing-loopback.cjs'), [], {
        env: { ...process.env, PUBLISHING_LAB: '1' }, windowsHide: true,
    });
    const closed = once(lab, 'exit');
    try {
        const ready = await Promise.race([once(lab, 'message'), closed]);
        if (ready[0] !== 'ready') throw new Error('Studio server could not start');
        async function checkPortal(step) {
            const test = fork(path.join(portal, 'node_modules/vitest/vitest.mjs'),
                ['run', 'src/test/studio-loopback.test.js', '--maxWorkers=1'], {
                    cwd: portal, windowsHide: true,
                    env: { ...process.env, STUDIO_STEP: step, VITE_API_URL: 'http://127.0.0.1:53124', PUBLISHING_LAB: '1' },
                });
            const [code] = await once(test, 'exit');
            if (code !== 0) throw new Error('Studio client test failed');
        }
        await checkPortal('publish');
        if (process.argv[3]) {
            const args = ['test', '--no-pub', '--dart-define=PUBLISHING_LAB=true', 'test/storefront/studio_loopback_test.dart'];
            const windows = process.platform === 'win32';
            const phone = spawn(windows ? 'powershell.exe' : 'flutter',
                windows ? ['-NoProfile', '-Command', 'flutter ' + args.join(' ') + '; exit $LASTEXITCODE'] : args,
                { cwd: path.resolve(process.argv[3]), stdio: 'inherit', windowsHide: true });
            const [code] = await once(phone, 'exit');
            if (code !== 0) throw new Error('Mobile Studio test failed');
            await checkPortal('after-phone');
        }
    } finally {
        if (lab.connected) lab.disconnect();
        await closed;
    }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
