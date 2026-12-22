// Reconnect policy and session recovery tests.
// Run with: node --test tests/reconnect.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { startTestServer, TestClient, sleep } = require('./helpers.cjs');
const Telemetry = require(path.join(__dirname, '..', 'src', 'telemetry.js'));

const GAME_DIR = path.join(__dirname, '..');

// Pull the bundled online client out of Play.html so tests exercise the real
// reconnect methods with fake timers and a fake WebSocket.
function readOnlineClassSource() {
  const html = fs.readFileSync(path.join(GAME_DIR, 'Play.html'), 'utf8');
  const startMarker = '/* MC online client:start */';
  const endMarker = '/* MC online client:end */';
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'online client markers exist in Play.html');
  const source = html.slice(start + startMarker.length, end).trim();
  assert.ok(source.startsWith('Ge=class{') && source.endsWith('}'), 'online client class is bounded by its markers');
  return source;
}

const onlineClassSource = readOnlineClassSource();

function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();

  function setTimeoutFake(fn, ms) {
    const id = nextId++;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), every: 0 });
    return id;
  }
  function setIntervalFake(fn, ms) {
    const id = nextId++;
    const every = Math.max(1, Number(ms) || 1);
    timers.set(id, { fn, at: now + every, every });
    return id;
  }
  function clearFake(id) {
    timers.delete(id);
  }
  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let bestId = null;
      let best = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!best || timer.at < best.at || (timer.at === best.at && id < bestId))) {
          best = timer;
          bestId = id;
        }
      }
      if (!best) break;
      now = best.at;
      if (best.every) best.at += best.every;
      else timers.delete(bestId);
      best.fn();
    }
    now = target;
  }
  return {
    setTimeout: setTimeoutFake,
    clearTimeout: clearFake,
    setInterval: setIntervalFake,
    clearInterval: clearFake,
    advance,
    pending() {
      return Array.from(timers.values()).map((timer) => ({ ...timer }));
    },
  };
}

function createHarness() {
  const clock = createClock();
  const sockets = [];
  const storage = new Map();
  const elements = {
    driverName: { value: 'Ada' },
    serverURL: { value: 'http://127.0.0.1:8787' },
  };

  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      sockets.push(this);
    }
    send(data) {
      if (this.readyState !== 1) throw new Error('send on a socket that is not open');
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.closed++;
      if (this.readyState === 0 || this.readyState === 1) this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    }
    message(msg) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) });
    }
    serverClose(code) {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code });
    }
  }

  const windowListeners = new Map();
  const windowStub = {
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(listener);
    },
  };
  const context = {
    console,
    URL,
    location: { protocol: 'http:', origin: 'http://game.test' },
    siteUrl: () => 'http://game.test',
    document: { activeElement: null },
    window: windowStub,
    WebSocket: FakeSocket,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Ah: 'http://127.0.0.1:8787',
    Ch: (value) => {
      const url = new URL(value.includes('://') ? value : 'http://' + value);
      if (url.username || url.password || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
        throw new Error('Invalid address');
      }
      return url.origin.replace(/^http/, 'ws') + '/race';
    },
    F2: (id) => elements[id] || null,
    m2: (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{1,13}$/.test(value),
    V: (value, lo, hi) => Math.min(hi, Math.max(lo, value)),
    V5: () => false,
    jn: (key) => (storage.has(key) ? storage.get(key) : null),
    Kn: (key, value) => storage.set(key, String(value)),
    $n: 8,
    MCNetcode: {
      InputJournal: class {
        reset() {}
        push() {}
        pending() {
          return [];
        }
        ack() {}
        markSent() {}
      },
      RemoteInterpolator: class {
        clear() {}
        snapshot() {
          return {};
        }
        addRow() {}
        sampleAtTime() {
          return null;
        }
      },
      PacketTracker: class {
        reset() {}
        resetLoss() {}
        snapshot() {
          return {};
        }
        notePing() {}
        notePong() {}
        onSequence() {}
      },
      PredictionTracker: class {
        reset() {}
        snapshot() {
          return {};
        }
        record() {}
        compare() {
          return { found: false };
        }
        rebase() {}
        noteReconcile() {}
      },
    },
  };

  const Ge = vm.runInContext('(function(){var Ge;' + onlineClassSource + ';return Ge;})()', vm.createContext(context));
  const createOnline = () => {
    const profile = {
      username: 'Ada',
      car: 0,
      colors: ['#ffffff'],
      finish: [0],
      wheels: [0],
      settings: { assist: 0, driftStyle: 0 },
      custom: { track: 0, reverse: false },
      persist() {},
    };
    const app = {
      view: 'multi',
      loading: false,
      race: null,
      dialog: null,
      p: profile,
      recordTrack: 0,
      notes: [],
      cancel() {},
      clearRace() {},
      render() {},
      persist() {},
      note(message) {
        this.notes.push(message);
      },
      show(view) {
        this.view = view;
      },
    };
    return { app, online: new Ge(app) };
  };
  const connectAndWelcome = () => {
    const { app, online } = createOnline();
    online.connect();
    const ws = sockets[sockets.length - 1];
    assert.ok(ws, 'connect opens a socket');
    ws.open();
    assert.ok(ws.sent.some((m) => m.t === 'login'), 'login is sent on open');
    ws.message({ t: 'welcome', id: 17, token: 'a'.repeat(64), now: 1000 });
    assert.equal(online.state, 'connected');
    return { app, online, ws };
  };
  const emitWindow = (type) => {
    for (const listener of windowListeners.get(type) || []) listener({ type });
  };
  return { clock, sockets, createOnline, connectAndWelcome, emitWindow };
}

