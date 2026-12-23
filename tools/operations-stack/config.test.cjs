// Static checks only: no process is started and no network request is made.
// Run from the backend root: node --test tools/operations-stack/config.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const load = (file) => yaml.load(read(file));
const prometheus = load('prometheus/prometheus.yml');
const rules = load('prometheus/rules/azaman.rules.yml').groups.flatMap((group) => group.rules);
const ruleTests = load('prometheus/tests/azaman.rules.test.yml');
const alertmanager = load('alertmanager/alertmanager.yml');
const dashboard = JSON.parse(read('grafana/dashboards/azaman-operations.json'));
const alerts = Object.fromEntries(rules.filter((rule) => rule.alert).map((rule) => [rule.alert, rule]));

const SERIES = [
    'azm_client_events_total',
    'azm_http_requests_total',
    'azm_http_request_duration_seconds_bucket',
    'azm_http_request_duration_seconds_sum',
    'azm_http_request_duration_seconds_count',
    'azm_process_resident_memory_bytes',
    'azm_process_heap_used_bytes',
    'azm_process_cpu_percent',
    'azm_event_loop_p95_seconds',
    'azm_process_uptime_seconds',
];

test('every configured address is the expected loopback port', () => {
    assert.equal(prometheus.scrape_configs.length, 1);
    const [scrape] = prometheus.scrape_configs;
    assert.deepEqual(scrape.static_configs, [{ targets: ['127.0.0.1:53122'] }]);
    assert.equal(scrape.metrics_path, '/metrics');
    assert.deepEqual(prometheus.alerting.alertmanagers[0].static_configs, [{ targets: ['127.0.0.1:53131'] }]);
    assert.equal(prometheus.remote_write, undefined);
    assert.equal(load('grafana/provisioning/datasources/prometheus.yml').datasources[0].url, 'http://127.0.0.1:53130');
    const ini = read('grafana/grafana.ini');
    assert.match(ini, /^http_addr = 127\.0\.0\.1$/m);
    assert.match(ini, /^http_port = 53132$/m);
    assert.doesNotMatch(ini, /^\s*admin_password/m);
});

test('alerts have one local receiver', () => {
    assert.deepEqual(alertmanager.receivers.map((receiver) => Object.keys(receiver)), [['name', 'webhook_configs']]);
    const [receiver] = alertmanager.receivers;
    assert.equal(alertmanager.route.receiver, receiver.name);
    assert.equal(alertmanager.route.routes, undefined);
    assert.equal(receiver.webhook_configs.length, 1);
    assert.equal(receiver.webhook_configs[0].url, 'http://127.0.0.1:53125/alerts');
    assert.equal(receiver.webhook_configs[0].send_resolved, true);
});

test('scrape filters keep the agreed series and labels only', () => {
    const [names, labels] = prometheus.scrape_configs[0].metric_relabel_configs;
    const full = (regex) => new RegExp(`^(?:${regex})$`);
    assert.equal(names.action, 'keep');
    assert.equal(labels.action, 'labelkeep');
    for (const series of SERIES) assert.match(series, full(names.regex));
    for (const series of ['azm_user_total', 'process_cpu_seconds_total']) assert.doesNotMatch(series, full(names.regex));
    for (const label of ['__name__', 'job', 'instance', 'area', 'status_class', 'le', 'event']) assert.match(label, full(labels.regex));
    for (const label of ['user_id', 'path', 'phone', 'business_id']) assert.doesNotMatch(label, full(labels.regex));
});

test('alert thresholds match the agreed policy', () => {
    assert.deepEqual(Object.keys(alerts), ['AzamanApiDown', 'AzamanHighErrorRate', 'AzamanHighLatency']);
    const minimum = 'and on (area) azm:http_requests:increase5m >= 20';
    assert.equal(alerts.AzamanHighErrorRate.expr, `azm:http_5xx:ratio5m >= 0.05 ${minimum}`);
    assert.equal(alerts.AzamanHighLatency.expr, `azm:http_request_duration_seconds:p95_5m >= 1 ${minimum}`);
    assert.equal(alerts.AzamanApiDown.expr, 'up{job="azaman-api"} == 0');
    assert.equal(alerts.AzamanApiDown.for, '1m');
    const ranges = rules.flatMap((rule) => [...rule.expr.matchAll(/\[(\w+)\]/g)].map((match) => match[1]));
    assert.deepEqual([...new Set(ranges)], ['5m']);
});

test('every alert has a firing and a quiet rule test with matching labels', () => {
    for (const [name, rule] of Object.entries(alerts)) {
        const cases = ruleTests.tests.flatMap((item) => item.alert_rule_test).filter((item) => item.alertname === name);
        assert.ok(cases.some((item) => item.exp_alerts.length === 0), `${name} has no quiet case`);
        const firing = cases.flatMap((item) => item.exp_alerts);
        assert.ok(firing.length, `${name} has no firing case`);
        for (const alert of firing) {
            for (const [key, value] of Object.entries(rule.labels)) assert.equal(alert.exp_labels[key], value);
            assert.deepEqual(Object.keys(alert.exp_annotations).sort(), Object.keys(rule.annotations).sort());
        }
    }
});

test('the dashboard reads only known series and has an empty state for every panel', () => {
    const known = new Set([...SERIES, ...rules.filter((rule) => rule.record).map((rule) => rule.record)]);
    assert.equal(new Set(dashboard.panels.map((panel) => panel.id)).size, dashboard.panels.length);
    for (const panel of dashboard.panels) {
        assert.equal(panel.datasource.uid, 'azaman-prometheus');
        const empty = panel.type === 'state-timeline' ? 'No alerts in this period' : '—';
        assert.equal(panel.fieldConfig.defaults.noValue, empty, panel.title);
        for (const { expr } of panel.targets) {
            for (const name of expr.match(/\bazm[_:][\w:]+/g) || []) assert.ok(known.has(name), `Unknown series ${name}`);
        }
    }
});
