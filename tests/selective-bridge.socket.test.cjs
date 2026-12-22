'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const net = require('node:net');
const { createBridge } = require('../src/bridge/selective-bridge.js');

test('tracked socket errors remain handled outside an HTTP transaction', () => {
  const bridge = createBridge({ adminToken: 'socket-test-token', log() {} });
  const server = new EventEmitter();
  bridge.dashboard.attach(server);
  const socket = new EventEmitter();
  server.emit('connection', socket);
  try {
    for (const code of ['ECONNRESET', 'EPIPE']) {
      assert.doesNotThrow(() => socket.emit('error', Object.assign(new Error(code), { code })));
    }
    socket.emit('close');
    // A late error must also not terminate the whole bridge.
    assert.doesNotThrow(() => socket.emit('error', new Error('late socket error')));
  } finally { server.emit('close'); }
});

test('abrupt TCP resets before and during HTTP do not prevent subsequent requests', async t => {
  const bridge = createBridge({ adminToken: 'socket-test-token', log() {} });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(() => { bridge.stop(); bridge.server.closeAllConnections(); });
  const port = bridge.server.address().port;
  for (let batch = 0; batch < 3; batch++) {
    await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise(resolve => {
      const client = net.connect(port, '127.0.0.1');
      client.on('error', () => {});
      client.on('close', resolve);
      client.on('connect', () => {
        if (i % 2) client.write('GET /health HTTP/1.1\r\nHost: localhost\r\n');
        setImmediate(() => client.resetAndDestroy());
      });
    })));
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ready, true);
  }
});