test('reconnect backoff grows, stays capped and stops at the attempt budget', () => {
  const harness = createHarness();
  const { online } = harness.createOnline();
  Object.assign(online.reconnectPolicy, { baseMs: 500, maxMs: 4000, jitter: 0, maxAttempts: 5 });
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(() => online.nextReconnectDelay()), [500, 1000, 2000, 4000, 4000, null]);
  assert.equal(online.reconnectAttempts, 5);
  online.resetRetryBudget();
  assert.equal(online.reconnectAttempts, 0);
  assert.equal(online.nextReconnectDelay(), 500);
});

test('reconnect jitter stays inside its bounds', () => {
  const harness = createHarness();
  const { online } = harness.createOnline();
  Object.assign(online.reconnectPolicy, { baseMs: 1000, maxMs: 1000, jitter: 0.25, maxAttempts: 5, random: () => 0 });
  assert.equal(online.nextReconnectDelay(), 750);
  online.resetRetryBudget();
  online.reconnectPolicy.random = () => 1;
  assert.equal(online.nextReconnectDelay(), 1250);
});

test('only transient close codes and the stale-tab login message retry', () => {
  const harness = createHarness();
  const { online } = harness.createOnline();
  for (const code of [1000, 1001, 1005, 1006, 1011, 1012, 1013, 1014]) {
    assert.equal(online.isRetryableCloseCode(code), true, 'retry ' + code);
  }
  for (const code of [1002, 1003, 1007, 1008, 1009, 1010]) {
    assert.equal(online.isRetryableCloseCode(code), false, 'stop ' + code);
  }
  assert.equal(online.isRetryableLoginError('Your driver is already connected in another tab.'), true);
  assert.equal(online.isRetryableLoginError('This name is in use. Choose a different driver name.'), false);
  assert.equal(online.isRetryableLoginError('Update the game and server to the same release.'), false);
  assert.equal(online.isRetryableLoginError(null), false);
});

test('automatic reconnect retries the stale-tab login error and restores the queue', () => {
  const harness = createHarness();
  const { online, ws } = harness.connectAndWelcome();
  Object.assign(online.reconnectPolicy, { baseMs: 600, maxMs: 4800, jitter: 0, maxAttempts: 4 });
  online.room = { state: 'lobby', track: 3, reverse: true, drivers: [] };

  ws.serverClose(1006);
  harness.clock.advance(600);
  assert.equal(harness.sockets.length, 2, 'first retry opens a socket');
  const stale = harness.sockets[1];
  stale.open();
  stale.message({ t: 'error', message: 'Your driver is already connected in another tab.' });

  assert.equal(online.state, 'reconnecting');
  assert.equal(online.reconnectAttempts, 2);
  assert.equal(online.reconnectDelay, 1200);
  assert.equal(stale.closed, 1, 'the stale attempt socket is closed');
  assert.equal(online.pendingRequeue.track, 3, 'queued track stays pending');
  assert.match(online.status, /Waiting for the old connection to close\. Retrying/);

  harness.clock.advance(1200);
  assert.equal(harness.sockets.length, 3, 'second retry opens a socket');
  const next = harness.sockets[2];
  next.open();
  next.message({ t: 'welcome', id: 17, token: 'b'.repeat(64), now: 2000 });

  assert.equal(online.state, 'connected');
  assert.equal(online.reconnects, 1);
  assert.equal(online.reconnectAttempts, 0);
  assert.equal(online.pendingRequeue, null);
  const queued = next.sent.find((m) => m.t === 'queue');
  assert.ok(queued, 'the queued track is sent again after welcome');
  assert.equal(queued.track, 3);
  assert.equal(queued.reverse, true);
});

