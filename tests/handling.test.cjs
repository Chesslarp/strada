// Handling tests for the shared 100 Hz vehicle model (src/physics.js).
// Run with: npm test   (node --test tests/)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Physics = require(path.join(__dirname, '..', 'src', 'physics.js'));
const { STEP, TUNING } = Physics;

// Synthetic ribbon track: straight (curvature 0) or constant curvature.
function makeTrack({ width = 60, grip = 1, id = 0, curvature = 0, length = 200000, slope = 0 } = {}) {
  const k = curvature;
  return {
    id, width, grip, length, lanes: [0], curvature: k,
    k: () => k,
    at(s, x, y, out) {
      const th = k * s, sin = Math.sin(th), cos = Math.cos(th);
      const px = Math.abs(k) < 1e-9 ? 0 : (1 - Math.cos(th)) / k;
      const pz = Math.abs(k) < 1e-9 ? -s : -Math.sin(th) / k;
      const o = out || {};
      o.x = px + (x || 0) * cos;
      o.z = pz + (x || 0) * sin;
      o.y = slope * s;
      o.sin = sin;
      o.cos = cos;
      o.k = k;
      o.slope = slope;
      return o;
    },
  };
}

const CAR = { grip: 1.05, top: 92, pull: 11.8, drive: 'AWD', turn: 1, drift: 1, rad: 0.355, rollScale: 1, capacity: 1 };

function makeRace(opts = {}) {
  const map = makeTrack(opts);
  const car = Object.assign({}, CAR, opts.car || {});
  const p = {
    id: 0, car: 0, s: opts.startS || 0, x: opts.x0 || 0, v: opts.v0 || 0, lat: 0, yaw: 0, roll: 0, pitch: 0,
    steer: 0, brake: 0, boost: 0, spin: 0, bump: 0, finish: 0, rpm: 900, gear: 1,
    nitro: opts.nitro == null ? 1 : opts.nitro, kick: 0, kickWait: 0, exitBoost: 0, slip: 0, draft: 0,
    reverseWait: 0, handPressure: 0, pedal: 0, throttle: 0, weight: 0, rearSpin: 0, slideArm: 0,
    loose: 0, counterLock: 0, digital: false, keyCarry: 0, wheelAngle: 0, shiftWait: 0,
  };
  const motion = new Physics.Motion(p);
  const slide = new Physics.Slide();
  const race = {
    map, p, car, tune: 0, set: { driftStyle: opts.driftStyle || 0, assist: opts.assist || 0 }, motion, slide,
    all: [p], time: 0, tick: 0, side: 0, chain: 0, link: 0, streak: 0, driftQuality: 0, drift: 0,
    distance: 0, top: 0, crashes: 0, wallCool: 0, boosted: 0, bank: 0, longest: 0, slideTime: 0,
    pit: { hits: [], hit(reason, value) { this.hits.push([reason, value]); } },
    events: [], emit(type, value) { this.events.push([type, value]); }, msg() {}, roadSample: {}, online: false,
  };
  race.stopSlide = (award) => {
    if (!award) {
      p.kick = p.kickWait = p.exitBoost = 0;
      slide.cancel();
    }
    race.driftQuality = 0; race.chain = 0; race.slideTime = 0; race.link = 0; race.side = 0; race.streak = 0;
  };
  race.step = (input) => {
    race.tick++;
    race.time += STEP;
    p.bump = Math.max(0, p.bump - STEP);
    Physics.updatePlayer(race, input, STEP);
  };
  return race;
}

const IDLE = { steer: 0, gas: 0, brake: 0, keys: false, hand: false, boost: false };

function stateOf(race) {
  const p = race.p, m = race.motion;
  return [p.s, p.x, p.v, p.lat, p.yaw, p.slip, p.roll, p.pitch, p.weight, p.rearSpin, p.wheelAngle, p.handPressure, m.yawSpeed, m.front, m.rear];
}

function assertFiniteState(race, label) {
  const p = race.p;
  for (const key of ['s', 'x', 'v', 'lat', 'yaw', 'slip', 'roll', 'pitch', 'weight', 'steer', 'wheelAngle']) {
    assert.ok(Number.isFinite(p[key]), `${label}: ${key} is finite (${p[key]})`);
  }
  for (const key of ['yawSpeed', 'front', 'rear', 'limitF', 'limitR']) {
    if (race.motion[key] === undefined) continue;
    assert.ok(Number.isFinite(race.motion[key]), `${label}: motion.${key} is finite (${race.motion[key]})`);
  }
}

