// Every scheduled job must call a method that exists.
//
// The hourly `cfo` job called `cfoWorker.runCfoCycle()`, a method CfoWorker
// never had, so it failed every hour and the hot-wallet and expense alerts
// never ran. This guard reads src/workers/index.js, maps each
// `const x = new X(...)` back to the class it requires, and checks every
// `register(..., () => x.method())` against that class's prototype.
'use strict';

const fs = require('fs');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'src', 'workers', 'index.js');
const src = fs.readFileSync(INDEX, 'utf8');

const classPaths = new Map(); // ClassName -> require path
for (const m of src.matchAll(/const\s+(\w+)\s*=\s*require\('([^']+)'\);/g)) classPaths.set(m[1], m[2]);
const instanceClass = new Map(); // instance var -> ClassName
for (const m of src.matchAll(/const\s+(\w+)\s*=\s*new\s+(\w+)\(/g)) instanceClass.set(m[1], m[2]);

const calls = [];
for (const m of src.matchAll(/register\('([^']+)',[^\n]*?\(\)\s*=>\s*(\w+)\.(\w+)\(/g)) {
  const [, job, instance, method] = m;
  if (instanceClass.has(instance)) calls.push({ job, instance, cls: instanceClass.get(instance), method });
}

describe('scheduled job handlers', () => {
  test('the guard finds the class-based jobs it is meant to check', () => {
    expect(calls.length).toBeGreaterThanOrEqual(10);
    expect(calls.map((c) => c.job)).toContain('cfo');
  });

  test.each(calls.map((c) => [c.job, c]))('job "%s" calls a method its worker class defines', (_job, c) => {
    const rel = classPaths.get(c.cls);
    expect(rel).toBeTruthy();
    const Cls = require(path.resolve(path.dirname(INDEX), rel));
    expect(typeof Cls.prototype[c.method]).toBe('function');
  });
});