test('the browser online event retries immediately and beforeunload cancels retries', () => {
  const harness = createHarness();
  const { online, ws } = harness.connectAndWelcome();
  Object.assign(online.reconnectPolicy, { baseMs: 60000, maxMs: 60000, jitter: 0, maxAttempts: 3 });
  online.room = { state: 'lobby', track: 4, reverse: false, drivers: [] };

  ws.serverClose(1006);
  assert.equal(online.state, 'reconnecting');
  assert.ok(online.retryTimer != null, 'a long retry timer is pending');

  harness.emitWindow('online');
  assert.equal(harness.sockets.length, 2, 'the online event starts the retry now');
  assert.equal(online.state, 'connecting');
  assert.equal(online.retryTimer, null);
  assert.equal(online.reconnectAttempts, 0);
  assert.equal(online.pendingRequeue.track, 4, 'queued track is kept for the retry');

  harness.sockets[1].serverClose(1006);
  assert.equal(online.state, 'reconnecting');
  harness.emitWindow('beforeunload');
  assert.equal(online.autoRetry, false);
  assert.equal(online.reconnecting, false);
  assert.equal(online.pendingRequeue, null);
  assert.equal(online.retryTimer, null);
  assert.equal(online.reconnectAttempts, 0);

  harness.clock.advance(120000);
  assert.equal(harness.sockets.length, 2, 'no retry opens after beforeunload');
});

test('retry budget exhaustion stops automatic reconnect and clears queued state', () => {
  const harness = createHarness();
  const { app, online, ws } = harness.connectAndWelcome();
  Object.assign(online.reconnectPolicy, { baseMs: 1000, maxMs: 2000, jitter: 0, maxAttempts: 3 });
  online.room = { state: 'lobby', track: 2, reverse: true, drivers: [] };

  ws.serverClose(1006);
  assert.equal(online.state, 'reconnecting');
  assert.ok(online.pendingRequeue, 'queued track is remembered for the retry');
  assert.equal(online.pendingRequeue.track, 2);
  assert.equal(online.pendingRequeue.reverse, true);
  assert.equal(online.reconnectAttempts, 1);
  assert.equal(online.reconnectDelay, 1000);

  harness.clock.advance(1000);
  assert.equal(harness.sockets.length, 2, 'first retry opens a socket');
  harness.sockets[1].serverClose(1006);
  assert.equal(online.reconnectAttempts, 2);
  assert.equal(online.reconnectDelay, 2000);

  harness.clock.advance(2000);
  assert.equal(harness.sockets.length, 3, 'second retry opens a socket');
  harness.sockets[2].serverClose(1006);
  assert.equal(online.reconnectAttempts, 3);
  assert.equal(online.reconnectDelay, 2000);

  harness.clock.advance(2000);
  assert.equal(harness.sockets.length, 4, 'third retry opens a socket');
  harness.sockets[3].serverClose(1006);

  assert.equal(online.state, 'offline');
  assert.equal(online.reconnecting, false);
  assert.equal(online.reconnectAttempts, 3);
  assert.equal(online.reconnectDelay, 0);
  assert.equal(online.retryTimer, null);
  assert.equal(online.pendingRequeue, null);
  assert.equal(online.ws, null);
  assert.equal(online.autoRetry, false);
  assert.match(online.status, /Lost the race server\. Reconnect to try again\./);
  assert.equal(app.view, 'multi');
  assert.deepEqual(harness.clock.pending(), [], 'no timer remains after the budget is exhausted');

  harness.clock.advance(20000);
  assert.equal(harness.sockets.length, 4, 'no further sockets open after exhaustion');
});