// ---------------------------------------------------------------- shared model
test('vehicle model keeps the 100 Hz step and is shared by client and server', () => {
  assert.equal(STEP, 1 / 100);
  assert.equal(Physics.STEP_MS, 10);
  const server = fs.readFileSync(path.join(__dirname, '..', 'Server.cjs'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'Play.html'), 'utf8');
  for (const marker of ['MCPhysics.TUNING', 'MCPhysics.Motion', 'MCPhysics.Slide', 'MCPhysics.updatePlayer(this,e,t)', 'MCPhysics.contact(this,e,t,i)']) {
    assert.ok(server.includes(marker), 'Server.cjs uses ' + marker);
  }
  for (const marker of ['src/physics.js', 'MCPhysics.Motion', 'MCPhysics.Slide', 'MCPhysics.updatePlayer(this,t,e)', 'MCPhysics.contact(this,t,e,i)']) {
    assert.ok(page.includes(marker), 'Play.html uses ' + marker);
  }
  // Tyre helpers: peak is kept, post-peak retention lifts sliding force, aero grows.
  const peakSlip = Math.tan(Math.PI / (2 * TUNING.frontShape)) / TUNING.frontStiff;
  assert.ok(Math.abs(Physics.tyreForce(peakSlip, TUNING.frontStiff, TUNING.frontShape)) > 0.999);
  assert.ok(Physics.tyreForce(0.45, TUNING.frontStiff, TUNING.frontShape, TUNING.frontSlide) >
    Physics.tyreForce(0.45, TUNING.frontStiff, TUNING.frontShape, 0));
  assert.ok(Physics.tyreForce(0.45, TUNING.rearStiff, TUNING.rearShape, TUNING.rearSlide) >
    Physics.tyreForce(0.45, TUNING.rearStiff, TUNING.rearShape, 0));
  assert.ok(Physics.R0(60) > Physics.R0(20));
  assert.ok(Physics.brakeDecel(70, 1.05) <= TUNING.brakeMax + 1e-9);
  assert.ok(Physics.brakeDecel(70, 1.05) > Physics.brakeDecel(15, 1.05));
});

