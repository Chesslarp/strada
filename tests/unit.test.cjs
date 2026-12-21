// Unit tests for the shared physics, netcode and telemetry modules.
// Run with: npm test   (node --test tests/)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Physics = require(path.join(__dirname, '..', 'src', 'physics.js'));
const Net = require(path.join(__dirname, '..', 'src', 'netcode.js'));
const Telemetry = require(path.join(__dirname, '..', 'src', 'telemetry.js'));
const Rendering = require(path.join(__dirname, '..', 'src', 'rendering.js'));

// ---------------------------------------------------------------- physics
test('input bitmask round-trips and matches the server layout', () => {
  const input = { steer: -0.42, gas: 1, brake: 0, keys: true, hand: false, boost: true, recover: false };
  const bits = Physics.packInput(input);
  assert.equal(bits, ((Math.round(-0.42 * 1023) + 1023) & 2047) | (255 << 11) | (1 << 27) | (1 << 29));
  const back = Physics.unpackInput(bits);
  assert.ok(Math.abs(back.steer - -0.42) < 0.002);
  assert.ok(Math.abs(back.gas - 1) < 0.005);
  assert.equal(back.brake, 0);
  assert.equal(back.keys, true);
  assert.equal(back.hand, false);
  assert.equal(back.boost, true);
  assert.equal(back.recover, false);
  // Known constant from the game client: neutral input with no flags is 1023.
  assert.equal(Physics.packInput({}), 1023);
  // All flags set stays inside 31 bits.
  assert.ok(Physics.packInput({ steer: 1, gas: 1, brake: 1, keys: true, hand: true, boost: true, recover: true }) <= 0x7fffffff);
});

test('fixed step keeps 100 Hz with answer 100 steps for one second', () => {
  const clock = new Physics.FixedStep();
  let steps = 0;
  for (let i = 0; i < 60; i++) steps += clock.advance(1 / 60);
  assert.equal(steps, 100);
  assert.ok(Math.abs(clock.acc) < 1e-9);
});

test('fixed step handles irregular frame rates without drift', () => {
  const clock = new Physics.FixedStep();
  const frames = [0.007, 0.033, 0.0167, 0.1, 0.021, 0.05, 0.008, 0.049, 0.012, 0.091, 0.03, 0.6];
  // 0.6 s frame is clamped to MAX_FRAME (0.105 s) like the game loop.
  const expected = frames.reduce((sum, dt) => sum + Math.min(dt, Physics.MAX_FRAME), 0);
  let steps = 0;
  let maxSteps = 0;
  for (const dt of frames) {
    const n = clock.advance(dt);
    maxSteps = Math.max(maxSteps, n);
    steps += n;
  }
  assert.ok(Math.abs(steps * Physics.STEP - expected) < 0.0101);
  assert.ok(Math.abs(steps * Physics.STEP - expected) < Physics.STEP);
  assert.ok(maxSteps <= 11, 'a single clamped frame runs at most 10.5 steps');
  assert.ok(clock.alpha() >= 0 && clock.alpha() <= 1);
});

test('fixed step online consume caps catch-up at 260 ms', () => {
  const clock = new Physics.FixedStep();
  assert.equal(clock.consume(0.05), 5);
  assert.ok(Math.abs(clock.acc) < 1e-9);
  assert.equal(clock.consume(-3), 0);
  // A 5 s lag would be 500 uncapped steps; online consume runs at most 26.
  assert.equal(Math.floor(5 / Physics.STEP), 500);
  assert.equal(clock.consume(5), 26);
  assert.ok(Math.abs(clock.acc) < Physics.STEP);
});

// ---------------------------------------------------------------- interpolation
function pose(tick, extra = {}) {
  return {
    uid: 7, tick, s: 10 + tick * 0.3, x: 0.1, v: 30, yaw: 0, slip: 0, wheelAngle: 0, brake: 0, boost: 0, roll: 0, pitch: 0, time: tick / 100, finish: 0, lat: 0,
    ...extra,
  };
}