test('non-retryable close during a live race returns to the lobby and stops', () => {
  const harness = createHarness();
  const { app, online, ws } = harness.connectAndWelcome();
  app.view = 'drive';
  app.race = { online: true };
  Object.assign(online.reconnectPolicy, { baseMs: 100, maxMs: 200, jitter: 0, maxAttempts: 3 });

  ws.serverClose(1008);

  assert.equal(app.view, 'multi', 'the race returns to the lobby');
  assert.equal(online.loading, false);
  assert.equal(online.state, 'offline');
  assert.equal(online.autoRetry, false);
  assert.equal(online.retryTimer, null);
  assert.equal(online.reconnectAttempts, 0);
  assert.match(online.status, /Lost the race server\. Reconnect to try again\./);
  assert.deepEqual(harness.clock.pending(), [], 'no timer remains after the race close');
  harness.clock.advance(10000);
  assert.equal(harness.sockets.length, 1, 'no retry socket opens after the race close');
});

test('non-retryable close during an automatic retry attempt stops without another try', () => {
  const harness = createHarness();
  const { online, ws } = harness.connectAndWelcome();
  Object.assign(online.reconnectPolicy, { baseMs: 300, maxMs: 300, jitter: 0, maxAttempts: 3 });

  ws.serverClose(1006);
  harness.clock.advance(300);
  assert.equal(harness.sockets.length, 2, 'retry attempt opened a socket');
  harness.sockets[1].serverClose(1008);

  assert.equal(online.state, 'offline');
  assert.equal(online.reconnecting, false);
  assert.equal(online.autoRetry, false);
  assert.equal(online.retryTimer, null);
  assert.deepEqual(harness.clock.pending(), [], 'no timer remains after the retry close');
  assert.match(online.status, /Server unavailable/);
  harness.clock.advance(10000);
  assert.equal(harness.sockets.length, 2, 'no further retry socket opens');
});

test('non-retryable close codes stop automatic reconnect without scheduling a retry', () => {
  for (const code of [1002, 1003, 1007, 1008, 1009, 1010]) {
    const harness = createHarness();
    const { online, ws } = harness.connectAndWelcome();
    Object.assign(online.reconnectPolicy, { baseMs: 100, maxMs: 200, jitter: 0, maxAttempts: 3 });
    online.room = { state: 'lobby', track: 1, reverse: false, drivers: [] };

    ws.serverClose(code);

    assert.equal(online.state, 'offline', 'state for close code ' + code);
    assert.equal(online.reconnecting, false, 'reconnecting flag for close code ' + code);
    assert.equal(online.autoRetry, false, 'auto retry flag for close code ' + code);
    assert.equal(online.reconnectAttempts, 0, 'attempt count for close code ' + code);
    assert.equal(online.reconnectDelay, 0, 'delay for close code ' + code);
    assert.equal(online.retryTimer, null, 'timer for close code ' + code);
    assert.equal(online.pendingRequeue, null, 'pending queue for close code ' + code);
    assert.match(online.status, /Reconnect to try again/, 'status for close code ' + code);
    assert.deepEqual(harness.clock.pending(), [], 'no timer remains for close code ' + code);

    const socketCount = harness.sockets.length;
    harness.clock.advance(10000);
    assert.equal(harness.sockets.length, socketCount, 'no retry socket opens for close code ' + code);
  }
});

async function queueAndLoad(a, b) {
  a.queue(0, false);
  b.queue(0, false);
  const [pa, pb] = await Promise.all([
    a.waitFor((m) => m.t === 'prepare', 'prepare A'),
    b.waitFor((m) => m.t === 'prepare', 'prepare B'),
  ]);
  assert.equal(pa.state, 'loading');
  assert.equal(pb.state, 'loading');
  a.loaded();
  b.loaded();
  const [la, lb] = await Promise.all([
    a.waitFor((m) => m.t === 'lights', 'lights A'),
    b.waitFor((m) => m.t === 'lights', 'lights B'),
  ]);
  return { la, lb };
}