// ---------------------------------------------------------------- speed range
test('steering stays bounded across speeds and fades lock at high speed', () => {
  const speeds = [15, 35, 60, 90];
  const stats = {};
  for (const v0 of speeds) {
    const race = makeRace({ width: 80, v0 });
    let peakWheel = 0, peakWheelSpeed = v0, maxSlip = 0, maxRoll = 0, maxPitch = 0, maxYawRate = 0, maxLatAccel = 0;
    for (let i = 0; i < 160; i++) {
      race.step(i < 40 ? { steer: 0.5, gas: 0.4, brake: 0 } : { steer: 0, gas: 0.4, brake: 0 });
      assertFiniteState(race, `v0=${v0} tick=${i + 1}`);
      const p = race.p;
      if (Math.abs(p.wheelAngle) > peakWheel) {
        peakWheel = Math.abs(p.wheelAngle);
        peakWheelSpeed = p.v;
      }
      maxSlip = Math.max(maxSlip, Math.abs(p.slip));
      maxRoll = Math.max(maxRoll, Math.abs(p.roll));
      maxPitch = Math.max(maxPitch, Math.abs(p.pitch));
      maxYawRate = Math.max(maxYawRate, Math.abs(race.motion.yawSpeed));
      maxLatAccel = Math.max(maxLatAccel, Math.abs(race.motion.yawSpeed * p.v));
      assert.ok(Math.abs(p.roll) <= TUNING.rollMax + 1e-9, 'roll stays inside body limit');
      assert.ok(p.pitch >= TUNING.pitchMin - 1e-9 && p.pitch <= TUNING.pitchMax + 1e-9, 'pitch stays inside body limit');
    }
    const grip = 1.05 * Physics.R0(v0);
    assert.ok(maxSlip < 0.06, `v0=${v0}: slip stays modest (${maxSlip})`);
    assert.ok(maxLatAccel <= grip * 1.05 + 1, `v0=${v0}: lateral acceleration bounded by grip (${maxLatAccel} vs ${grip})`);
    assert.ok(maxYawRate * v0 <= grip * 1.3 + 1, `v0=${v0}: yaw rate bounded by grip`);
    stats[v0] = { peakWheel, peakWheelSpeed, maxSlip, maxRoll, maxPitch, maxLatAccel };
  }
  // Speed-sensitive lock: high speed gets less wheel angle and more body roll.
  assert.ok(stats[15].peakWheel > stats[35].peakWheel);
  assert.ok(stats[35].peakWheel > stats[60].peakWheel);
  assert.ok(stats[60].peakWheel > stats[90].peakWheel);
  assert.ok(stats[90].peakWheel < stats[15].peakWheel * 0.5, 'high-speed lock is clearly reduced');
  assert.ok(stats[60].maxRoll > stats[15].maxRoll, 'faster cornering rolls the body more');
  assert.ok(stats[35].maxLatAccel > stats[15].maxLatAccel);
  // The high-speed fade itself is applied on top of the geometric lock.
  assert.ok(TUNING.steerHighSpeed > 0.2 && TUNING.yawDampSpeed > 0.3, 'high-speed tuning is enabled');
  const high = stats[90], hv = high.peakWheelSpeed;
  const rawLock = Math.min(TUNING.lockMax, TUNING.over[0] + 2.72 * 1.05 * (TUNING.mech + Math.min(TUNING.aeroMax, TUNING.aero * hv * hv)) / (hv * hv + 70));
  const fade = 1 - TUNING.steerHighSpeed * Math.min(1, Math.max(0, (hv - 32) / 56));
  assert.ok(high.peakWheel < rawLock * fade * 0.55, `high-speed steering fade is applied (${high.peakWheel.toFixed(4)} vs lock ${rawLock.toFixed(4)} x fade ${fade.toFixed(2)})`);
});

// ---------------------------------------------------------------- braking
test('braking from high speed is progressive, bounded and settles the body', () => {
  const race = makeRace({ width: 60, v0: 75 });
  let stopTick = -1, stopDist = 0, maxDecel = 0, maxPitch = 0, minPitchAfter = 1, prevV = 75;
  for (let i = 0; i < 460; i++) {
    const braking = stopTick < 0;
    race.step({ steer: 0, gas: 0, brake: braking ? 1 : 0 });
    assertFiniteState(race, `brake tick=${i + 1}`);
    if (stopTick < 0 && race.p.v <= 0.02) {
      stopTick = i + 1;
      stopDist = race.p.s;
    }
    if (braking && race.p.v > 5) maxDecel = Math.max(maxDecel, (prevV - race.p.v) / STEP);
    maxPitch = Math.max(maxPitch, race.p.pitch);
    if (stopTick > 0) minPitchAfter = Math.min(minPitchAfter, race.p.pitch);
    prevV = race.p.v;
    assert.ok(Math.abs(race.p.roll) <= TUNING.rollMax + 1e-9);
    assert.ok(race.p.pitch >= TUNING.pitchMin - 1e-9 && race.p.pitch <= TUNING.pitchMax + 1e-9, 'pitch inside limits');
  }
  assert.ok(stopTick > 280 && stopTick < 420, '75 m/s stops in a realistic window, got tick ' + stopTick);
  assert.ok(stopDist > 85 && stopDist < 125, 'stopping distance is moderate, got ' + stopDist.toFixed(1));
  assert.ok(maxDecel > 30 && maxDecel < 56, 'peak deceleration is bounded, got ' + maxDecel.toFixed(1));
  assert.ok(maxPitch > 0.04 && maxPitch <= TUNING.pitchMax + 1e-9, 'brake dive is visible within limits, got ' + maxPitch.toFixed(3));
  assert.ok(minPitchAfter < -0.0002, 'pitch rebounds past level before settling: ' + minPitchAfter.toFixed(4));
  // After the stop with no brake, the car stays put and the chassis settles.
  assert.ok(Math.abs(race.p.v) < 0.2, 'released brake leaves the car stationary: ' + race.p.v);
  assert.ok(Math.abs(race.p.pitch) < 0.004, 'pitch settles after braking: ' + race.p.pitch);
  assert.ok(Math.abs(race.p.roll) < 0.002, 'roll is level on a straight: ' + race.p.roll);
});

