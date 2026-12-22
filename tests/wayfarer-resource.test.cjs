'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const collector = require('../src/telemetry/resource-worker.cjs');

test('unconfigured DSH collector never discovers sibling checkouts', async () => {
  collector.__test.setPaths({ stateRoot: '', dshTelemetry: '' });
  assert.equal(collector.__test.dshTelemetryPath(), null);
  await collector.collectDsh();
});
test('DSH collector reads only its explicitly selected state directory', () => {
  const root = path.join(os.tmpdir(), 'wayfarer-resource-fixture');
  collector.__test.setPaths({ stateRoot: root, dshTelemetry: '' });
  assert.equal(collector.__test.dshTelemetryPath(), path.join(root, 'dsh-worker', 'dsh_telemetry.jsonl'));
});