test('a driver can reconnect with the saved token after a loading drop and re-queue', async () => {
  const srv = await startTestServer();
  let a, b, a2;
  try {
    a = await new TestClient(srv.url).connect();
    b = await new TestClient(srv.url).connect();
    const wa = await a.login('Ada');
    await b.login('Bo');
    assert.ok(wa.token && /^[0-9a-f]{64}$/.test(wa.token));

    a.queue(0, false);
    b.queue(0, false);
    await a.waitFor((m) => m.t === 'prepare', 'prepare A');
    await b.waitFor((m) => m.t === 'prepare', 'prepare B');

    // Drop during loading. The remaining driver must get the grid reset.
    a.close();
    const cancel = await b.waitFor((m) => m.t === 'cancel', 'cancel for remaining driver');
    assert.match(cancel.message, /left during loading/i);
    b.cancelled = null; // the client has acknowledged the reset notice
    await sleep(40);

    // Reconnect with the same identity and queue again.
    a2 = await new TestClient(srv.url).connect();
    const relogin = await a2.login('Ada', { token: wa.token });
    assert.equal(relogin.id, wa.id, 'same driver id after reconnect');
    assert.equal(relogin.token, wa.token, 'token is retained');
    a2.queue(0, false);
    await b.waitFor((m) => m.t === 'prepare' && m.drivers.length === 2, 'second prepare B');
    await a2.waitFor((m) => m.t === 'prepare' && m.drivers.length === 2, 'second prepare A');
    a2.loaded();
    b.loaded();
    const [la, lb] = await Promise.all([
      a2.waitFor((m) => m.t === 'lights', 'lights A'),
      b.waitFor((m) => m.t === 'lights', 'lights B'),
    ]);
    assert.equal(la.go, lb.go);
    assert.equal(a2.cancelled, null);
    assert.equal(b.cancelled, null);
  } finally {
    if (a) a.close();
    if (a2) a2.close();
    if (b) b.close();
    await srv.stop();
  }
});

test('a late driver gets a fresh public queue and does not disturb a live race', async () => {
  const srv = await startTestServer();
  let a, b, c;
  try {
    a = await new TestClient(srv.url).connect();
    b = await new TestClient(srv.url).connect();
    await a.login('Ada');
    await b.login('Bo');
    const { la } = await queueAndLoad(a, b);
    srv.set(la.go);

    // Let the race run for a few ticks before the third driver joins.
    const idle = Array(20).fill(1023);
    a.send({ t: 'inputs', start: 0, values: idle });
    b.send({ t: 'inputs', start: 0, values: idle });
    srv.advance(200);
    srv.host.pump();
    await sleep(30);
    assert.equal(a.cancelled, null);
    assert.equal(b.cancelled, null);

    c = await new TestClient(srv.url).connect();
    await c.login('Cy');
    c.queue(0, false);
    const room = await c.waitFor((m) => m.t === 'room', 'late driver room');
    assert.equal(room.state, 'lobby', 'late driver waits in a new lobby');
    assert.equal(room.drivers.length, 1);
    assert.notEqual(room.code, a.room.code, 'does not join the race in progress');
    assert.equal(a.cancelled, null, 'race driver A is not disturbed');
    assert.equal(b.cancelled, null, 'race driver B is not disturbed');

    // The new lobby still starts a normal two-driver race.
    const d = await new TestClient(srv.url).connect();
    try {
      await d.login('Di');
      d.queue(0, false);
      await c.waitFor((m) => m.t === 'prepare' && m.drivers.length === 2, 'late lobby prepare C');
      await d.waitFor((m) => m.t === 'prepare' && m.drivers.length === 2, 'late lobby prepare D');
      c.loaded();
      d.loaded();
      const lights = await c.waitFor((m) => m.t === 'lights', 'late lobby lights');
      assert.ok(lights.go > la.go, 'late lobby starts after the original race');
    } finally {
      d.close();
    }
  } finally {
    if (a) a.close();
    if (b) b.close();
    if (c) c.close();
    await srv.stop();
  }
});

test('telemetry snapshot exposes the reconnect count', () => {
  const reconnected = Telemetry.create({ view: 'multi', online: { reconnects: 3 } }).snapshot();
  assert.equal(reconnected.reconnects, 3);
  const fresh = Telemetry.create({ view: 'home', online: {} }).snapshot();
  assert.equal(fresh.reconnects, 0);
});

test('server serves telemetry without the reconnect side-load and blocks reconnect.js', async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(srv.http + '/src/telemetry.js');
    assert.equal(res.status, 200, 'telemetry.js status');
    assert.match(res.headers.get('content-type') || '', /javascript/, 'telemetry.js content type');
    const telemetry = await res.text();
    assert.ok(!/src\/reconnect\.js|MCReconnect|__mcReconnect/.test(telemetry), 'telemetry no longer loads reconnect.js');

    const removed = await fetch(srv.http + '/src/reconnect.js');
    assert.equal(removed.status, 404, 'src/reconnect.js is no longer served');

    const html = await (await fetch(srv.http + '/')).text();
    assert.ok(!html.includes('src/reconnect.js'), 'Play.html has no reconnect side-load');
    assert.match(html, /bindReconnectEvents\(\)/, 'Play.html contains the inline reconnect setup');
    assert.match(html, /retryNow\(\)/, 'Play.html contains the inline retry trigger');

    const blocked = await fetch(srv.http + '/src/not-allowed.js');
    assert.equal(blocked.status, 404);
  } finally {
    await srv.stop();
  }
});


