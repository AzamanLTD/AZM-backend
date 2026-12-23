'use strict';

// Run with a local receiver, prometheus and alertmanager in PATH. No database,
// external webhooks, app server, admin session or production configuration.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const assert = require('node:assert/strict');
const express = require('express');
const { createOperations } = require('../../src/observability/operations');
const host = '127.0.0.1';
const children = [];
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'azm-ops-'));
const ops = createOperations();
let failure;
let api;

function launch(program, args) {
    const child = spawn(program, args, { cwd: folder, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    children.push(child);
    child.on('error', e => { failure = e; });
    child.on('exit', code => { failure = new Error(program + ' exited ' + code); });
}

async function until(check, message) {
    for (let n = 0; n < 60; n++) {
        if (failure) throw failure;
        try {
            if (await check()) return;
        } catch (e) {
            if (e.cause?.code !== 'ECONNREFUSED') throw e;
        }
        await sleep(500);
    }
    throw new Error(message);
}

async function main() {
    for (const port of [53122, 53125, 53130, 53131]) {
        const probe = require('node:net').createServer().listen(port, host);
        await once(probe, 'listening');
        probe.close();
    }
    // Only timing changes in the disposable copies. Test the original rules
    // separately with promtool to exercise the real alert windows.
    for (const name of ['prometheus/prometheus.yml', 'prometheus/rules/azaman.rules.yml', 'alertmanager/alertmanager.yml']) {
        const target = path.join(folder, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const config = fs.readFileSync(path.join(__dirname, name), 'utf8')
            .replaceAll('interval: 15s', 'interval: 1s').replace('timeout: 5s', 'timeout: 900ms')
            .replace('group_wait: 10s', 'group_wait: 1s').replace('group_interval: 1m', 'group_interval: 1s');
        fs.writeFileSync(target, config);
    }
    await once(ops.start(), 'listening');
    const app = express();
    app.use(ops.observe);
    let code = 503;
    app.get('/api/dine-in/test', (req, res) => res.status(code).end());
    api = app.listen(0, host);
    await once(api, 'listening');
    launch('receiver', []);
    launch('alertmanager', ['--config.file=alertmanager/alertmanager.yml', '--web.listen-address=127.0.0.1:53131',
        '--cluster.listen-address=', '--log.level=warn']);
    launch('prometheus', ['--config.file=prometheus/prometheus.yml', '--web.listen-address=127.0.0.1:53130',
        '--log.level=warn']);
    const query = async expr => (await (await fetch('http://127.0.0.1:53130/api/v1/query?query=' +
        encodeURIComponent(expr))).json()).data.result;
    const active = async () => (await (await fetch('http://127.0.0.1:53125/summary')).json()).active;
    await until(async () => (await query('up{job="azaman-api"}'))[0]?.value[1] === '1', 'scrape failed');
    assert.equal((await query('azm_client_events_total')).length, 6);
    const send = async n => {
        for (let i = 0; i < n; i++) {
            const response = await fetch('http://127.0.0.1:' + api.address().port + '/api/dine-in/test');
            assert.equal(response.status, code);
        }
    };
    await send(25);
    await until(async () => (await active()).includes('AzamanHighErrorRate/eat'), 'missing alert');
    assert.deepEqual(ops.snapshot().alerts, [{ area: 'eat', reason: 'errors' }]);
    code = 204;
    await send(600);
    await until(async () => (await active()).length === 0, 'missing resolution');
    assert.deepEqual(ops.snapshot().alerts, []);
    console.log('PASS: 25 failed requests fired an alert and 600 successes cleared it.');
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
    api?.close();
    ops.stop();
    await Promise.all(children.map(child => new Promise(resolve => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('close', resolve);
        child.kill();
    })));
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});