// ---------------------------------------------------------------- suspension
test('suspension gives spring-damper roll, load transfer and kerb shake', () => {
  // Roll under a step steer: builds up, stays inside limits and returns to level.
  const roll = makeRace({ width: 60, v0: 40 });
  let maxRoll = 0, rollOvershoot = 0;
  for (let i = 0; i < 220; i++) {
    roll.step(i < 60 ? { steer: 0.5, gas: 0.5, brake: 0 } : { steer: 0, gas: 0.5, brake: 0 });
    assertFiniteState(roll, `roll tick=${i + 1}`);
    maxRoll = Math.max(maxRoll, Math.abs(roll.p.roll));
    if (i >= 60) rollOvershoot = Math.min(rollOvershoot, roll.p.roll);
    assert.ok(Math.abs(roll.p.roll) <= TUNING.rollMax + 1e-9);
  }
  assert.ok(maxRoll > 0.01 && maxRoll <= TUNING.rollMax, 'roll reaches a visible angle: ' + maxRoll);
  assert.ok(rollOvershoot < -0.0002, 'roll is underdamped and overshoots slightly: ' + rollOvershoot.toFixed(4));
  assert.ok(Math.abs(roll.p.roll) < 0.004, 'roll settles back after the steer step: ' + roll.p.roll);

  // Load transfer: squats under power (weight < 0), dives under braking (weight > 0).
  const launch = makeRace({ width: 60, v0: 0 });
  for (let i = 0; i < 60; i++) launch.step({ steer: 0, gas: 1, brake: 0 });
  assert.ok(launch.p.weight < -0.02, 'acceleration transfers load rearward: ' + launch.p.weight);
  assert.ok(launch.p.weight >= TUNING.transferMin - 1e-9 && launch.p.weight <= TUNING.transferMax + 1e-9);
  const brake = makeRace({ width: 60, v0: 60 });
  let maxWeight = 0;
  for (let i = 0; i < 80; i++) {
    brake.step({ steer: 0, gas: 0, brake: 1 });
    maxWeight = Math.max(maxWeight, brake.p.weight);
    assert.ok(brake.p.weight >= TUNING.transferMin - 1e-9 && brake.p.weight <= TUNING.transferMax + 1e-9);
  }
  assert.ok(maxWeight > 0.06, 'braking transfers load forward: ' + maxWeight);

  // Kerb: curved section with the car riding the kerb adds body shake.
  const kerb = makeRace({ width: 14, v0: 30, x0: 12.1, curvature: 0.008 });
  let kerbTicks = 0, minPitch = 1, maxPitch = -1, minRoll = 1, maxRollKerb = -1;
  for (let i = 0; i < 120; i++) {
    kerb.step({ steer: 0.2, gas: 0.35, brake: 0 });
    assertFiniteState(kerb, `kerb tick=${i + 1}`);
    if (kerb.p.kerb > 0) {
      kerbTicks++;
      if (i > 10) {
        minPitch = Math.min(minPitch, kerb.p.pitch);
        maxPitch = Math.max(maxPitch, kerb.p.pitch);
        minRoll = Math.min(minRoll, kerb.p.roll);
        maxRollKerb = Math.max(maxRollKerb, kerb.p.roll);
      }
    }
  }
  assert.ok(kerbTicks > 20, 'car rides the kerb: ' + kerbTicks);
  assert.ok(maxPitch - minPitch > 0.01, 'kerb shake moves pitch: ' + (maxPitch - minPitch));
  assert.ok(maxRollKerb - minRoll > 0.004, 'kerb shake moves roll: ' + (maxRollKerb - minRoll));
  assert.ok(maxPitch <= TUNING.pitchMax + 1e-9 && minPitch >= TUNING.pitchMin - 1e-9);
});