// MC mid-race reconnect grace tests
const { Net: GraceNet, Physics: GracePhysics, makeDriverAI: graceDriverAI } = require('./helpers.cjs');

function gracePose(client) {
  const row = client.latest.get(client.id);
  return row ? GraceNet.decodePoseRow(row) : { x: 0, yaw: 0, lat: 0, v: 0, s: 0, tick: 0, finish: 0 };
}

function graceClient(srv, name) {
  const c = new TestClient(srv.url);
  c.journal = new GraceNet.InputJournal({ maxPending: 160 });
  c.ai = graceDriverAI({ speed: 30 });
  c.nextTick = 0;
  c.ownName = name;
  return c;
}

// Queues two drivers, loads them and starts the race clock at the lights.
async function startGraceRace(srv) {
  const a = graceClient(srv, 'Ada');
  const b = graceClient(srv, 'Bo');
  await a.connect();
  await b.connect();
  const wa = await a.login('Ada');
  const wb = await b.login('Bo');
  a.queue(0, false);
  b.queue(0, false);
  const [pa, pb] = await Promise.all([
    a.waitFor((m) => m.t === 'prepare', 'prepare A'),
    b.waitFor((m) => m.t === 'prepare', 'prepare B'),
  ]);
  assert.equal(pa.code, pb.code, 'both drivers share one room');
  const lights = [a.waitFor((m) => m.t === 'lights', 'lights A'), b.waitFor((m) => m.t === 'lights', 'lights B')];
  a.loaded();
  b.loaded();
  const [la] = await Promise.all(lights);
  srv.set(la.go);
  return { a, b, wa, wb, code: pa.code, go: la.go };
}

// Advances the fake clock in 50 ms steps and sends each client five inputs per step.
async function driveGraceRace(srv, clients, steps, stop) {
  for (let n = 0; n < steps; n++) {
    if (stop && stop()) break;
    srv.advance(50);
    for (const c of clients) {
      const input = c.ai(gracePose(c), 10);
      for (let k = 0; k < 5; k++) c.journal.push(c.nextTick + k, GracePhysics.packInput(input));
      c.nextTick += 5;
      for (const chunk of c.journal.pending(40)) {
        if (c.send({ t: 'inputs', start: chunk.start, values: chunk.values })) c.journal.markSent(chunk.start, chunk.values.length);
      }
    }
    srv.host.pump();
    await sleep(3);
    for (const c of clients) {
      if (c.error || c.cancelled || c.closed) throw new Error((c.ownName || 'driver') + ' ended early: ' + (c.error || c.cancelled || 'closed'));
    }
  }
}

