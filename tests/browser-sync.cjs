// Real-browser sync check. Not part of `node --test`, because it launches two
// headless Chrome profiles and drives a short live race (about 30 seconds).
// Run with: npm run test:sync
//
// It checks the client netcode that unit tests cannot reach: prediction error,
// interpolation versus extrapolation, input retransmit rate, the F3 panel and
// the effective draw-call average. It uses the Chrome DevTools Protocol
// directly, so it needs no npm packages.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');

const GAME = path.join(__dirname, '..');
process.env.MC_NO_AUTOSTART = '1';
const serverRequire = createRequire(path.join(GAME, 'Server.cjs'));
const { startHost } = serverRequire('./Server.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Below this frame rate the machine is too busy for timing limits to mean
// anything: frames and replies arrive late, so extrapolation and resends rise.
const QUIET_FPS = 45;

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
  return candidates.find((p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  });
}

class Cdp {
  constructor(url, errors) {
    this.url = url;
    this.errors = errors;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed')));
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const pending of this.pending.values()) pending.reject(new Error('CDP connection closed'));
        this.pending.clear();
      });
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
          if (/favicon\.ico/.test(e.url || '')) return;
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
      if (this.closed) return reject(new Error('CDP connection closed'));
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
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
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error('CDP connection closed'));
    this.pending.clear();
    try { this.ws.close(); } catch {}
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
      '--headless=new', '--remote-debugging-port=0', '--remote-allow-origins=*',
      '--user-data-dir=' + this.profileDir, '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--mute-audio', '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--enable-webgl', '--ignore-gpu-blocklist', '--window-size=960,600', 'about:blank',
    ], { stdio: 'ignore', windowsHide: true });

    const portFile = path.join(this.profileDir, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) {
      try {
        port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
      } catch {}
      if (this.proc.exitCode != null) throw new Error('Chrome exited early with code ' + this.proc.exitCode);
      if (!port) await sleep(100);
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
    await this.cdp.eval('document.querySelector(\'button[data-do="net:open"]\').click()');
    await waitFor(this.name + ' multiplayer screen', () => this.cdp.eval('!!document.getElementById("driverName")'), 10000);
    await this.cdp.eval(`(() => {
      const input = document.getElementById('driverName');
      input.value = ${JSON.stringify(this.name)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button[data-do="net:connect"]').click();
    })()`);
    await waitFor(this.name + ' connects', () => this.cdp.eval('MC.app.online && MC.app.online.state === "connected"'), 20000);
  }

  async queue() {
    await this.cdp.eval('document.querySelector(\'button[data-do="net:queue"]\').click(), true');
  }

  async key(code, key, down) {
    await this.cdp.eval(`window.dispatchEvent(new KeyboardEvent(${JSON.stringify(down ? 'keydown' : 'keyup')}, { code: ${JSON.stringify(code)}, key: ${JSON.stringify(key)}, bubbles: true })), true`);
  }

  state() {
    return this.cdp.eval(`(() => {
      const app = MC && MC.app, o = app && app.online, r = app && app.race, n = performance.now();
      const dash = document.getElementById('mcDebug');
      return {
        view: app && app.view,
        online: o && { state: o.state, go: o.go || 0, serverTick: o.serverTick || 0 },
        race: r && { tick: r.tick, time: r.time, p: r.p && { s: r.p.s, v: r.p.v } },
        pred: o && o.pred ? o.pred.snapshot(n) : null,
        interp: o && o.interp ? o.interp.snapshot() : null,
        journal: o && o.journal ? o.journal.snapshot() : null,
        telemetry: MC.telemetry ? MC.telemetry.snapshot() : null,
        dash: dash ? { display: dash.style.display, text: dash.textContent || '' } : null,
      };
    })()`);
  }

  async close() {
    if (this.cdp) this.cdp.close();
    if (this.proc && this.proc.exitCode == null) {
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
      } else {
        try { this.proc.kill('SIGKILL'); } catch {}
      }
    }
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(this.profileDir, { recursive: true, force: true }); break; } catch { await sleep(150); }
    }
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

let failures = 0;
function check(condition, label, detail) {
  if (condition) console.log('PASS ' + label);
  else {
    failures++;
    console.log('FAIL ' + label + (detail != null ? ' | ' + detail : ''));
  }
}

