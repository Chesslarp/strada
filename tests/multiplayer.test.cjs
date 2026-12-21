// Repeatable multiplayer tests against the real Server.cjs simulation.
// The server runs with a fake clock. Inputs travel over a WebSocket link that
// can add latency, jitter and packet loss, so every run is deterministic in
// simulation time and different from run to run only in real timing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, TestClient, PROTOCOL, sleep, makeDriverAI, Net, Physics } = require('./helpers.cjs');

const IDLE = { steer: 0, gas: 0, brake: 0, keys: false, hand: false, boost: false };
const IDLE_BITS = Physics.packInput(IDLE);

function newClient(srv, name, options = {}) {
  const client = new TestClient(srv.url, options);
  client.journal = new Net.InputJournal({ maxPending: 160 });
  client.ownName = name;
  return client;
}

// Starts a two-driver online race on a fresh server.
async function startRace({ track = 0, reverse = false, optionsA = {}, optionsB = {}, loss = 0, lossAfterLights = true } = {}) {
  const srv = await startTestServer();
  const clients = [];
  try {
    const a = newClient(srv, 'Ada', optionsA);
    const b = newClient(srv, 'Bo', optionsB);
    clients.push(a, b);
    await a.connect();
    await a.login('Ada');
    await b.connect();
    await b.login('Bo');
    a.queue(track, reverse);
    b.queue(track, reverse);
    await a.waitFor((m) => m.t === 'prepare', 'prepare A');
    await b.waitFor((m) => m.t === 'prepare', 'prepare B');
    const lightsP = [a.waitFor((m) => m.t === 'lights', 'lights A'), b.waitFor((m) => m.t === 'lights', 'lights B')];
    a.loaded();
    b.loaded();
    const [lightsA] = await Promise.all(lightsP);
    // Loss is applied after the lobby handshake, like a bad link during a race.
    if (loss) {
      for (const c of [a, b]) {
        c.link.lossIn = loss;
        c.link.lossOut = loss;
      }
    }
    srv.set(lightsA.go);
    return { srv, a, b, go: lightsA.go };
  } catch (err) {
    for (const c of clients) c.close();
    await srv.stop();
    throw err;
  }
}

async function finishRace(race) {
  race.a.close();
  race.b.close();
  await race.srv.stop();
}

function currentPose(client) {
  const row = client.latest.get(client.id);
  if (row) return Net.decodePoseRow(row);
  return { x: 0, yaw: 0, lat: 0, v: 0, s: 0, tick: 0, finish: 0 };
}

// Advances the fake clock and sends fixed-step inputs. Each loop iteration moves
// `batch` simulation ticks (default 5 = one 50 ms pose interval).
async function driveRace(race, options = {}) {
  const { srv, a, b } = race;
  const batch = options.batch || 5;
  const inputsFor = options.inputsFor || ((client, pose) => (client.ai || makeDriverAI())(pose, 10));
  const maxTicks = options.maxTicks || 30000;
  const sleepMs = options.sleepMs == null ? 1 : options.sleepMs;
  const pumpEvery = options.pumpEvery || 1;
  const shouldStop = options.shouldStop || (() => false);
  const onTick = options.onTick || (() => {});
  let tick = 0;
  let pumps = 0;
  while (tick < maxTicks) {
    srv.advance(batch * 10);
    for (const client of [a, b]) {
      const pose = currentPose(client);
      for (let k = 0; k < batch; k++) {
        const input = pose.finish && client === a ? IDLE : inputsFor(client, pose, tick + k);
        client.journal.push(tick + k, Physics.packInput(input));
      }
      for (const chunk of client.journal.pending(40)) {
        if (client.send({ t: 'inputs', start: chunk.start, values: chunk.values })) client.journal.markSent(chunk.start, chunk.values.length);
      }
    }
    tick += batch;
    if (++pumps % pumpEvery === 0) {
      srv.host.pump();
      await sleep(sleepMs);
    }
    onTick(tick);
    for (const client of [a, b]) {
      if (client.error || client.cancelled || client.closed) throw new Error(`${client.ownName} ended early: ${client.error || client.cancelled || 'closed'}`);
    }
    if (shouldStop(tick)) return { tick, stopped: true };
  }
  return { tick, stopped: false };
}