test('a driver who drops during a running race keeps the seat and resumes the same race', async () => {
  const srv = await startTestServer();
  let a, b, a2;
  try {
    const race = await startGraceRace(srv);
    a = race.a;
    b = race.b;
    await driveGraceRace(srv, [a, b], 30); // 1.5 s of racing
    const rowBefore = b.latest.get(a.id);
    assert.ok(rowBefore, 'B has a pose for A before the drop');
    const before = GraceNet.decodePoseRow(rowBefore);
    const dropTick = before.tick;
    assert.ok(before.s > 2, 'A moved before the drop: ' + before.s);

    a.close(); // sudden connection loss
    const away = await b.waitFor((m) => m.t === 'away' && m.id === race.wa.id, 'away notice');
    assert.equal(away.name, 'Ada');
    assert.ok(away.graceMs >= 9000 && away.graceMs <= 11000, 'grace is about 10 s: ' + away.graceMs);
    assert.ok(!b.messages.some((m) => m.t === 'left' && m.id === race.wa.id), 'A is not retired at once');
    assert.ok(!b.messages.some((m) => m.t === 'complete'), 'the race is still live');

    // B keeps racing for 3.75 s while A is away. The seat is still held.
    const bTickBefore = b.nextTick;
    await driveGraceRace(srv, [b], 75);
    assert.ok(!b.messages.some((m) => m.t === 'left' && m.id === race.wa.id), 'seat held inside the grace');
    assert.ok(!b.messages.some((m) => m.t === 'complete'), 'race not complete while the seat is held');
    assert.ok(b.nextTick === bTickBefore + 375, 'B drove through the grace');

    // A returns with the saved token inside the grace window.
    a2 = graceClient(srv, 'Ada');
    await a2.connect();
    const relogin = await a2.login('Ada', { token: race.wa.token });
    assert.equal(relogin.id, race.wa.id, 'same driver id after reconnect');
    const resume = await a2.waitFor((m) => m.t === 'resume', 'resume message');
    assert.equal(resume.code, race.code, 'same room');
    assert.equal(resume.track, 0);
    assert.equal(resume.reverse, false);
    assert.equal(resume.state, 'running');
    assert.equal(resume.drivers.length, 2, 'room snapshot lists both drivers');
    const pose = GraceNet.decodePoseRow(resume.pose);
    assert.ok(pose, 'resume carries a pose row');
    assert.equal(pose.uid, race.wa.id, 'pose belongs to the returning driver');
    assert.equal(pose.tick, resume.tick, 'pose tick matches the resume tick');
    assert.ok(resume.tick >= dropTick + 300, 'server coasted A to the race clock: ' + dropTick + ' -> ' + resume.tick);
    assert.ok(resume.tick <= b.nextTick + 5, 'resume tick follows the room clock');
    assert.ok(Number.isFinite(resume.go) && Number.isFinite(resume.now), 'resume carries the race clock anchor');
    await b.waitFor((m) => m.t === 'back' && m.id === race.wa.id, 'back notice');
    assert.ok(!b.messages.some((m) => m.t === 'left' && m.id === race.wa.id), 'A was never retired');

    // A drives again from the resume tick, together with B.
    const stoppedS = pose.s;
    a2.nextTick = resume.tick;
    a2.ai = graceDriverAI({ speed: 30 });
    await driveGraceRace(srv, [a2, b], 40); // 2 s
    assert.equal(a2.cancelled, null, 'resumed inputs are accepted');
    assert.equal(a2.error, null);
    assert.ok(a2.selfTick >= resume.tick + 150, 'server applied the resumed inputs: ' + a2.selfTick + ' vs ' + resume.tick);
    const moved = GraceNet.decodePoseRow(b.latest.get(race.wa.id));
    assert.ok(moved.s > stoppedS + 0.5, 'B sees A moving again: ' + stoppedS.toFixed(2) + ' -> ' + moved.s.toFixed(2));
  } finally {
    if (a) a.close();
    if (b) b.close();
    if (a2) a2.close();
    await srv.stop();
  }
});

test('a driver who stays away past the 10 s grace is retired', async () => {
  const srv = await startTestServer();
  let a, b, b2;
  try {
    const race = await startGraceRace(srv);
    a = race.a;
    b = race.b;
    await driveGraceRace(srv, [a, b], 20); // 1 s
    b.close();
    const away = await a.waitFor((m) => m.t === 'away' && m.id === race.wb.id, 'away notice');
    assert.ok(away.graceMs >= 9000, 'grace is about 10 s');

    // A drives on alone for 9 s: the seat is still held and B is not retired.
    await driveGraceRace(srv, [a], 180);
    assert.ok(!a.messages.some((m) => m.t === 'left' && m.id === race.wb.id), 'seat held at 9 s');

    // 1.25 s more takes the drop past the 10 s grace.
    await driveGraceRace(srv, [a], 25);
    const left = await a.waitFor((m) => m.t === 'left' && m.id === race.wb.id, 'left after grace');
    assert.equal(left.finished, false, 'away driver is retired as DNF');
    assert.equal(a.cancelled, null, 'remaining driver keeps racing');

    // A late login gets the lobby, not the retired seat.
    b2 = graceClient(srv, 'Bo');
    await b2.connect();
    const relogin = await b2.login('Bo', { token: race.wb.token });
    assert.equal(relogin.id, race.wb.id, 'identity is kept');
    await sleep(250);
    assert.ok(!b2.messages.some((m) => m.t === 'resume'), 'no resume after the grace expired');
    assert.equal(b2.error, null);
  } finally {
    if (a) a.close();
    if (b) b.close();
    if (b2) b2.close();
    await srv.stop();
  }
});

test('leaving a live race retires at once and gets no resume', async () => {
  const srv = await startTestServer();
  let a, b, b2;
  try {
    const race = await startGraceRace(srv);
    a = race.a;
    b = race.b;
    await driveGraceRace(srv, [a, b], 20);
    b.send({ t: 'leave' });
    const left = await a.waitFor((m) => m.t === 'left' && m.id === race.wb.id, 'left after leave');
    assert.equal(left.finished, false);
    await sleep(80);
    assert.ok(!a.messages.some((m) => m.t === 'away'), 'an explicit leave is not a drop');

    b.close();
    await sleep(80);
    b2 = graceClient(srv, 'Bo');
    await b2.connect();
    await b2.login('Bo', { token: race.wb.token });
    await sleep(200);
    assert.ok(!b2.messages.some((m) => m.t === 'resume'), 'leaving gives up the seat');
  } finally {
    if (a) a.close();
    if (b) b.close();
    if (b2) b2.close();
    await srv.stop();
  }
});