test('remote interpolation samples in tick space and ignores arrival jitter', () => {
  const interp = new Net.RemoteInterpolator({ interpDelayMs: 80, maxExtrapolationMs: 100 });
  // Snapshots arrive at very jittery times, but carry steady server ticks.
  const arrivals = [0, 23, 110, 118, 240, 262];
  arrivals.forEach((t, i) => interp.addRow(Net.encodePoseRow(pose(100 + i * 5)), t));
  const a = interp.sample(7, 103);
  const b = interp.sample(7, 104);
  assert.ok(a && b);
  assert.ok(Math.abs(a.tick - 103) < 1e-9);
  assert.ok(Math.abs(a.s - (10 + 103 * 0.3)) < 0.011);
  assert.ok(Math.abs(b.s - a.s - 0.3) < 1e-9, 'constant speed gives even motion');
});

test('remote interpolation bridges lost snapshots', () => {
  const interp = new Net.RemoteInterpolator({ maxExtrapolationMs: 100 });
  interp.addRow(Net.encodePoseRow(pose(10)), 0);
  // ticks 15, 20 and 25 are lost; next snapshot is 30.
  interp.addRow(Net.encodePoseRow(pose(30)), 300);
  const mid = interp.sample(7, 22);
  assert.ok(Math.abs(mid.s - (10 + 22 * 0.3)) < 0.011);
  assert.ok(interp.stats.interpolated > 0);
});

test('remote interpolation extrapolates at most 100 ms and then holds', () => {
  const interp = new Net.RemoteInterpolator({ maxExtrapolationMs: 100 });
  interp.addRow(Net.encodePoseRow(pose(50, { v: 40 })), 0);
  const short = interp.sample(7, 54);
  assert.ok(Math.abs(short.s - (10 + 50 * 0.3 + 40 * 0.04)) < 1e-9);
  const far = interp.sample(7, 90);
  const capped = interp.sample(7, 250);
  assert.ok(Math.abs(capped.s - far.s) < 1e-9, 'extrapolation stops at 100 ms');
  assert.ok(Math.abs(far.s - (10 + 50 * 0.3 + 40 * 0.1)) < 1e-9);
  assert.ok(interp.stats.extrapolated >= 2);
});

  test('remote interpolation target follows the rival snapshot arrival time', () => {
    const interp = new Net.RemoteInterpolator({ interpDelayMs: 80, maxExtrapolationMs: 100 });
    const row = (t, receivedAt) => Net.encodePoseRow({ uid: 7, tick: t * 5, s: t * 6, x: 0, v: 30, yaw: 0, slip: 0, wheelAngle: 0, brake: 0, boost: 0, roll: 0, pitch: 0, time: t * 0.05, finish: 0, lat: 0 });
    for (let t = 0; t < 6; t++) interp.addRow(row(t, 1000 + t * 50), 1000 + t * 50);
    // Newest snapshot: tick 25, s 30, arrived at 1250. 10 ms later the target
    // is 25 + 1 - 8 = 18, between tick 15 (s 18) and tick 20 (s 24).
    const a = interp.sampleAtTime(7, 1260);
    assert.ok(Math.abs(a.tick - 18) < 1e-9);
    assert.ok(Math.abs(a.s - 21.6) < 1e-6);
    assert.equal(interp.snapshot().extrapolated, 0);
    // 70 ms after arrival the target is 25 + 7 - 8 = 24, still inside the buffer.
    const b = interp.sampleAtTime(7, 1320);
    assert.ok(Math.abs(b.tick - 24) < 1e-9);
    assert.equal(interp.snapshot().extrapolated, 0);
    // 150 ms after arrival the target is 32: 7 ticks ahead, extrapolated but capped.
    const c = interp.sampleAtTime(7, 1400);
    assert.ok(c.tick > 30 && c.tick <= 35.0001);
    assert.ok(interp.snapshot().extrapolated >= 1);
    // A long stall is clamped to 500 ms of elapsed time.
    const d = interp.sampleAtTime(7, 9999);
    assert.ok(d.tick <= 42.0001);
    assert.equal(interp.sampleAtTime(99, 1400), null, 'unknown driver has no view');
  });

  test('remote interpolation sampling is pure and keeps the buffer intact', () => {
    const interp = new Net.RemoteInterpolator({ interpDelayMs: 80, maxExtrapolationMs: 100 });
    for (let t = 0; t < 6; t++) {
      interp.addRow(Net.encodePoseRow({ uid: 7, tick: t * 5, s: t * 6, x: 0, v: 30, yaw: 0, slip: 0, wheelAngle: 0, brake: 0, boost: 0, roll: 0, pitch: 0, time: t * 0.05, finish: 0, lat: 0 }), 1000 + t * 50);
    }
    const a = interp.sample(7, 12);
    const b = interp.sample(7, 12);
    assert.deepEqual(a, b, 'repeated samples at the same tick agree');
    assert.ok(Math.abs(a.s - 14.4) < 1e-9, 'interpolates s at tick 12 between tick 10 (12) and 15 (18)');
    assert.equal(interp.sample(7, 5).s, 6, 'older snapshots stay available');
    assert.equal(interp.buffers.get(7).length, 6, 'buffer is not trimmed by sampling');
  });

  test('remote interpolation handles yaw wrap, duplicates and out-of-order rows', () => {
  const interp = new Net.RemoteInterpolator();
  interp.addRow(Net.encodePoseRow(pose(1, { yaw: Math.PI - 0.05 })), 0);
  interp.addRow(Net.encodePoseRow(pose(3, { yaw: -Math.PI + 0.05 })), 20);
  // Duplicate tick is ignored.
  assert.equal(interp.addRow(Net.encodePoseRow(pose(3, { yaw: 1 })), 25), null);
  assert.equal(interp.stats.duplicates, 1);
  const mid = interp.sample(7, 2);
  assert.ok(Math.abs(Math.abs(mid.yaw) - Math.PI) < 0.001, 'takes the short way across the wrap, got ' + mid.yaw);
  // Late older snapshot is kept sorted, not appended out of order.
  const late = interp.addRow(Net.encodePoseRow(pose(2, { yaw: -Math.PI })), 30);
  assert.ok(late);
  assert.equal(interp.stats.reordered, 1);
  // Small tick sample before first snapshot holds the first one.
  assert.ok(interp.sample(7, 0));
  assert.equal(interp.sample(99, 10), null);
});