// ---------------------------------------------------------------- HTTP + modules
test('server serves the game, the shared modules and the health check', async () => {
  const srv = await startTestServer();
  try {
    const health = await (await fetch(srv.http + '/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.protocol, PROTOCOL);
    const html = await (await fetch(srv.http + '/')).text();
    assert.ok(html.includes('<script src="src/bots.js"></script>'));
    assert.ok(html.includes('<script src="src/physics.js"></script>'));
    assert.ok(html.includes('<script src="src/rendering.js"></script>'));
    assert.ok(html.includes('<script src="src/netcode.js"></script>'));
    assert.ok(html.includes('<script src="src/telemetry.js"></script>'));
    for (const name of ['bots', 'physics', 'rendering', 'netcode', 'telemetry']) {
      const res = await fetch(`${srv.http}/src/${name}.js`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /javascript/);
      const text = await res.text();
      assert.ok(text.length > 1000);
    }
    assert.equal((await fetch(srv.http + '/src/reconnect.js')).status, 404);
    assert.equal((await fetch(srv.http + '/src/Server.cjs')).status, 404);
    assert.equal((await fetch(srv.http + '/src/../Server.cjs')).status, 404);
    assert.equal((await fetch(srv.http + '/race')).status, 404);
    assert.equal((await fetch(srv.http + '/', { method: 'POST' })).status, 405);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------- input protocol
test('server accepts overlapping input retransmits and rejects gaps', async () => {
  const race = await startRace();
  try {
    const { srv, a } = race;
    // Send ticks 0..4 normally.
    srv.advance(50);
    a.send({ t: 'inputs', start: 0, values: [IDLE_BITS, IDLE_BITS, IDLE_BITS, IDLE_BITS, IDLE_BITS] });
    a.send({ t: 'inputs', start: 0, values: [IDLE_BITS, IDLE_BITS, IDLE_BITS, IDLE_BITS, IDLE_BITS] });
    await sleep(30);
    srv.host.pump();
    await sleep(20);
    assert.equal(a.selfTick, 5, 'duplicate batch is ignored without a disconnect');
    assert.equal(a.cancelled, null);
    // Overlapping resend: ticks 0..9 where 0..4 are already applied/queued.
    srv.advance(50);
    a.send({ t: 'inputs', start: 0, values: new Array(10).fill(IDLE_BITS) });
    await sleep(30);
    srv.host.pump();
    await sleep(20);
    assert.equal(a.selfTick, 10, 'overlap is trimmed and new ticks are applied');
    // A real gap (tick 30) must still be rejected.
    a.send({ t: 'inputs', start: 30, values: [IDLE_BITS] });
    const gapCancel = await a.waitFor((m) => m.t === 'cancel', 'gap rejection');
    assert.match(gapCancel.message, /Input sequence interrupted/, 'gap is rejected: ' + gapCancel.message);
  } finally {
    await finishRace(race);
  }
});

// ---------------------------------------------------------------- fixed 100 Hz
test('100 Hz physics gives identical states for steady, large and irregular input batches', async () => {
  // Deterministic open-loop input plan: launch, steer, brake, boost.
  const TICKS = 300;
  const plan = [];
  for (let i = 0; i < TICKS; i++) {
    const steer = Math.sin(i / 19) * 0.3 + (i > 200 ? -0.22 : 0);
    plan.push({
      steer,
      gas: i < 240 ? 1 : 0.4,
      brake: i >= 120 && i < 140 ? 0.6 : 0,
      keys: false,
      hand: i >= 260 && i < 275,
      boost: i > 70 && i < 115,
    });
  }
  const sampleTicks = [50, 100, 150, 200, 250, 300];
  const patterns = {
    steady: new Array(TICKS / 2).fill(2), // 2 fixed steps per message (20 ms frames)
    large: new Array(TICKS / 25).fill(25), // 25 fixed steps per message
    irregular: [],
  };
  // Irregular frame times, grouped in 50-tick blocks so pose checkpoints match.
  const blocks = [
    [13, 1, 36],
    [7, 43],
    [22, 28],
    [50],
    [9, 17, 24],
    [41, 9],
  ];
  for (const block of blocks) patterns.irregular.push(...block);

  const results = {};
  for (const [name, batches] of Object.entries(patterns)) {
    const race = await startRace();
    const { srv, a, b } = race;
    try {
      // Walk 50-tick blocks, then stop at a barrier so the pose row for the
      // checkpoint tick is captured for every delivery pattern.
      let tick = 0;
      let batchAt = 0;
      const rows = {};
      while (tick < TICKS) {
        const blockEnd = tick + 50;
        while (tick < blockEnd) {
          const n = Math.min(batches[batchAt++ % batches.length], blockEnd - tick);
          srv.advance(n * 10);
          for (let k = 0; k < n; k++) a.journal.push(tick + k, Physics.packInput(plan[tick + k]));
          for (const chunk of a.journal.pending(40)) {
            if (a.send({ t: 'inputs', start: chunk.start, values: chunk.values })) a.journal.markSent(chunk.start, chunk.values.length);
          }
          tick += n;
          srv.host.pump();
          // Stay below the server's 90 messages per simulated second limit.
          await sleep(name === 'steady' ? 4 : 2);
        }
        for (let i = 0; i < 120 && a.selfTick < blockEnd; i++) {
          srv.host.pump();
          await sleep(2);
        }
        assert.equal(a.selfTick, blockEnd, `${name}: reached tick ${blockEnd}`);
        srv.host.pump();
        await sleep(3);
        const row = a.ownRows.get(blockEnd);
        assert.ok(row, `${name}: pose row at checkpoint ${blockEnd}`);
        rows[blockEnd] = row;
      }
      assert.equal(a.cancelled, null);
      assert.equal(b.cancelled, null);
      results[name] = rows;
    } finally {
      await finishRace(race);
    }
  }
  for (const t of sampleTicks) {
    const base = results.steady[t];
    assert.ok(base, 'row for tick ' + t);
    for (const name of ['large', 'irregular']) {
      assert.deepEqual(results[name][t], base, `batch pattern ${name} matches steady delivery at tick ${t}`);
    }
  }
  const last = Net.decodePoseRow(results.steady[TICKS]);
  assert.ok(last.s > 20, 'car moved down the track: ' + last.s);
  assert.ok(isFinite(last.v) && last.v > 5 && last.v < 120, 'speed stays physical: ' + last.v);
});

// ---------------------------------------------------------------- collision + speed
test('high speed, wall contact and recover stay finite and bounded', async () => {
  const race = await startRace();
  const rows = [];
  try {
    const { srv } = race;
    // 0..699: full throttle + boost down the straight.
    // 700..1049: steer hard into the wall.
    // 1050: recover; 1051..1149: idle.
    const TOTAL = 1150;
    const inputsFor = (client, pose, tick) => {
      if (tick < 700) return { steer: 0, gas: 1, brake: 0, boost: true };
      if (tick < 1050) return { steer: 0.85, gas: 1, brake: 0 };
      if (tick === 1050) return { steer: 0, gas: 0, brake: 0, recover: true };
      return IDLE;
    };
    const res = await driveRace(race, {
      inputsFor,
      maxTicks: TOTAL,
      sleepMs: 1,
      pumpEvery: 1,
      shouldStop: () => false,
    });
    assert.equal(res.tick, TOTAL);
    for (let i = 0; i < 40 && race.a.selfTick < TOTAL; i++) {
      srv.host.pump();
      await sleep(2);
    }
    for (const row of race.a.ownRows.values()) rows.push(Net.decodePoseRow(row));
    rows.sort((r1, r2) => r1.tick - r2.tick);
    assert.ok(rows.length >= 200, 'pose history captured: ' + rows.length);
    // Every value is finite and inside physical bounds.
    for (const r of rows) {
      for (const key of ['s', 'x', 'v', 'yaw', 'lat', 'time']) assert.ok(isFinite(r[key]), key + ' finite at tick ' + r.tick);
      assert.ok(r.v > -15 && r.v < 125, 'speed bounded at tick ' + r.tick + ': ' + r.v);
      assert.ok(Math.abs(r.x) < 14, 'lateral position bounded at tick ' + r.tick + ': ' + r.x);
    }
    const at = (tick) => rows.find((r) => r.tick === tick) || rows.filter((r) => r.tick <= tick).at(-1);
    // High speed section: car accelerates and stays below its speed cap.
    const fast = at(650);
    assert.ok(fast.v > 60, 'reaches high speed: ' + fast.v);
    assert.ok(fast.s > 300, 'covers the straight: ' + fast.s);
    assert.ok(fast.v < 115, 'boosted top speed is capped: ' + fast.v);
    // Wall section: lateral position is clamped and never runs away.
    const wall = rows.filter((r) => r.tick >= 700 && r.tick <= 1045);
    const maxAbsX = Math.max(...wall.map((r) => Math.abs(r.x)));
    assert.ok(maxAbsX > 3, 'car reached the wall side: ' + maxAbsX);
    assert.ok(maxAbsX < 12, 'wall clamps lateral position: ' + maxAbsX);
    const lastWall = wall.filter((r) => r.tick >= 900);
    assert.ok(lastWall.every((r) => Math.abs(r.x) <= maxAbsX + 0.05), 'no lateral runaway after contact');
    const slow = at(1045);
    assert.ok(slow.v < fast.v, 'wall scrub slows the car: ' + slow.v + ' < ' + fast.v);
    // Recover: car returns to the centre line near its previous distance.
    const before = at(1050);
    const after = at(1055);
    assert.ok(Math.abs(after.x) <= 0.6, 'recover returns car to the lane: ' + after.x);
    assert.ok(after.s <= before.s - 2 && after.s >= before.s - 6, 'recover steps back about 4 m: ' + before.s + ' -> ' + after.s);
    assert.ok(after.v >= 0 && after.v <= 12, 'recover restarts at low speed: ' + after.v);
  } finally {
    await finishRace(race);
  }
});

// ---------------------------------------------------------------- full race
test('two drivers finish a clean online race and the lap is posted', async () => {
  const race = await startRace();
  let result;
  try {
    race.a.ai = makeDriverAI({ speed: 40 });
    race.b.ai = makeDriverAI({ speed: 40 });
    result = await driveRace(race, {
      maxTicks: 30000,
      sleepMs: 1,
      shouldStop: () => race.a.messages.some((m) => m.t === 'crossed' && m.id === race.a.id) && race.b.messages.some((m) => m.t === 'crossed' && m.id === race.b.id),
    });
    assert.ok(result.stopped, 'race finished inside the tick budget');
    const crossA = race.a.messages.find((m) => m.t === 'crossed' && m.id === race.a.id);
    const crossB = race.b.messages.find((m) => m.t === 'crossed' && m.id === race.b.id);
    assert.ok(crossA && crossB, 'both drivers crossed the line');
    assert.ok(crossA.ms > 30000 && crossA.ms < 640000, 'sane lap time: ' + crossA.ms);
    assert.equal(crossA.pb, true, 'first lap is a personal best');
    assert.deepEqual([crossA.rank, crossB.rank].sort(), [1, 2]);
    assert.equal(crossA.ms < crossB.ms, crossA.rank === 1, 'faster driver ranks first');
    assert.equal(race.a.cancelled, null);
    assert.equal(race.b.cancelled, null);
    assert.equal(race.a.poseGaps, 0, 'no pose messages lost on a clean link');
    assert.equal(race.a.journal.snapshot().overflows, 0);
    // The result is stored in the leaderboard database.
    race.b.send({ t: 'board', track: 0, reverse: false, page: 0 });
    const board = await race.b.waitFor((m) => m.t === 'board', 'board');
    assert.equal(board.mine, crossB.ms, 'stored lap matches the crossed result');
    assert.ok(board.rows.some((r) => r.name === 'Bo' && r.ms === crossB.ms));
  } finally {
    await finishRace(race);
  }
});

// ---------------------------------------------------------------- lag + loss
test('lag, jitter and 5% packet loss: inputs recover and remote motion interpolates', async () => {
  const race = await startRace({
    optionsA: { latencyMs: 25, jitterMs: 8, loss: 0, seed: 11 },
    optionsB: { latencyMs: 25, jitterMs: 8, loss: 0, seed: 29 },
    loss: 0.05,
    lossAfterLights: true,
  });
  try {
    const { a, b } = race;
    a.ai = makeDriverAI({ speed: 32 });
    b.ai = makeDriverAI({ speed: 32 });
    const TICKS = 2000; // 20 s of racing
    let interpolationSamples = 0;
    let maxStep = 0;
    let lastSample = null;
    const res = await driveRace(race, {
      maxTicks: TICKS,
      sleepMs: 2,
      shouldStop: (tick) => tick >= TICKS && Math.min(a.selfTick, b.selfTick) >= TICKS - 120,
      onTick: (tick) => {
        // Sample the interpolator for the rival at a delayed tick (80 ms delay).
        const rival = a;
        const uid = b.id;
        const latest = b.latest.get(b.id);
        if (!latest || tick < 120) return;
        const target = latest[1] - 8;
        const view = rival.interp.sample(uid, target);
        if (!view) return;
        interpolationSamples++;
        assert.ok(isFinite(view.s) && isFinite(view.x) && isFinite(view.yaw), 'interpolated pose is finite');
        assert.ok(Math.abs(view.x) < 14 && view.v > -15 && view.v < 125);
        if (lastSample && Math.abs(target - lastSample.tick) <= 10) {
          const ds = Math.abs(view.s - lastSample.s);
          const dtTicks = Math.abs(target - lastSample.tick);
          if (dtTicks > 0) {
            const rate = ds / dtTicks;
            if (rate > maxStep) maxStep = rate;
            assert.ok(rate < 3.5, 'no position jumps between samples: ' + rate.toFixed(2) + ' m/tick');
          }
        }
        lastSample = { tick: target, s: view.s };
      },
    });
    assert.equal(res.stopped, true, 'drove the full 20 s segment');
    // No disconnects even though both directions dropped messages.
    assert.equal(a.cancelled, null);
    assert.equal(b.cancelled, null);
    assert.equal(a.error, null);
    assert.equal(b.error, null);
    // Loss was real and was detected through pose sequence gaps.
    const dropped = a.link.stats.outDropped + a.link.stats.inDropped + b.link.stats.outDropped + b.link.stats.inDropped;
    assert.ok(dropped > 0, 'test link dropped messages: ' + dropped);
    assert.ok(a.poseGaps > 0 || b.poseGaps > 0, 'client sees gaps in the pose sequence: ' + a.poseGaps + '/' + b.poseGaps);
    // Input journal recovered lost input messages.
    const ja = a.journal.snapshot();
    const jb = b.journal.snapshot();
    assert.ok(ja.retransmitted > 0 && jb.retransmitted > 0, 'lost inputs were retransmitted: ' + ja.retransmitted);
    assert.equal(ja.overflows, 0, 'input window never overflowed');
    assert.equal(jb.overflows, 0);
    // The server kept simulating near the client clock despite loss.
    assert.ok(a.selfTick >= TICKS - 120, 'server tick kept up: ' + a.selfTick);
    assert.ok(a.selfTick <= res.tick + 5, 'server tick did not run past the clock: ' + a.selfTick + ' vs ' + res.tick);
    const poseA = currentPose(a);
    const poseB = currentPose(b);
    assert.ok(poseA.s > 150, 'driver A made progress through the loss: ' + poseA.s);
    assert.ok(poseB.s > 100, 'driver B made progress through the loss: ' + poseB.s);
    assert.ok(interpolationSamples > 100, 'interpolator produced samples: ' + interpolationSamples);
    assert.ok(maxStep < 3.5, 'interpolated speed is smooth: ' + maxStep.toFixed(2));
    const stats = a.interp.snapshot();
    assert.ok(stats.received > 0);
    assert.ok(stats.interpolated > 0, 'most samples are interpolated between snapshots');
  } finally {
    await finishRace(race);
  }
});