// MC coast-finish resume test
test('a driver whose coasting car crosses the line during the grace gets a finished resume', async () => {
  const srv = await startTestServer();
  let a, b, a2;
  try {
    const race = await startGraceRace(srv);
    a = race.a;
    b = race.b;
    const room = () => [...srv.host.rooms.values()].find((r) => r.code === race.code);
    const seat = (id) => room().drivers.find((d) => d.id === id);
    const dist = seat(race.wa.id).race.conf.distance;
    assert.ok(dist > 500, 'track distance known: ' + dist);
    // Put both cars on the last straight, 40 m before the line, rolling at 28 m/s.
    for (const id of [race.wa.id, race.wb.id]) {
      const p = seat(id).race.p;
      p.s = dist - 40;
      p.v = 28;
    }
    a.ai = graceDriverAI({ speed: 30 });
    b.ai = graceDriverAI({ speed: 30 });
    await driveGraceRace(srv, [a, b], 10); // 0.5 s: cars roll ~15 m closer
    const near = gracePose(a);
    assert.ok(near.s > dist - 35 && near.s < dist, 'A is just before the line: ' + near.s + ' of ' + dist);
    assert.ok(near.v > 12, 'A is moving fast enough to coast over the line: ' + near.v);
    const dropTick = near.tick;
    assert.ok(!a.messages.some((m) => m.t === 'crossed'), 'A has not crossed yet');

    a.close(); // A drops before the line
    await b.waitFor((m) => m.t === 'away' && m.id === race.wa.id, 'away notice');
    // B drives on for 2 s: B crosses the line and finishes. A's car is frozen while away.
    await driveGraceRace(srv, [b], 40);
    await b.waitFor((m) => m.t === 'crossed' && m.id === race.wb.id, 'B crossed');
    assert.ok(!b.messages.some((m) => m.t === 'complete'), 'the room waits for the outcome of A');

    // A returns inside the grace. The server fast-forwards the coasting car over the line.
    a2 = graceClient(srv, 'Ada');
    await a2.connect();
    const relogin = await a2.login('Ada', { token: race.wa.token });
    assert.equal(relogin.id, race.wa.id, 'same driver id after reconnect');
    const resume = await a2.waitFor((m) => m.t === 'resume', 'finished resume');
    assert.equal(resume.finished, true, 'resume tells the client the car finished');
    assert.equal(resume.state, 'running');
    const pose = GraceNet.decodePoseRow(resume.pose);
    assert.ok(pose && pose.finish, 'resume pose carries the finish flag');
    assert.ok(pose.s >= dist - 0.5, 'car reached the line while away: ' + pose.s + ' of ' + dist);
    assert.ok(resume.tick > dropTick, 'race clock moved forward: ' + dropTick + ' -> ' + resume.tick);
    const crossed = await a2.waitFor((m) => m.t === 'crossed' && m.id === race.wa.id, 'crossed for the returning driver');
    assert.ok(crossed.ms > 1000, 'lap time recorded: ' + crossed.ms);
    assert.equal(crossed.pb, true, 'first lap is a personal best');
    const complete = await a2.waitFor((m) => m.t === 'complete', 'complete');
    const rowA = complete.results.find((r) => r.id === race.wa.id);
    assert.ok(rowA && rowA.ms === crossed.ms, 'final results include the returning driver');
    assert.ok(complete.results.some((r) => r.id === race.wb.id && r.ms), 'final results include B');
    // The coasted lap is on the leaderboard.
    a2.send({ t: 'board', track: 0, reverse: false, page: 0 });
    const board = await a2.waitFor((m) => m.t === 'board', 'board');
    assert.equal(board.mine, crossed.ms, 'leaderboard stores the coasted lap');
    assert.ok(board.rows.some((r) => r.name === 'Ada' && r.ms === crossed.ms));
    assert.equal(a2.error, null);
  } finally {
    if (a) a.close();
    if (b) b.close();
    if (a2) a2.close();
    await srv.stop();
  }
});