// ---------------------------------------------------------------- drifting
test('tap drift enters progressively, holds, caps slip at speed and recovers', () => {
  const held = {};
  for (const v0 of [45, 90]) {
    const race = makeRace({ width: 400, v0, driftStyle: 0, nitro: 0 });
    let slipAt5 = 0, slipAt30 = 0, slipHeld = 0, limitStart = 0, limitHeld = 0;
    for (let i = 0; i < 180; i++) {
      race.step(i === 0 ? { steer: 0.65, gas: 1, brake: 0, hand: true } : { steer: 0.65, gas: 1, brake: 0 });
      assertFiniteState(race, `drift v0=${v0} tick=${i + 1}`);
      assert.ok(Math.abs(race.p.slip) < 0.7, 'slip stays bounded');
      if (i === 0) limitStart = race.motion.limitR;
      if (i === 4) slipAt5 = race.p.slip;
      if (i === 29) slipAt30 = race.p.slip;
      if (i === 119) { slipHeld = race.p.slip; limitHeld = race.motion.limitR; }
    }
    assert.ok(race.slide.live, 'drift mode is live');
    assert.ok(Math.abs(slipAt5) < 0.05, `v0=${v0}: entry starts smoothly (${slipAt5})`);
    assert.ok(Math.abs(slipAt30) > 0.1 && Math.abs(slipAt30) < 0.5, `v0=${v0}: slip builds at 0.3 s (${slipAt30})`);
    assert.ok(Math.abs(slipHeld) > 0.3 && Math.abs(slipHeld) < 0.55, `v0=${v0}: drift holds (${slipHeld})`);
    assert.ok(limitHeld < limitStart * 0.85, 'rear grip limit drops while drifting');
    assert.ok(race.chain > 5, 'drift scoring is active: ' + race.chain);
    assert.ok(race.p.nitro > 0.1, 'drifting charges nitro: ' + race.p.nitro);
    assert.ok(race.p.nitro < 0.3, 'a short drift does not refill the battery: ' + race.p.nitro);
    held[v0] = Math.abs(slipHeld);
    // Countersteer and release: slip recovers promptly.
    let recovery = -1;
    for (let i = 0; i < 120; i++) {
      race.step({ steer: -0.2, gas: 0.8, brake: 0 });
      assertFiniteState(race, `drift recover v0=${v0} tick=${i + 1}`);
      if (recovery < 0 && Math.abs(race.p.slip) < 0.03) recovery = i + 1;
    }
    assert.ok(recovery > 0 && recovery <= 60, `v0=${v0}: drift recovers in ${recovery} ticks`);
    assert.equal(race.slide.live, false, 'drift mode ends after recovery');
  }
  assert.ok(held[90] < held[45], `slip is capped at high speed (${held[90]} < ${held[45]})`);
});

test('manual handbrake drift is progressive on entry and releases smoothly', () => {
  const run = (v0) => {
    const race = makeRace({ width: 400, v0, driftStyle: 1, nitro: 0 });
    let handAt5 = 0, slipAt5 = 0, slipAt30 = 0, slipAt90 = 0, limitStart = 0, limitDrift = 0;
    for (let i = 0; i < 120; i++) {
      race.step({ steer: 0.6, gas: 1, brake: 0, hand: true });
      assertFiniteState(race, `hand drift v0=${v0} tick=${i + 1}`);
      if (i === 0) limitStart = race.motion.limitR;
      if (i === 4) { handAt5 = race.p.handPressure; slipAt5 = race.p.slip; }
      if (i === 29) slipAt30 = race.p.slip;
      if (i === 89) { slipAt90 = race.p.slip; limitDrift = race.motion.limitR; }
    }
    return { race, handAt5, slipAt5, slipAt30, slipAt90, limitStart, limitDrift };
  };
  const mid = run(45), fast = run(90);
  assert.ok(mid.handAt5 < 0.3, 'handbrake pressure builds progressively: ' + mid.handAt5);
  assert.ok(Math.abs(mid.slipAt5) < 0.03, 'drift angle starts small: ' + mid.slipAt5);
  assert.ok(Math.abs(mid.slipAt90) > Math.abs(mid.slipAt30) * 2, 'drift angle grows over time');
  assert.ok(Math.abs(mid.slipAt90) > 0.2 && Math.abs(mid.slipAt90) < 0.6, 'drift angle is moderate: ' + mid.slipAt90);
  assert.ok(mid.limitDrift < mid.limitStart * 0.6, 'rear grip falls progressively: ' + mid.limitDrift + ' / ' + mid.limitStart);
  assert.ok(fast.handAt5 <= mid.handAt5 + 1e-9, 'high-speed handbrake pressure does not exceed low speed');
  assert.ok(fast.race.p.handPressure < mid.race.p.handPressure, 'handbrake pressure fades at high speed');

  // Release the handbrake and straighten: grip and slip recover smoothly.
  const race = mid.race;
  let recovery = -1, gripBack = 0;
  for (let i = 0; i < 120; i++) {
    race.step({ steer: 0, gas: 0.8, brake: 0 });
    assertFiniteState(race, `hand drift release tick=${i + 1}`);
    if (recovery < 0 && Math.abs(race.p.slip) < 0.03) recovery = i + 1;
    if (i === 59) gripBack = race.motion.limitR;
  }
  assert.ok(recovery > 0 && recovery <= 90, 'manual drift recovers in ' + recovery + ' ticks');
  assert.ok(gripBack > mid.limitStart * 0.75, 'rear grip limit recovers: ' + gripBack + ' / ' + mid.limitStart);
});