// ---------------------------------------------------------------- prediction
test('prediction error and reconciliation frequency are tracked', () => {
  const pred = new Net.PredictionTracker({ reconcilePos: 0.5, reconcileSpeed: 3, windowMs: 5000 });
  for (let tick = 1; tick <= 10; tick++) pred.record(tick, { s: tick * 1, x: 0, v: 20, lat: 0, yaw: 0, slip: 0 });
  // Tick 5 matches the prediction exactly.
  const ok = pred.compare(Net.decodePoseRow(Net.encodePoseRow(pose(5, { s: 5, x: 0, v: 20 }))), 1000);
  assert.equal(ok.error, 0);
  assert.equal(ok.shouldReconcile, false);
  // Tick 8 is 0.8 m behind the prediction: should reconcile.
  const bad = pred.compare(Net.decodePoseRow(Net.encodePoseRow(pose(8, { s: 7.2, x: 0, v: 20 }))), 1100);
  assert.ok(Math.abs(bad.error - 0.8) < 0.011);
  assert.equal(bad.shouldReconcile, true);
  assert.equal(bad.found, true);
  // Tick 9 is 0.3 m off: recorded, not reconciled.
  const small = pred.compare(Net.decodePoseRow(Net.encodePoseRow(pose(9, { s: 8.7, x: 0, v: 20 }))), 1200);
  assert.equal(small.shouldReconcile, false);
  pred.noteReconcile(1200);
  const snap = pred.snapshot(1500);
  assert.equal(snap.samples, 3);
  assert.equal(snap.reconciles, 1);
  assert.ok(Math.abs(snap.max - 0.8) < 0.011);
  assert.ok(snap.mean > 0.3 && snap.mean < 0.5);
  assert.ok(snap.reconcileRate > 0 && snap.reconcileRate <= 0.2);
  // Unknown tick is counted as missing.
  const miss = pred.compare({ tick: 999, s: 0, x: 0, v: 0 }, 1300);
  assert.equal(miss.found, false);
  assert.equal(pred.missing, 1);
  // Old samples drop out of the rolling window.
  const later = pred.snapshot(20000);
  assert.equal(later.samples, 0);
  assert.equal(later.reconcileRate, 0);
});

