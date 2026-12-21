// Real-browser multiplayer smoke test. Not part of `node --test`, because it
// launches three headless Chrome processes and takes about a minute.
// Run with: npm run test:browser
//
// It drives the real Play.html client with two independent browser profiles:
// queue -> race -> movement -> remote interpolation -> late join -> server
// restart -> automatic reconnect -> second race.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const GAME = path.join(__dirname, '..');
// Requiring Server.cjs normally starts the default host; the test starts its own.
process.env.MC_NO_AUTOSTART = '1';
const serverRequire = createRequire(path.join(GAME, 'Server.cjs'));
const { startHost } = serverRequire('./Server.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
}

class Cdp {
  constructor(url, errors) {
    this.url = url;
    this.errors = errors;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (e) => reject(new Error('CDP WebSocket failed: ' + (e.message || 'error'))));
      ws.addEventListener('message', (event) => {
        let msg;
        try { msg = JSON.parse(String(event.data)); } catch { return; }
        if (msg.id) {
          const pending = this.pending.get(msg.id);
          if (!pending) return;
          this.pending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error.message || 'CDP error'));
          else pending.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails || {};
          this.errors.push('JS exception: ' + (d.exception?.description || d.text || 'unknown'));
        }
        if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
          const e = msg.params.entry;
          const text = e.text || '';
          const url = e.url || '';
          if (/favicon\.ico/.test(url)) return;
          if (/net::ERR_|WebSocket connection|Failed to load resource/.test(text)) return;
          this.errors.push('console error: ' + text);
        }
      });
    });
  }

  send(method, params = {}) {
    this.id++;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error('page evaluate failed: ' + (d.exception?.description || d.text || 'unknown'));
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

class BrowserClient {
  constructor(name, chromePath, rootDir) {
    this.name = name;
    this.chromePath = chromePath;
    this.profileDir = path.join(rootDir, 'profile-' + name + '-' + process.pid);
    this.errors = [];
    this.proc = null;
    this.cdp = null;
  }

  async launch(url) {
    fs.mkdirSync(this.profileDir, { recursive: true });
    this.proc = spawn(this.chromePath, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      '--user-data-dir=' + this.profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--window-size=960,600',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });

    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 200; i++) {
      try {
        const line = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        port = Number(line);
        if (port > 0) break;
      } catch {}
      if (this.proc.exitCode != null) throw new Error('Chrome exited early with code ' + this.proc.exitCode);
      await sleep(100);
    }
    if (!port) throw new Error('Chrome did not open a DevTools port');

    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch {}
      if (!target) await sleep(100);
    }
    if (!target) throw new Error('Chrome did not expose a page target');

    this.cdp = new Cdp(target.webSocketDebuggerUrl, this.errors);
    await this.cdp.connect();
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Log.enable');
    await this.cdp.send('Page.navigate', { url });
    await waitFor(this.name + ' home screen', () => this.cdp.eval('!!(window.MC && MC.app && MC.app.view === "home")'), 45000);

    await this.cdp.eval('document.querySelector("button[data-do=\\"net:open\\"]").click()');
    await waitFor(this.name + ' multiplayer screen', () => this.cdp.eval('!!document.getElementById("driverName")'), 10000);
    await this.cdp.eval(`(() => {
      const input = document.getElementById('driverName');
      input.value = ${JSON.stringify(this.name)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button[data-do="net:connect"]').click();
    })()`);
    await waitFor(this.name + ' connects', () => this.cdp.eval('MC.app.online && MC.app.online.state === "connected"'), 20000);
  }

  state() {
    return this.cdp.eval(`(() => {
      const app = MC && MC.app, o = app && app.online, r = app && app.race, n = performance.now();
      return {
        view: app && app.view,
        online: o && {
          state: o.state, status: o.status || '', id: o.id, reconnects: o.reconnects || 0,
          reconnectAttempts: o.reconnectAttempts || 0, reconnectDelay: o.reconnectDelay || 0,
          builtIn: typeof o.retryNow === 'function' && typeof o.isRetryableCloseCode === 'function' && !!o.reconnectPolicy,
          sideLoad: typeof window.MCReconnect !== 'undefined',
          nativeSocket: Function.prototype.toString.call(window.WebSocket).indexOf('[native code]') !== -1,
          wsState: o.ws ? o.ws.readyState : null,
          room: o.room && { state: o.room.state, code: o.room.code, drivers: o.room.drivers.length },
          go: o.go || 0, loading: !!o.loading, serverTick: o.serverTick || 0, resync: o.resync || 0,
        },
        race: r && {
          tick: r.tick, time: r.time, finish: r.finish ? r.finish.status : null,
          p: r.p && { s: r.p.s, x: r.p.x, v: r.p.v, yaw: r.p.yaw },
          rivals: (r.rivals || []).map((x) => ({ uid: x.uid, name: x.name, s: x.s, x: x.x, v: x.v, finished: !!x.finish })),
        },
        net: o && o.packets ? o.packets.snapshot(n, Date.now()) : null,
        pred: o && o.pred ? o.pred.snapshot(n) : null,
        interp: o && o.interp ? o.interp.snapshot() : null,
        telemetry: MC.telemetry ? MC.telemetry.snapshot() : null,
        result: o && o.result ? { ms: o.result.ms, rank: o.result.rank } : null,
      };
    })()`);
  }

  async key(code, key, down) {
    await this.cdp.eval(`window.dispatchEvent(new KeyboardEvent(${JSON.stringify(down ? 'keydown' : 'keyup')}, { code: ${JSON.stringify(code)}, key: ${JSON.stringify(key)}, bubbles: true })), true`);
  }

  async queue() {
    await this.cdp.eval('document.querySelector("button[data-do=\\"net:queue\\"]").click(), true');
  }

  async close() {
    if (this.cdp) this.cdp.close();
    if (this.proc && this.proc.exitCode == null) {
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
      } else {
        try { this.proc.kill(); } catch {}
      }
    }
    try { fs.rmSync(this.profileDir, { recursive: true, force: true }); } catch {}
  }
}