// ---------------------------------------------------------------- collisions
test('wall contact is a single stable scrape across steering angles and speeds', () => {
  const width = 12, limitX = width - 1.11;
  for (const v0 of [50, 80]) {
    for (const steer of [0.15, 0.25, 0.4, 0.6, 0.85, 1.0]) {
      const race = makeRace({ width, v0, x0: 0, nitro: 0 });
      const label = `v=${v0} steer=${steer}`;
      let maxAbsX = 0, maxSlip = 0, maxYaw = 0, speedAt100 = 0, minStep = 1, prevV = v0, prevCrashes = 0;
      for (let i = 0; i < 450; i++) {
        race.step({ steer, gas: 1, brake: 0 });
        assertFiniteState(race, `${label} tick=${i + 1}`);
        const p = race.p;
        maxAbsX = Math.max(maxAbsX, Math.abs(p.x));
        assert.ok(Math.abs(p.x) <= limitX + 1e-9, `${label}: wall clamps lateral position (${p.x})`);
        assert.ok(Math.abs(p.roll) <= TUNING.rollMax + 1e-9, `${label}: roll limited`);
        assert.ok(p.pitch >= TUNING.pitchMin - 1e-9 && p.pitch <= TUNING.pitchMax + 1e-9, `${label}: pitch limited`);
        if (i === 99) speedAt100 = p.v;
        if (i >= 120 && race.crashes === prevCrashes) {
          if (race.crashes > 0 && Math.abs(p.x) > limitX - 0.06) {
            maxSlip = Math.max(maxSlip, Math.abs(p.slip));
            maxYaw = Math.max(maxYaw, Math.abs(p.yaw));
          }
          minStep = Math.min(minStep, p.v / Math.max(1, prevV));
        }
        prevV = p.v;
        prevCrashes = race.crashes;
      }
      assert.ok(maxAbsX > limitX - 0.06, `${label}: car reaches the wall (${maxAbsX})`);
      assert.equal(race.crashes, 1, `${label}: one crash event for one continuous wall press`);
      assert.equal(race.events.filter((e) => e[0] === 'hit').length, 1, `${label}: one hit event`);
      assert.ok(minStep > 0.975, `${label}: no repeated speed cuts while scraping (min step ratio ${minStep.toFixed(3)})`);
      assert.ok(race.p.v < speedAt100 * 0.92, `${label}: wall friction slows the car (${speedAt100.toFixed(1)} -> ${race.p.v.toFixed(1)})`);
      assert.ok(race.p.v > 15, `${label}: car keeps rolling along the wall (${race.p.v.toFixed(1)})`);
      assert.ok(maxSlip < 0.11, `${label}: scrape slip stays small (${maxSlip.toFixed(3)})`);
      assert.ok(maxYaw < 0.15, `${label}: scrape yaw stays settled (${maxYaw.toFixed(3)})`);
      if (v0 === 80 && steer === 0.6) {
        // Steering away leaves the wall cleanly.
        let leftAt = -1;
        for (let i = 0; i < 120; i++) {
          race.step({ steer: -0.5, gas: 0.3, brake: 0 });
          assertFiniteState(race, `wall exit tick=${i + 1}`);
          if (leftAt < 0 && race.p.x < limitX - 0.5) leftAt = i + 1;
        }
        assert.ok(leftAt > 0 && leftAt <= 90, 'steering away leaves the wall in ' + leftAt + ' ticks');
        assert.ok(race.p.x < limitX - 1, 'car is clear of the wall: ' + race.p.x);
      }
    }
  }
});