test('reconciliation copies authoritative state and rebase moves later predictions', () => {
  const pred = new Net.PredictionTracker({ reconcilePos: 0.5, reconcileSpeed: 50 });
  pred.record(10, { s: 1, x: 0, v: 10, lat: 0, yaw: 0, slip: 0 });
  pred.record(11, { s: 1.1, x: 0, v: 10, lat: 0, yaw: 0, slip: 0 });
  const server = Net.decodePoseRow(Net.encodePoseRow(pose(10, { s: 1.6, x: 0.5, v: 10 })));
  const res = pred.compare(server, 100);
  assert.equal(res.shouldReconcile, true);
  const local = { s: 1, x: 0, v: 10, lat: 0, yaw: 0, slip: 0 };
  Net.applyReconcile(local, server);
  assert.equal(local.s, 1.6);
  assert.equal(local.x, 0.5);
  pred.rebase(10, res.ds, res.dx, res.dv);
  const after = pred.compare(Net.decodePoseRow(Net.encodePoseRow(pose(11, { s: 1.7, x: 0.5, v: 10 }))), 200);
  assert.ok(Math.abs(after.error) < 0.011, 'later prediction is now aligned, error ' + after.error);
});

// ---------------------------------------------------------------- input journal
test('input journal resends unconfirmed inputs in batches of at most 40', () => {
  const journal = new Net.InputJournal({ maxPending: 160, maxBatch: 40 });
  for (let tick = 0; tick < 90; tick++) journal.push(tick, tick + 1000);
  // Nothing acked: three chunks 40 + 40 + 10 starting at tick 0.
  let chunks = journal.pending();
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((c) => c.values.length), [40, 40, 10]);
  assert.deepEqual(chunks.map((c) => c.start), [0, 40, 80]);
  journal.markSent(0, 40);
  // The server applied ticks 0..19, dropped batch 0; batch 1 was lost too.
  journal.ack(20);
  chunks = journal.pending(40);
  assert.equal(chunks[0].start, 20);
  assert.deepEqual(chunks[0].values.slice(0, 3), [1020, 1021, 1022]);
  assert.equal(chunks[0].values.length, 40);
  journal.markSent(chunks[0].start, chunks[0].values.length);
  const snap = journal.snapshot();
  assert.equal(snap.acked, 20);
  assert.equal(snap.buffered, 70);
  assert.equal(snap.retransmitted, 20, 'ticks 20..39 were sent a second time');
  assert.equal(snap.backlog, 70);
  // Ack everything.
  journal.ack(90);
  assert.equal(journal.pending().length, 0);
  assert.equal(journal.snapshot().backlog, 0);
});

  test('input journal reliable mode sends new inputs once and resends after a stall', () => {
    const j = new Net.InputJournal({ maxPending: 160 });
    for (let t = 0; t < 10; t++) j.push(t, 100 + t);
    assert.equal(j.pending(40, { resendAfterTicks: 20 }).length, 1, 'new inputs are sent on the next flush');
    const first = j.pending(40, { resendAfterTicks: 20 })[0];
    assert.equal(first.start, 0);
    assert.equal(first.values.length, 10);
    for (let c of j.pending(40, { resendAfterTicks: 20 })) j.markSent(c.start, c.values.length);
    assert.deepEqual(j.pending(40, { resendAfterTicks: 20 }), [], 'nothing new: no resend while the window is fresh');
    for (let t = 10; t < 24; t++) j.push(t, 100 + t);
    const next = j.pending(40, { resendAfterTicks: 20 });
    assert.equal(next.length, 1);
    assert.equal(next[0].start, 10, 'only the 14 new inputs are sent again');
    assert.equal(next[0].values.length, 14);
    for (let c of next) j.markSent(c.start, c.values.length);
    for (let t = 24; t < 35; t++) j.push(t, 100 + t);
    const stalled = j.pending(40, { resendAfterTicks: 20 });
    assert.equal(stalled.length, 1);
    assert.equal(stalled[0].start, 0, 'after 20 unacknowledged ticks the whole window is resent');
    assert.equal(stalled[0].values.length, 35);
    for (const c of stalled) j.markSent(c.start, c.values.length);
    // Acknowledging trims the window, so the next flush sends only new inputs.
    j.ack(20);
    j.push(35, 135);
    const trimmed = j.pending(40, { resendAfterTicks: 20 });
    assert.equal(trimmed.length, 1);
    assert.equal(trimmed[0].start, 35);
    assert.equal(trimmed[0].values.length, 1);
    for (const c of trimmed) j.markSent(c.start, c.values.length);
    // Another quiet server (20 ticks without an ack): resend from tick 20.
    for (let t = 36; t <= 55; t++) j.push(t, 100 + t);
    const again = j.pending(40, { resendAfterTicks: 20 });
    assert.equal(again.length, 1);
    assert.equal(again[0].start, 20, 'resend starts at the acknowledged boundary');
    assert.equal(again[0].values.length, 36);
  });

  test('input journal survives a full loss window without overflowing', () => {
  const journal = new Net.InputJournal({ maxPending: 160 });
  for (let tick = 0; tick < 100; tick++) journal.push(tick, tick);
  journal.markSent(0, 40);
  // Server acked nothing for 1 second; resend everything from tick 0.
  const chunks = journal.pending();
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks.reduce((n, c) => n + c.values.length, 0), 100);
  assert.equal(journal.overflows, 0);
});

