'use strict';
// Launcher tests: `Server.cjs --open` must start the current build even when another
// program (for example an older copy of the game) already holds the port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const GAME = path.join(__dirname, '..');
const SERVER = path.join(GAME, 'Server.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIN = process.platform === 'win32';

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function freePortPair() {
  // Stay below the Windows ephemeral range so test servers in parallel files
  // (which bind port 0) do not take the fallback port P + 1.
  for (let i = 0; i < 80; i++) {
    const p = 17000 + Math.floor(Math.random() * 8000);
    const a = net.createServer();
    const b = net.createServer();
    try {
      await listen(a, p);
      await listen(b, p + 1);
    } catch {
      await Promise.all([new Promise((r) => a.close(r)), new Promise((r) => b.close(r))]);
      continue;
    }
    await Promise.all([new Promise((r) => a.close(r)), new Promise((r) => b.close(r))]);
    return p;
  }
  throw new Error('could not find two free ports');
}

function runServer(port, dataDir, extra = []) {
  const child = spawn(process.execPath, [SERVER, ...extra], {
    cwd: GAME,
    env: { ...process.env, PORT: String(port), MC_HOST: '127.0.0.1', MC_ORIGIN: '', MC_DATA_DIR: dataDir, MC_NO_BROWSER: '1', DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.output = '';
  const add = (d) => { child.output += String(d); };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return child;
}

async function waitForOutput(child, pattern, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const hit = child.output.match(pattern);
    if (hit) return hit;
    if (child.exitCode !== null) break;
    await sleep(40);
  }
  throw new Error('server did not print ' + pattern + '; output was:\n' + child.output);
}

async function stopServer(child) {
  if (child.exitCode === null) child.kill();
  await Promise.race([child.exited, sleep(4000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function health(port) {
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
  return res.ok ? res.json() : null;
}

test('--open starts the current build on the next free port when another program holds the port', { skip: !WIN }, async () => {
  const port = await freePortPair();
  const other = http.createServer((req, res) => { res.writeHead(404); res.end('not the game'); });
  await listen(other, port);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-launch-'));
  const child = runServer(port, dir, ['--open']);
  try {
    await waitForOutput(child, new RegExp('Port ' + port + ' is used by another program\\. Trying port ' + (port + 1) + '\\.'));
    const opened = await waitForOutput(child, /Open http:\/\/127\.0\.0\.1:(\d+) in Chrome\./);
    const picked = Number(opened[1]);
    assert.notEqual(picked, port, 'the busy port is not reused');
    assert.notEqual(picked, undefined);
    let info = null;
    for (let i = 0; i < 40 && !info; i++) { try { info = await health(picked); } catch {} if (!info) await sleep(100); }
    assert.ok(info && info.ok, 'the fallback server answers /health on port ' + picked);
    assert.equal(child.exitCode, null, 'the fallback server stays up');
    assert.equal(await health(port).catch(() => null), null, 'the other program still owns its port');
  } finally {
    await stopServer(child);
    await new Promise((r) => other.close(r));
    await sleep(150);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('--open reuses the running server when it is this same build', { skip: !WIN }, async () => {
  const port = await freePortPair();
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-launch-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-launch-b-'));
  const first = runServer(port, dirA);
  try {
    await waitForOutput(first, /Open http:\/\/127\.0\.0\.1:\d+ in Chrome\./);
    let info = null;
    for (let i = 0; i < 40 && !info; i++) { try { info = await health(port); } catch {} if (!info) await sleep(100); }
    assert.ok(info && info.ok, 'first server is up');
    const second = runServer(port, dirB, ['--open']);
    const result = await Promise.race([second.exited, sleep(12000).then(() => null)]);
    if (!result) await stopServer(second);
    assert.ok(result, 'the second launcher exits');
    assert.equal(result.code, 0, 'the second launcher reports success: ' + second.output);
    assert.match(second.output, /Opening the running Slickvane game in Chrome\./);
    assert.equal(first.exitCode, null, 'the first server keeps running');
    assert.ok(await health(port), 'the first server still answers');
  } finally {
    await stopServer(first);
    await sleep(150);
    try { fs.rmSync(dirA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dirB, { recursive: true, force: true }); } catch {}
  }
});