test('a drift that touches the wall ends cleanly without a yaw spike', () => {
  const race = makeRace({ width: 12, v0: 60, x0: 4, driftStyle: 0, nitro: 0 });
  let maxYawSpeed = 0, maxSlip = 0;
  for (let i = 0; i < 400; i++) {
    const input = i === 0 ? { steer: 0.65, gas: 1, brake: 0, hand: true } :
      i < 180 ? { steer: 0.65, gas: 1, brake: 0 } : { steer: 0, gas: 0.8, brake: 0 };
    race.step(input);
    assertFiniteState(race, `wall drift tick=${i + 1}`);
    maxYawSpeed = Math.max(maxYawSpeed, Math.abs(race.motion.yawSpeed));
    maxSlip = Math.max(maxSlip, Math.abs(race.p.slip));
  }
  assert.ok(maxSlip > 0.25, 'drift built a real slip angle: ' + maxSlip);
  assert.equal(race.crashes, 1, 'wall contact registers one crash');
  assert.equal(race.slide.active, false, 'active drift ends at the wall');
  assert.ok(maxYawSpeed < 3, 'no yaw-rate spike from the scrape: ' + maxYawSpeed);
  assert.ok(race.p.v > 5 && race.p.v < 60);
});

test('car-to-car contact resyncs the motion state and stays inside the track', () => {
  // Side contact pushes the chassis sideways; motion state matches the new pose.
  const side = makeRace({ width: 12, v0: 30, x0: 0, startS: 100, nitro: 0 });
  side.p.v = 30;
  const rival = { id: 5, s: 102, x: 1.2, v: 28, lat: 0, bump: 0, finish: 0, nitro: 0, lastPass: null };
  Physics.contact(side, side.p, rival, STEP);
  assertFiniteState(side, 'side contact');
  assert.ok(side.p.x < 0, 'player is pushed away from the rival: ' + side.p.x);
  assert.ok(rival.x > 1.2, 'rival is pushed the other way: ' + rival.x);
  assert.equal(side.motion.valid, true, 'motion state is resynced to the corrected pose');
  const sample = side.map.at(side.p.s, 0, 0, {});
  assert.ok(Math.abs(side.motion.pos.x - (sample.x + side.p.x * sample.cos)) < 1e-6);
  assert.ok(Math.abs(side.motion.pos.y - (sample.z + side.p.x * sample.sin)) < 1e-6);
  side.step({ steer: 0, gas: 0.5, brake: 0 });
  assertFiniteState(side, 'side contact next step');
  assert.ok(Math.abs(side.p.x - -0.451) < 0.05, 'next step keeps the contact offset: ' + side.p.x);

  // Rear-end contact moves the player along the track; the next step keeps p.x.
  const rear = makeRace({ width: 12, v0: 30, x0: 0.1, startS: 100, nitro: 0 });
  rear.p.v = 30;
  const ahead = { id: 5, s: 104, x: 0.3, v: 10, lat: 0, bump: 0, finish: 0, nitro: 0, lastPass: null };
  Physics.contact(rear, rear.p, ahead, STEP);
  assertFiniteState(rear, 'rear contact');
  assert.ok(rear.p.v < 30, 'shunt slows the player: ' + rear.p.v);
  assert.ok(rear.p.s < 100, 'player is moved back along the track: ' + rear.p.s);
  assert.equal(rear.motion.valid, true, 'motion state is resynced after the shunt');
  const rearSample = rear.map.at(rear.p.s, 0, 0, {});
  assert.ok(Math.abs(rear.motion.pos.x - (rearSample.x + rear.p.x * rearSample.cos)) < 1e-6);
  assert.ok(Math.abs(rear.motion.pos.y - (rearSample.z + rear.p.x * rearSample.sin)) < 1e-6);
  rear.step({ steer: 0, gas: 0.5, brake: 0 });
  assertFiniteState(rear, 'rear contact next step');
  assert.ok(Math.abs(rear.p.x - 0.1) < 0.05, 'no lateral jump after a rear-end hit: ' + rear.p.x);
  const limit = 12 - 1.15;
  assert.ok(Math.abs(side.p.x) <= limit && Math.abs(rival.x) <= limit);
  assert.ok(Math.abs(rear.p.x) <= limit && Math.abs(ahead.x) <= limit);
});