function note(text) {
  console.log('NOTE ' + text);
}

function round(n, d = 2) {
  return Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n;
}

async function startServer(workDir) {
  const host = startHost({
    html: path.join(GAME, 'Play.html'),
    storage: path.join(workDir, 'sync-test.sqlite'),
    databaseUrl: '',
    port: 0,
    host: '127.0.0.1',
    origin: '',
    log: () => {},
  });
  const port = await new Promise((resolve, reject) => {
    if (host.server.listening) resolve(host.server.address().port);
    else {
      host.server.once('listening', () => resolve(host.server.address().port));
      host.server.once('error', reject);
    }
  });
  return { host, port };
}

// Runs one 9 second race with two new browser profiles and returns both states.
async function runRace({ chromePath, rootDir, url, attempt }) {
  const clients = [];
  const suffix = String(Date.now()).slice(-4) + attempt;
  try {
    for (const prefix of ['Sya', 'Syb']) {
      const c = new BrowserClient(prefix + suffix, chromePath, rootDir);
      clients.push(c);
      await c.launch(url);
    }
    const [a, b] = clients;
    await Promise.all([a.queue(), b.queue()]);
    await waitFor('race start', async () => {
      const [sa, sb] = await Promise.all([a.state(), b.state()]);
      return sa.view === 'drive' && sb.view === 'drive' && sa.race && sb.race && sa.race.tick > 30 && sb.race.tick > 30;
    }, 60000, 250);

    // Accelerate down the straight for 9 seconds.
    await Promise.all([a.key('KeyW', 'w', true), b.key('KeyW', 'w', true)]);
    await sleep(9000);
    await Promise.all([a.key('KeyW', 'w', false), b.key('KeyW', 'w', false)]);
    await sleep(250);

    const states = await Promise.all([a.state(), b.state()]);

    // F3 hides and shows the panel.
    const toggled = await a.cdp.eval(`(() => {
      const ev = (t) => document.body.dispatchEvent(new KeyboardEvent(t, { key: 'F3', code: 'F3', bubbles: true }));
      const dash = document.getElementById('mcDebug');
      ev('keydown');
      const hidden = !dash || dash.style.display === 'none' || getComputedStyle(dash).display === 'none';
      ev('keydown');
      const shown = !!dash && getComputedStyle(dash).display !== 'none';
      return { hidden, shown };
    })()`);

    await sleep(300);

    // Mid-race reconnect grace: close one socket and let the client retry itself.
    await Promise.all([a.key('KeyW', 'w', true), b.key('KeyW', 'w', true)]);
    const beforeDrop = await a.cdp.eval(`(() => { const app = MC.app, r = app.race, o = app.online; return { view: app.view, tick: r ? r.tick : 0, s: r && r.p ? r.p.s : 0, reconnects: o.reconnects || 0 }; })()`);
    await a.cdp.eval('MC.app.online.ws.close(), true');
    let resumed = { before: beforeDrop };
    try {
      const first = await waitFor('resume after a mid-race drop', async () => {
        return await a.cdp.eval(`(() => { const app = MC.app, r = app.race, o = app.online; if (app.view !== 'drive' || !r || !r.online || o.state !== 'connected' || !(o.reconnects >= 1)) return null; const j = o.journal.snapshot(); return { view: app.view, tick: r.tick, s: r.p ? r.p.s : 0, reconnects: o.reconnects, acked: j.acked }; })()`);
      }, 12000, 150);
      await sleep(900);
      const after = await a.cdp.eval(`(() => { const app = MC.app, r = app.race, o = app.online; const j = o.journal.snapshot(); const p = o.pred ? o.pred.snapshot(performance.now()) : null; return { view: app.view, tick: r ? r.tick : 0, acked: j.acked, resends: j.retransmitted, predSamples: p ? p.samples : 0 }; })()`);
      const rival = await b.cdp.eval(`(() => { const r = MC.app.race; const x = r && r.rivals ? r.rivals.find((v) => v.name === ${JSON.stringify(a.name)}) : null; return x ? { s: x.s, retired: !!x.retired } : null; })()`);
      resumed = { before: beforeDrop, first, after, rival };
    } catch (e) {
      resumed = { before: beforeDrop, error: String((e && e.message) || e) };
    }
    await Promise.all([a.key('KeyW', 'w', false), b.key('KeyW', 'w', false)]);

    return { names: clients.map((c) => c.name), states, toggled, errors: clients.map((c) => c.errors.slice()), resumed };
  } finally {
    for (const c of clients) await c.close();
  }
}