// ---------------------------------------------------------------- packet stats
test('packet tracker measures pose gaps and ping loss', () => {
  const pk = new Net.PacketTracker({ windowMs: 10000, pingTimeoutMs: 2500 });
  pk.onSequence(1, 100);
  pk.onSequence(2, 150);
  pk.onSequence(5, 200); // ticks 3 and 4 lost
  pk.onSequence(5, 210); // duplicate
  pk.onSequence(6, 260);
  pk.onSequence(4, 270); // late reordered
  let snap = pk.snapshot(300, 10000);
  assert.equal(snap.poseLost, 2);
  assert.equal(snap.poseReceived, 4);
  assert.equal(snap.duplicates, 1);
  assert.equal(snap.reordered, 1);
  assert.ok(Math.abs(snap.poseLossPct - (2 / 6) * 100) < 0.01);
  // Pings: one answered, one lost after the 2.5 s timeout, one still pending.
  pk.notePing(1000, 1000);
  pk.notePong(1000, 1040);
  pk.notePing(2000, 2000);
  pk.notePing(3000, 3000);
  snap = pk.snapshot(400, 4600); // 2000 ping is now 2.6 s old and expires
  assert.equal(snap.pingSent, 3);
  assert.equal(snap.pingOk, 1);
  assert.equal(snap.pingLost, 1);
  assert.equal(snap.pendingPings, 1);
  assert.equal(snap.rtt, 40);
  assert.ok(snap.lossPct > 0);
  // Late pong for the expired ping is ignored.
  assert.equal(pk.notePong(2000, 4700), false);
  // Window slides: old pose gaps no longer count.
  snap = pk.snapshot(20000, 20000);
  assert.equal(snap.poseLossPct, 0);
});