async function waitFor(label, fn, timeout = 30000, interval = 100) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      lastError = e;
    }
    await sleep(interval);
  }
  throw new Error('timeout waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : ''));
}

async function startServer(workDir, port = 0) {
  const host = startHost({
    html: path.join(GAME, 'Play.html'),
    storage: path.join(workDir, 'browser-test.sqlite'),
    databaseUrl: '',
    port,
    host: '127.0.0.1',
    origin: '',
    log: () => {},
  });
  const actual = await new Promise((resolve, reject) => {
    if (host.server.listening) resolve(host.server.address().port);
    else {
      host.server.once('listening', () => resolve(host.server.address().port));
      host.server.once('error', reject);
    }
  });
  return { host, port: actual };
}

let failures = 0;
function check(condition, label, detail) {
  if (condition) console.log('PASS ' + label);
  else {
    failures++;
    console.log('FAIL ' + label + (detail != null ? ' | ' + detail : ''));
  }
}

function round(n, d = 2) {
  return Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n;
}

(async () => {
  const chromePath = findChrome();
  if (!chromePath) {
    console.log('SKIP browser test: Chrome or Edge was not found. Set CHROME_PATH to run it.');
    return;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-browser-test-'));
  const clients = [];
  let server = null;
  const suffix = String(Date.now()).slice(-5);
  const launchClient = async (prefix) => {
    const c = new BrowserClient(prefix + suffix, chromePath, workDir);
    clients.push(c);
    await c.launch(`http://127.0.0.1:${server.port}/?debug=1`);
    return c;
  };
  const holdW = (c, on) => c.key('KeyW', 'w', on);

  try {
    server = await startServer(workDir);
    const base = `http://127.0.0.1:${server.port}`;
    const health = async () => (await fetch(base + '/health')).json();

    console.log('Starting two browser clients...');
    const a = await launchClient('Bra');
    const b = await launchClient('Brb');
    check((await health()).players === 2, 'two browser clients are connected to the server');
    const aConnected = await a.state();
    const bConnected = await b.state();
    check(aConnected.online.builtIn && bConnected.online.builtIn && aConnected.online.nativeSocket && bConnected.online.nativeSocket && !aConnected.online.sideLoad && !bConnected.online.sideLoad, 'reconnect logic is built into both online clients without a side-load or socket wrapper',
      `builtIn ${aConnected.online.builtIn}/${bConnected.online.builtIn} native ${aConnected.online.nativeSocket}/${bConnected.online.nativeSocket} sideLoad ${aConnected.online.sideLoad}/${bConnected.online.sideLoad}`);

    // First race: queue, start, drive briefly.
    await Promise.all([a.queue(), b.queue()]);
    await waitFor('first race start', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.view === 'drive' && sb.view === 'drive' && sa.race && sb.race && sa.race.tick > 25 && sb.race.tick > 25 && sa.race.time > 0.1 && sb.race.time > 0.1;
    }, 60000, 250);

    await Promise.all([holdW(a, true), holdW(b, true)]);
    await waitFor('both cars move', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.race && sb.race && sa.race.p && sb.race.p && sa.race.p.s > 12 && sb.race.p.s > 12;
    }, 15000, 100);
    await Promise.all([holdW(a, false), holdW(b, false)]);
    await sleep(250);

    const [a1, b1] = await Promise.all([a.state(), b.state()]);
    const rivalOnA = a1.race.rivals.find((r) => r.name === b.name);
    const rivalOnB = b1.race.rivals.find((r) => r.name === a.name);
    check(!!rivalOnA && rivalOnA.s > 8, 'client A receives live remote poses for client B', rivalOnA && round(rivalOnA.s));
    check(!!rivalOnB && rivalOnB.s > 8, 'client B receives live remote poses for client A', rivalOnB && round(rivalOnB.s));
    await sleep(300);
    const a2 = await a.state();
    const rivalLater = a2.race && a2.race.rivals.find((r) => r.name === b.name);
    check(!!rivalLater && !!rivalOnA && rivalLater.s > rivalOnA.s + 0.2, 'remote interpolation advances smoothly between snapshots', rivalOnA && rivalLater && round(rivalOnA.s) + ' -> ' + round(rivalLater.s));
    check(Math.abs(a1.race.tick - a1.online.serverTick) <= 20 && Math.abs(b1.race.tick - b1.online.serverTick) <= 20, 'client prediction stays close to the server tick',
      `${a1.race.tick}/${a1.online.serverTick} and ${b1.race.tick}/${b1.online.serverTick}`);
    check(a1.pred && a1.pred.samples >= 5 && a1.pred.mean < 0.35 && b1.pred && b1.pred.samples >= 5 && b1.pred.mean < 0.35, 'prediction error is small on both clients',
      `${a1.pred && round(a1.pred.mean, 4)} m, ${b1.pred && round(b1.pred.mean, 4)} m`);
    check(a1.net && a1.net.poseLossPct < 1 && b1.net && b1.net.poseLossPct < 1, 'no pose packets are lost on localhost', `${a1.net && round(a1.net.poseLossPct)}%, ${b1.net && round(b1.net.poseLossPct)}%`);
    check(a1.interp && a1.interp.received >= 5 && a1.interp.interpolated + a1.interp.extrapolated > 0, 'remote interpolator is active', JSON.stringify(a1.interp));
    check(a1.telemetry && a1.telemetry.online === true && a1.telemetry.ping >= 0 && Number.isFinite(a1.telemetry.predictionError), 'F3 telemetry exposes live network metrics',
      a1.telemetry && `fps=${a1.telemetry.fps} ping=${a1.telemetry.ping} pred=${a1.telemetry.predictionError}`);
    console.log(`  first race: A s=${round(a1.race.p.s)} m, B s=${round(b1.race.p.s)} m, ticks ${a1.race.tick}/${b1.race.tick}, fps ${a1.telemetry.fps}/${b1.telemetry.fps}`);

    // Late join: a third driver must wait in a separate lobby, not enter the live race.
    console.log('Starting late-join browser client...');
    const c = await launchClient('Brc');
    await c.queue();
    const cLate = await waitFor('late driver lobby', async () => {
      const s = await c.state();
      return s.online.room && s.online.room.state === 'lobby' ? s : null;
    }, 10000, 100);
    const [aDuring, bDuring] = await Promise.all([a.state(), b.state()]);
    check(cLate.online.room.drivers === 1 && cLate.online.room.code !== aDuring.online.room.code, 'late driver gets a separate public queue',
      `${cLate.online.room.code} vs ${aDuring.online.room && aDuring.online.room.code}`);
    check(cLate.view === 'multi' && aDuring.view === 'drive' && bDuring.view === 'drive', 'late join does not interrupt the running race', `views ${cLate.view}/${aDuring.view}/${bDuring.view} races ${!!aDuring.race}/${!!bDuring.race}`);

    // A driver waiting in the public queue must rejoin it after a dropped socket.
    await c.cdp.eval('MC.app.online.ws.close(), true');
    const cRequeued = await waitFor('queued driver reconnects and rejoins', async () => {
      const s = await c.state();
      return s.online.state === 'connected' && s.online.reconnects >= 1 && s.online.room && s.online.room.state === 'lobby' && s.online.room.drivers === 1 ? s : null;
    }, 12000, 100);
    check(cRequeued.online.reconnectAttempts === 0 && cRequeued.view === 'multi', 'queued driver reconnects and rejoins the public queue');
    const [aAfterC, bAfterC] = await Promise.all([a.state(), b.state()]);
    check(aAfterC.view === 'drive' && bAfterC.view === 'drive', 'queued driver reconnect does not disturb the live race');
    check(c.errors.length === 0, 'no uncaught JavaScript errors in ' + c.name, c.errors.join(' | '));
    const cIndex = clients.indexOf(c);
    if (cIndex >= 0) clients.splice(cIndex, 1);
    await c.close();

    // Server restart: clients must notice, retry with backoff, reconnect and keep identity.
    console.log('Restarting server to test automatic reconnect...');
    const port = server.port;
    await server.host.stop();
    server = null;
    await waitFor('clients enter reconnecting state', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.online.state === 'reconnecting' && sb.online.state === 'reconnecting' && sa.online.reconnectAttempts >= 1 && sb.online.reconnectAttempts >= 1;
    }, 6000, 100);
    const retryA = await a.state();
    check(retryA.online.reconnectDelay >= 400 && /retry|reconnect/i.test(retryA.online.status), 'client shows reconnect status and backoff delay',
      `${retryA.online.reconnectDelay} ms: ${retryA.online.status}`);
    await sleep(700);
    server = await startServer(workDir, port);
    await waitFor('both clients reconnect', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.online.state === 'connected' && sb.online.state === 'connected' && sa.online.reconnects >= 1 && sb.online.reconnects >= 1;
    }, 20000, 150);
    const [aRe, bRe] = await Promise.all([a.state(), b.state()]);
    check(aRe.view === 'multi' && bRe.view === 'multi' && aRe.online.room == null && bRe.online.room == null, 'clients return to the lobby after reconnect');
    check((await health()).players === 2, 'server counts both reconnected drivers once');
    check(aRe.online.id === a1.online.id && bRe.online.id === b1.online.id, 'driver ids are preserved across reconnect', `${a1.online.id}/${b1.online.id} -> ${aRe.online.id}/${bRe.online.id}`);

    // Second race proves the recovered clients can still queue and play.
    await Promise.all([a.queue(), b.queue()]);
    await waitFor('second race start after reconnect', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.view === 'drive' && sb.view === 'drive' && sa.race && sb.race && sa.race.tick > 20 && sb.race.tick > 20;
    }, 60000, 250);
    await Promise.all([holdW(a, true), holdW(b, true)]);
    await waitFor('recovered cars move', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.race && sb.race && sa.race.p && sb.race.p && sa.race.p.s > 5 && sb.race.p.s > 5;
    }, 12000, 100);
    await Promise.all([holdW(a, false), holdW(b, false)]);
    const [aFinal, bFinal] = await Promise.all([a.state(), b.state()]);
    check(aFinal.race.tick > 25 && bFinal.race.tick > 25 && aFinal.online.reconnects >= 1 && bFinal.online.reconnects >= 1, 'a second live race runs normally after reconnect');
    check(aFinal.telemetry && aFinal.telemetry.reconnects >= 1 && bFinal.telemetry && bFinal.telemetry.reconnects >= 1, 'F3 telemetry reports the reconnect count',
      `${aFinal.telemetry && aFinal.telemetry.reconnects}/${bFinal.telemetry && bFinal.telemetry.reconnects}`);

    for (const c of [a, b]) {
      check(c.errors.length === 0, 'no uncaught JavaScript errors in ' + c.name, c.errors.join(' | '));
    }
  } catch (e) {
    failures++;
    console.log('FAIL browser smoke test aborted: ' + (e && e.stack || e));
    for (const c of clients) {
      try {
        const s = await c.state();
        console.log('  state ' + c.name + ': ' + JSON.stringify(s.online));
      } catch {}
    }
  } finally {
    for (const c of clients) await c.close();
    if (server) await server.host.stop().catch(() => {});
    for (let i = 0; i < 8; i++) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(150);
      }
    }
  }

  console.log(failures === 0 ? 'BROWSER TEST PASS' : `BROWSER TEST FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
})();
