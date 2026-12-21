// Helpers for the multiplayer integration tests: a laggy/lossy WebSocket link,
// a scripted test driver and a host launcher with a controllable clock.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createRequire } = require('node:module');

const GAME = path.join(__dirname, '..');
// Requiring Server.cjs normally starts the default host. Tests start their own host.
process.env.MC_NO_AUTOSTART = '1';
const serverRequire = createRequire(path.join(GAME, 'Server.cjs'));
const { startHost } = serverRequire('./Server.cjs');
const Net = require(path.join(GAME, 'src', 'netcode.js'));
const Physics = require(path.join(GAME, 'src', 'physics.js'));

const PROTOCOL = 8;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Launches the real Server.cjs in-process on an ephemeral port with a fake clock.
// The test advances time explicitly, so races run as fast as messages allow.
async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-test-'));
  let now = 1800000000000;
  const clock = () => now;
  const host = startHost({
    html: path.join(GAME, 'Play.html'),
    storage: path.join(dir, 'test.sqlite'),
    databaseUrl: '',
    port: 0,
    host: '127.0.0.1',
    origin: '',
    clock,
    log: () => {},
  });
  const port = await new Promise((resolve, reject) => {
    if (host.server.listening) resolve(host.server.address().port);
    else {
      host.server.once('listening', () => resolve(host.server.address().port));
      host.server.once('error', reject);
    }
  });
  return {
    host,
    dir,
    port,
    url: `ws://127.0.0.1:${port}/race`,
    http: `http://127.0.0.1:${port}`,
    clock,
    advance(ms) {
      now += ms;
      return now;
    },
    set(ms) {
      now = ms;
      return now;
    },
    async stop() {
      await host.stop().catch(() => {});
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

// WebSocket link with optional one-way delay, jitter and loss.
// Each direction stays FIFO like TCP, but loss drops whole messages so the
// client has to recover with input retransmission and snapshot interpolation.
class LagLink {
  constructor(url, options = {}) {
    this.url = url;
    this.latencyMs = options.latencyMs || 0;
    this.jitterMs = options.jitterMs || 0;
    this.loss = options.loss || 0;
    this.lossOut = options.lossOut != null ? options.lossOut : this.loss;
    this.lossIn = options.lossIn != null ? options.lossIn : this.loss;
    this.rand = mulberry32(options.seed || 1);
    this.ws = null;
    this.onmessage = null;
    this.onopen = null;
    this.onclose = null;
    this.timers = new Set();
    this.outQueue = [];
    this.inQueue = [];
    this.outAt = 0;
    this.inAt = 0;
    this.stats = {
      outDropped: 0,
      inDropped: 0,
      outSent: 0,
      inReceived: 0,
    };
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.onopen = () => {
        if (this.onopen) this.onopen();
        resolve();
      };
      ws.onerror = () => reject(new Error('websocket failed'));
      ws.onclose = () => {
        if (this.onclose) this.onclose();
      };
      ws.onmessage = (event) => {
        this.stats.inReceived++;
        if (this.rand() < this.lossIn) {
          this.stats.inDropped++;
          return;
        }
        this._schedule(this.inQueue, 'inAt', String(event.data), (text) => {
          if (this.onmessage) this.onmessage(text);
        });
      };
    });
  }

  _schedule(queue, key, payload, deliver) {
    const jitter = this.jitterMs ? (this.rand() * 2 - 1) * this.jitterMs : 0;
    const at = Math.max(this[key], Date.now() + Math.max(0, this.latencyMs + jitter));
    this[key] = at;
    queue.push({ at, payload, deliver });
    if (queue.length === 1) this._drain(queue, key);
  }

  _drain(queue, key) {
    if (!queue.length) return;
    const item = queue[0];
    const wait = Math.max(0, item.at - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      // Deliver every message that is due now in order, so bursts do not cost one timer each.
      const now = Date.now();
      while (queue.length && queue[0].at <= now) {
        const next = queue.shift();
        next.deliver(next.payload);
      }
      this._drain(queue, key);
    }, wait);
    this.timers.add(timer);
  }

  send(obj) {
    this.stats.outSent++;
    if (this.rand() < this.lossOut) {
      this.stats.outDropped++;
      return false;
    }
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
    this._schedule(this.outQueue, 'outAt', text, (data) => {
      if (this.ws && this.ws.readyState === 1) this.ws.send(data);
    });
    return true;
  }

  close() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.outQueue.length = 0;
    this.inQueue.length = 0;
    if (this.ws) {
      this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {}
    }
  }
}