// ---------------------------------------------------------------- telemetry
test('telemetry summarises frame time, physics time and stats', () => {
  const app = {
    view: 'drive', race: { tick: 42, conf: { mode: 'online' }, online: true },
    online: {
      serverTick: 38,
      packets: new Net.PacketTracker(),
      pred: new Net.PredictionTracker(),
      journal: new Net.InputJournal(),
      interp: new Net.RemoteInterpolator(),
    },
  };
  app.online.pred.record(41, { s: 1, x: 0, v: 10, lat: 0, yaw: 0, slip: 0 });
  app.online.pred.compare({ tick: 41, s: 1.05, x: 0, v: 10 }, 10);
  const tele = new Telemetry.Telemetry(app);
  let t = 1000;
  for (let i = 0; i < 120; i++) { t += 1000 / 60; tele.frame(t); }
  tele.physics(0.4);
  tele.physics(0.6);
  tele.renderInfo({ render: { calls: 55, triangles: 123456 }, programs: [1, 2, 3] });
  const snap = tele.snapshot();
  assert.ok(snap.fps >= 59 && snap.fps <= 61, 'fps ' + snap.fps);
  assert.ok(snap.frameMs > 16 && snap.frameMs < 17);
  assert.equal(snap.physicsMs, 0.5);
  assert.equal(snap.drawCalls, 55);
  assert.equal(snap.drawCallsPeak, 55);
  assert.equal(snap.drawCallsLast, 55);
  assert.equal(snap.triangles, 123456);
  assert.ok(snap.predictionError > 0.04 && snap.predictionError < 0.06);
  assert.equal(snap.online, true);
  assert.equal(snap.backlog, 0);
  // Without network objects the snapshot still works (offline menu).
  const solo = new Telemetry.Telemetry({ view: 'home' });
  const s2 = solo.snapshot();
  assert.equal(s2.online, false);
  assert.equal(s2.drawCalls, 0);
});

test('effective draw calls average mirror frames and keep the peak', () => {
  const tele = new Telemetry.Telemetry({ view: 'drive' });
  const info = (calls) => ({ render: { calls, triangles: 100000 }, programs: [] });
  // One mirror frame (84 draws) every third frame (55 draws): 55 + 29/3 = 64.67.
  for (let i = 0; i < 90; i++) tele.renderInfo(info(i % 3 === 0 ? 84 : 55));
  const snap = tele.snapshot();
  assert.equal(snap.drawCalls, 65, 'effective average, not the mirror-frame peak');
  assert.equal(snap.drawCallsPeak, 84);
  assert.equal(snap.drawCallsLast, 55);
});

test('mirror cadence policy runs at 20 Hz and honours force', () => {
  const R = Rendering;
  assert.equal(R.MIRROR_INTERVAL, 0.05);
  const due = R.mirrorDue(1.0, 0.95, R.MIRROR_INTERVAL, false);
  assert.equal(due, true, '50 ms after the last mirror pass');
  assert.equal(R.mirrorDue(1.01, 0.98, R.MIRROR_INTERVAL, false), false, 'only 30 ms since the last pass');
  assert.equal(R.mirrorDue(0.01, 0, R.MIRROR_INTERVAL, true), true, 'force always draws');
});

test('debug dashboard shows metrics and toggles with F3', () => {
  const listeners = {};
  const el = { id: '', style: {}, innerHTML: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const fakeDoc = {
    body: { appendChild(node) { fakeDoc.created = node; } },
    createElement() { return el; },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const prevDoc = global.document;
  global.document = fakeDoc;
  try {
    const tele = Telemetry.create({ view: 'drive' });
    assert.equal(tele.dashboard.visible, false);
    listeners.keydown({ key: 'F3', code: 'F3', preventDefault() { this.prevented = true; } });
    assert.equal(tele.dashboard.visible, true);
    assert.equal(el.style.display, 'block');
    tele.frame(1000);
    let text = el.innerHTML;
    for (const word of ['fps', 'physics', 'render', 'draws', 'avg', 'peak', 'tris', 'net']) assert.ok(text.includes(word), 'shows ' + word);
    // Online values appear when the game has net data.
    tele.attach({
      view: 'drive', race: { tick: 5, conf: { mode: 'online' }, online: true },
      online: {
        packets: new Net.PacketTracker(), pred: new Net.PredictionTracker(), journal: new Net.InputJournal(), interp: new Net.RemoteInterpolator(),
      },
    });
    tele.dashboard.update(tele.snapshot());
    text = el.innerHTML;
    for (const word of ['ping', 'loss', 'pred err', 'reconcile']) assert.ok(text.includes(word), 'shows ' + word);
    listeners.keydown({ key: 'F3', code: 'F3', preventDefault() {} });
    assert.equal(tele.dashboard.visible, false);
  } finally {
    global.document = prevDoc;
  }
});
