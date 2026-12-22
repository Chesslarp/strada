'use strict';
// Repeat visits skip the download, and the itch.io copy may join online races.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { GAME } = require('./helpers.cjs');
const { startHost } = require('../Server.cjs');

async function host(origin = '') {
  const h = startHost({ html: path.join(GAME, 'Play.html'), storage: ':memory:', databaseUrl: '', port: 0, host: '127.0.0.1', origin, log: () => {} });
  await new Promise((r) => h.server.once('listening', r));
  return { h, port: h.server.address().port };
}
const get = (port, url, headers = {}) => new Promise((done, fail) => {
  http.get({ port, host: '127.0.0.1', path: url, headers }, (r) => {
    let bytes = 0;
    r.on('data', (d) => (bytes += d.length)).on('end', () => done({ status: r.statusCode, headers: r.headers, bytes }));
  }).on('error', fail);
});
const upgrade = (port, origin) => new Promise((done, fail) => {
  const q = http.request({ port, host: '127.0.0.1', path: '/race', headers: { Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
  q.on('upgrade', (r, s) => { s.destroy(); done(101); }).on('response', (r) => { r.resume(); done(r.statusCode); }).on('error', fail).end();
});

test('a repeat visit is answered with 304 and no download', async () => {
  const { h, port } = await host();
  try {
    for (const url of ['/', '/src/physics.js']) {
      const first = await get(port, url);
      assert.equal(first.status, 200);
      assert.ok(first.bytes > 1000);
      assert.equal(first.headers['cache-control'], 'no-cache');
      const again = await get(port, url, { 'If-None-Match': first.headers.etag });
      assert.deepEqual([again.status, again.bytes], [304, 0]);
      assert.equal((await get(port, url, { 'If-None-Match': 'W/"old"' })).status, 200);
    }
    assert.equal((await get(port, '/health')).headers['cache-control'], 'no-store');
  } finally { await h.stop(); }
});

test('online races accept the itch.io copy and still refuse other sites', async () => {
  const { h, port } = await host('https://strada.example');
  try {
    assert.equal(await upgrade(port, 'https://strada.example'), 101);
    assert.equal(await upgrade(port, 'https://html-classic.itch.zone'), 101);
    for (const bad of ['https://evil.example', 'https://itch.zone.evil.example', 'http://html.itch.zone', 'https://evil.example/.itch.zone']) assert.equal(await upgrade(port, bad), 403, bad);
  } finally { await h.stop(); }
});