class TestClient {
  constructor(url, options = {}) {
    this.link = new LagLink(url, options);
    this.link.onmessage = (text) => this._onMessage(text);
    this.messages = [];
    this.waiters = [];
    this.id = 0;
    this.name = '';
    this.room = null;
    this.latest = new Map();
    this.lastSeq = null;
    this.poseGaps = 0;
    this.poseCount = 0;
    this.error = null;
    this.cancelled = null;
    this.closed = false;
    this.selfTick = 0;
    this.journal = null;
    this.interp = new Net.RemoteInterpolator({ interpDelayMs: 80, maxExtrapolationMs: 100 });
    this.selfTicks = [];
    this.ownRows = new Map();
    this.link.onclose = () => {
      this.closed = true;
    };
  }

  async connect() {
    await this.link.open();
    return this;
  }

  send(obj) {
    return this.link.send(obj);
  }

  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    this.messages.push(msg);
    if (msg.t === 'error') this.error = msg.message;
    if (msg.t === 'cancel') this.cancelled = msg.message;
    if (msg.t === 'welcome') this.id = msg.id;
    if (msg.t === 'room' || msg.t === 'prepare') this.room = msg;
    if (msg.t === 'poses') {
      this.poseCount++;
      if (typeof msg.seq === 'number') {
        if (this.lastSeq != null && msg.seq - this.lastSeq > 1) this.poseGaps += msg.seq - this.lastSeq - 1;
        this.lastSeq = msg.seq;
      }
      for (const row of msg.rows) {
        if (!Array.isArray(row) || row.length !== 15) continue;
        this.latest.set(row[0], row);
        if (row[0] === this.id) {
          this.selfTick = Math.max(this.selfTick, row[1]);
          this.selfTicks.push(row[1]);
          this.ownRows.set(row[1], row);
          if (this.journal) this.journal.ack(row[1]);
        } else this.interp.addRow(row, performance.now());
      }
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.pred(msg)) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
    }
  }

  waitFor(pred, label, timeout = 8000) {
    for (const msg of this.messages) {
      if (pred(msg)) return Promise.resolve(msg);
    }
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve };
      waiter.timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error(`timeout waiting for ${label}`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  async login(name, extra = {}) {
    this.name = name;
    this.send({
      t: 'login',
      lanes: true,
      name,
      token: '',
      v: PROTOCOL,
      car: 0,
      beetleKit: false,
      color: '#ff0000',
      finish: 0,
      wheels: 0,
      assist: 0,
      driftStyle: 0,
      ...extra,
    });
    const msg = await this.waitFor((m) => m.t === 'welcome' || m.t === 'error', 'login ' + name);
    if (msg.t === 'error') throw new Error('login error: ' + msg.message);
    return msg;
  }

  queue(track, reverse) {
    this.send({ t: 'queue', track, reverse, car: 0, beetleKit: false, color: '#ff0000', finish: 0, wheels: 0, assist: 0, driftStyle: 0 });
  }

  loaded() {
    this.send({ t: 'loaded' });
  }

  close() {
    this.link.close();
  }
}

// Lane-centre controller used by the scripted test drivers. It only reads the
// server pose (x, yaw, lat, v, s), so it works through lag, loss and interpolation.
// It drives gently enough to stay off the walls, and asks for a reset if stuck.
function makeDriverAI(options = {}) {
  const cruise = options.speed || 30;
  let simTime = 0;
  let lastS = null;
  let progressAt = 0;
  let recoverAt = -99;
  const clamp = Physics.clamp;
  return function (pose, dtMs = 10) {
    simTime += dtMs;
    const x = pose ? pose.x : 0;
    const yaw = pose ? pose.yaw : 0;
    const lat = pose ? pose.lat : 0;
    const v = pose ? pose.v : 0;
    const s = pose ? pose.s : 0;
    if (lastS == null) lastS = s;
    if (Math.abs(s - lastS) > 1.5 || s < lastS - 2) {
      lastS = s;
      progressAt = simTime;
    }
    const limit = 0.4 + 0.3 * Math.max(0, 1 - v / 18);
    let steer;
    if (v < 6) steer = clamp(-(0.4 * x + 0.5 * yaw), -0.35, 0.35);
    else steer = clamp(-(0.85 * x + 1.35 * yaw + 0.12 * lat), -limit, limit);
    let gas = v < cruise ? 1 : 0.15;
    let brake = v > cruise + 5 ? 0.2 : 0;
    if (Math.abs(yaw) > 0.32) {
      gas = 0.15;
      if (v > cruise * 0.55) brake = Math.max(brake, 0.3);
    }
    if (Math.abs(x) > 4.2) gas = Math.min(gas, 0.3);
    let recover = false;
    if (simTime - progressAt > 1600 && simTime - recoverAt > 2000) {
      recover = true;
      recoverAt = simTime;
      progressAt = simTime;
    }
    return { steer, gas, brake, keys: false, hand: false, boost: false, recover };
  };
}

module.exports = { GAME, PROTOCOL, sleep, mulberry32, startTestServer, LagLink, TestClient, makeDriverAI, Net, Physics };