// ---------------------------------------------------------------- frame rates
test('frame-rate patterns run the same 100 Hz handling', () => {
  const plan = (i) => ({
    steer: Math.sin(i / 17) * 0.45,
    gas: i < 120 ? 1 : 0.5,
    brake: i >= 150 && i < 170 ? 0.8 : 0,
    keys: false,
    hand: i === 40 || (i > 60 && i < 70),
    boost: i > 90 && i < 130,
  });
  const TICKS = 220;
  const simulate = (frames) => {
    const clock = new Physics.FixedStep();
    const race = makeRace({ width: 80, curvature: 0.0006 });
    let tick = 0, steps = 0;
    for (const dt of frames) {
      const n = clock.advance(dt);
      steps += n;
      for (let k = 0; k < n && tick < TICKS; k++, tick++) {
        race.step(plan(tick));
        assertFiniteState(race, `frame pattern tick=${tick + 1}`);
      }
      if (tick >= TICKS) break;
    }
    return { state: stateOf(race), tick, steps, acc: clock.acc };
  };
  const framesAt = (fps, seconds) => new Array(Math.round(fps * seconds)).fill(1 / fps);
  const steady30 = simulate(framesAt(30, 4));
  const steady60 = simulate(framesAt(60, 4));
  const steady144 = simulate(framesAt(144, 4));
  const burst = [0.007, 0.033, 0.0167, 0.1, 0.021, 0.05, 0.008, 0.049, 0.012, 0.091, 0.03, 0.016, 0.044, 0.1, 0.006, 0.027, 0.038, 0.018, 0.072, 0.02];
  const irregularFrames = [];
  while (irregularFrames.length < 240) irregularFrames.push(...burst);
  const irregular = simulate(irregularFrames);
  assert.equal(steady30.tick, TICKS);
  assert.equal(steady60.tick, TICKS);
  assert.equal(steady144.tick, TICKS);
  assert.equal(irregular.tick, TICKS);
  assert.deepEqual(steady60.state, steady30.state, '60 FPS matches 30 FPS at the same tick');
  assert.deepEqual(steady144.state, steady30.state, '144 FPS matches 30 FPS at the same tick');
  assert.deepEqual(irregular.state, steady30.state, 'irregular frames match steady frames at the same tick');
  // The clock stays locked to 100 Hz: ten seconds of frames give 1000 steps.
  for (const [fps, expected] of [[30, 1000], [60, 1000], [144, 1000], [240, 1000], [25, 1000]]) {
    const clock = new Physics.FixedStep();
    let steps = 0;
    for (let i = 0; i < fps * 10; i++) steps += clock.advance(1 / fps);
    assert.ok(Math.abs(steps - expected) <= 1, `${fps} FPS: ${steps} steps in 10 s`);
    assert.ok(clock.acc >= 0 && clock.acc < STEP, `${fps} FPS: remainder stays under one step`);
  }
});

test('a car marked noDrift never slides in either drift style, and keeps its cornering grip', () => {
  for (const driftStyle of [0, 1]) {
    const slip = {};
    for (const noDrift of [false, true]) {
      const race = makeRace({ v0: 45, driftStyle, car: { noDrift } });
      let most = 0;
      for (let i = 0; i < 250; i++) { race.step({ ...IDLE, steer: 0.8, gas: 1, hand: i > 20 }); most = Math.max(most, Math.abs(race.p.slip)); }
      assertFiniteState(race, 'noDrift ' + noDrift);
      slip[noDrift] = most;
      if (noDrift) { assert.equal(race.drift, 0); assert.equal(race.slide.active, false); assert.ok(race.p.handPressure < 1e-6); }
    }
    assert.ok(slip.true < slip.false * 0.6, `style ${driftStyle}: ${slip.true} against ${slip.false}`);
  }
});