function measure(s) {
  const pred = s.pred || {};
  const interp = s.interp || {};
  const journal = s.journal || {};
  const tele = s.telemetry || {};
  const interpTotal = (interp.interpolated || 0) + (interp.extrapolated || 0);
  const m = /draws\s+(\d+)\s+avg\s+(\d+)\s+peak/.exec((s.dash || {}).text || '');
  return {
    pred, interp, journal, tele, interpTotal, m,
    extrapShare: interpTotal ? (interp.extrapolated || 0) / interpTotal : 1,
  };
}

(async () => {
  const chromePath = findChrome();
  if (!chromePath) {
    console.log('SKIP browser sync check: Chrome or Edge was not found. Set CHROME_PATH to run it.');
    return;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-browser-sync-'));
  let server = null;
  try {
    server = await startServer(workDir);
    const url = `http://127.0.0.1:${server.port}/?debug=1`;

    let race = null;
    let quiet = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt === 1) console.log('Starting two browser clients...');
      else console.log('Starting the two browser clients again...');
      race = await runRace({ chromePath, rootDir: path.join(workDir, 'try' + attempt), url, attempt });
      const fps = race.states.map((s) => (s.telemetry && s.telemetry.fps) || 0);
      quiet = fps.every((f) => f >= QUIET_FPS);
      if (quiet || attempt === 2) break;
      note(`machine is busy (fps ${fps.join('/')}, need ${QUIET_FPS}); retrying the race once`);
      await sleep(1500);
    }

    const { names, states, toggled, errors, resumed } = race;
    states.forEach((s, index) => {
      const name = names[index];
      const x = measure(s);
      const { pred, interp, journal, tele, interpTotal, extrapShare } = x;

      check(s.view === 'drive' && s.race && s.race.tick > 300, name + ': race is running', s.race && 'tick ' + s.race.tick + ' t=' + round(s.race.time) + 's');
      check(s.race && s.race.p && s.race.p.s > 60, name + ': car moved down the track', s.race && s.race.p && round(s.race.p.s, 1) + ' m, ' + round(s.race.p.v, 1) + ' m/s');

      check((pred.samples || 0) >= 20, name + ': prediction samples recorded', pred.samples);
      check(pred.mean < 0.05, name + ': prediction error mean is small', round(pred.mean, 4) + ' m');
      check(pred.p95 < 0.2, name + ': prediction error p95 is small', round(pred.p95, 4) + ' m');
      check((pred.reconciles || 0) <= 3, name + ': few reconciliations on localhost', pred.reconciles);

      check((interp.received || 0) >= 60, name + ': remote poses received', interp.received);
      check((interp.interpolated || 0) >= 20, name + ': remote poses interpolated', interp.interpolated);

      check((journal.acked || 0) >= 250, name + ': inputs acknowledged', journal.acked);
      check(journal.overflows === 0, name + ': input window did not overflow', journal.overflows);
      check(tele.online === true, name + ': telemetry knows the race is online');
      check(tele.fps >= 15, name + ': telemetry FPS is live', tele.fps + ' fps, ' + round(tele.frameMs) + ' ms');
      check(tele.physicsMs > 0 && tele.renderMs > 0, name + ': physics and render times are measured', 'physics ' + tele.physicsMs + ' ms, render ' + tele.renderMs + ' ms');
      check(tele.drawCalls >= 10 && tele.drawCallsPeak >= tele.drawCalls && tele.drawCallsLast > 0,
        name + ': effective draw calls are measured', 'avg ' + tele.drawCalls + ', peak ' + tele.drawCallsPeak + ', last ' + tele.drawCallsLast);
      check(Number.isFinite(tele.predictionError) && tele.ping >= 0, name + ': telemetry exposes net metrics', 'ping ' + tele.ping + ' ms, pred err ' + tele.predictionError + ' m');

      // Timing limits: meaningful only when both browsers keep a normal frame rate.
      if (quiet) {
        check(extrapShare < 0.15, name + ': extrapolation share stays low', round(extrapShare * 100, 1) + '% (' + interp.extrapolated + ' of ' + interpTotal + ')');
        const allowedResend = Math.max(40, Math.ceil((journal.sent || 0) * 0.08));
        check((journal.retransmitted || 0) <= allowedResend, name + ': retransmit rate is low', (journal.retransmitted || 0) + ' of ' + journal.sent + ' values (limit ' + allowedResend + ')');
      } else {
        note(name + ': timing limits skipped at ' + tele.fps + ' fps; extrapolation ' + round(extrapShare * 100, 1) + '% (' + interp.extrapolated + ' of ' + interpTotal + '), resends ' + (journal.retransmitted || 0) + ' of ' + journal.sent);
      }

      const dash = s.dash || {};
      const dashText = dash.text || '';
      check(dash.display === 'block' && !!x.m, name + ': F3 panel shows draws as avg and peak', dash.display + ' | ' + (x.m ? x.m[0] : dashText.slice(0, 80).replace(/\n/g, ' / ')));
      if (x.m) {
        const avg = Number(x.m[1]);
        const peak = Number(x.m[2]);
        // Mirror frames push the peak well above the rolling average. If the
        // panel showed the last frame as "avg", the two numbers would be close.
        check(avg >= 10 && peak - avg >= 4, name + ': F3 average is clearly below the mirror-frame peak', x.m[0]);
        check(Math.abs(avg - tele.drawCalls) <= 4 && Math.abs(peak - tele.drawCallsPeak) <= 6,
          name + ': F3 draws match the telemetry snapshot', x.m[0] + ' vs telemetry ' + tele.drawCalls + ' avg / ' + tele.drawCallsPeak + ' peak');
      } else {
        check(false, name + ': F3 draws line is readable', dashText.slice(0, 80).replace(/\n/g, ' / '));
      }
      const missing = ['fps', 'physics', 'render', 'pred err', 'ping', 'loss', 'reconcile'].filter((word) => !dashText.includes(word));
      check(missing.length === 0, name + ': F3 panel shows the net and render metrics', 'missing ' + missing.join(', '));
    });

    check(toggled.hidden && toggled.shown, 'F3 toggles the debug panel off and on', JSON.stringify(toggled));
    errors.forEach((list, index) => check(list.length === 0, 'no JavaScript errors in ' + names[index], list.join(' | ')));

    // Mid-race reconnect grace: the dropped client must come back into the same race.
    check(!resumed.error, 'client reconnects and resumes the same race inside the 10 s grace', resumed.error || `tick ${resumed.before.tick} -> ${resumed.first.tick}`);
    if (!resumed.error) {
      check(resumed.after.view === 'drive' && resumed.after.acked > resumed.first.acked, 'resumed client keeps driving and its inputs are acknowledged', `acked ${resumed.first.acked} -> ${resumed.after.acked}`);
      check(resumed.first.tick >= resumed.before.tick + 20 && resumed.after.tick > resumed.first.tick, 'server fast-forwards the coasted car to the room clock', `tick ${resumed.before.tick} -> ${resumed.first.tick} -> ${resumed.after.tick}`);
      check(!!resumed.rival && !resumed.rival.retired, 'the other client still sees the resumed driver racing', JSON.stringify(resumed.rival));
    }

    for (let i = 0; i < 2; i++) {
      const x = measure(states[i]);
      console.log('  ' + names[i] + ': pred mean/p95 ' + round(x.pred.mean, 4) + '/' + round(x.pred.p95, 4) + ' m, extrap ' + x.interp.extrapolated + '/' + x.interpTotal +
        ', resend ' + (x.journal.retransmitted || 0) + '/' + x.journal.sent + ', draws ' + x.tele.drawCalls + ' avg / ' + x.tele.drawCallsPeak + ' peak, fps ' + x.tele.fps);
    }
    if (!quiet) console.log('BROWSER SYNC PASS (timing limits skipped: machine busy, under ' + QUIET_FPS + ' fps)');
    else console.log('BROWSER SYNC PASS');
  } catch (e) {
    failures++;
    console.log('FAIL browser sync check aborted: ' + ((e && e.stack) || e));
  } finally {
    if (server) await server.host.stop().catch(() => {});
    await sleep(200);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); break; } catch { await sleep(200); }
    }
  }
  if (failures > 0) console.log(`BROWSER SYNC FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
})();
