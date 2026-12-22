/*! Slickvane · shared physics helpers and vehicle model
 *  Fixed 100 Hz simulation timing, input bitmask codec and the vehicle
 *  handling model. Loaded as a plain script in Play.html (window.MCPhysics),
 *  served to browser clients, and required by Server.cjs and Node tests.
 *  Client prediction and the host simulation run this same code at 100 Hz.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCPhysics = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /* Same result in every browser and in Node, so the server can replay a run exactly. Native sin, exp and atan differ in the last digit. */
var DM=(()=>{let s=r=>{let t=r*r;return r+r*t*(-.16666666666666632+t*(.00833333333332249+t*(-.0001984126982985795+t*(27557313707070068e-22+t*(-2.5050760253406863e-8+t*1.58969099521155e-10)))))},c=r=>{let t=r*r;return 1-t*.5+t*t*(.041666666666666602+t*(-.001388888888887411+t*(2480158728947673e-20+t*(-2.7557314351390663e-7+t*(2.087572321298175e-9-t*1.1359647557788195e-11)))))},f=(r,t)=>{let e=Math.round(r*.6366197723675814),i=r-e*1.5707963267341256-e*6.077100506506192e-11,n=(e+t)&3;return n===0?s(i):n===1?c(i):n===2?-s(i):-c(i)},a=r=>{if(r<0)return-a(-r);let t=0,e=r;r>=2.4375?(t=1.5707963267948966,e=-1/r):r>=1.1875?(t=.982793723247329,e=(r-1.5)/(1+1.5*r)):r>=.6875?(t=.7853981633974483,e=(r-1)/(r+1)):r>=.4375&&(t=.4636476090008061,e=(2*r-1)/(2+r));let i=e*e;return t+(e-e*i*(.3333333333333293+i*(-.19999999999876483+i*(.14285714272503466+i*(-.11111110405462356+i*(.09090887133436507+i*(-.0769187620504483+i*(.06661073137387531+i*(-.058335701337905735+i*(.049768779946159324+i*(-.036531572744216916+i*.016285820115365782)))))))))))},n=(r,t)=>t>0?a(r/t):t<0?r<0?a(r/t)-Math.PI:a(r/t)+Math.PI:r>0?Math.PI/2:r<0?-Math.PI/2:0;return{hypot:(r,t)=>Math.sqrt(r*r+t*t),sin:r=>f(r,0),cos:r=>f(r,1),tan:r=>f(r,0)/f(r,1),atan:a,atan2:n,asin:r=>n(r,Math.sqrt(1-r*r)),exp:r=>{if(!(r>-700))return r!==r?r:0;let t=Math.round(r*1.4426950408889634),e=r-t*.6931471803691238-t*1.9082149292705877e-10,i=1;for(let o=13;o>0;o--)i=1+i*e/o;return i*2**t}}})();

  // Fixed simulation step. Both the client prediction and Server.cjs use 0.01 s.
  var STEP = 1 / 100;
  var STEP_MS = 10;
  // The render loop never feeds more than 105 ms of time to the 100 Hz clock.
  var MAX_FRAME = 0.105;
  // Online play never catches up more than 260 ms of server clock in one frame.
  var MAX_CATCH_UP = 0.26;

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }
  function clamp01(value) {
    return value < 0 ? 0 : value > 1 ? 1 : value;
  }

  // Input bitmask codec. Layout matches Server.cjs (F6) and the game client (Yn/Th):
  //   bits  0..10  steer  (-1..1 -> 0..2046, bias 1023)
  //   bits 11..18  gas    (0..1  -> 0..255)
  //   bits 19..26  brake  (0..1  -> 0..255)
  //   bit  27      keys   (digital keyboard steering)
  //   bit  28      hand   (drift / handbrake)
  //   bit  29      boost  (ERS)
  //   bit  30      recover (reset car)
  function packInput(s) {
    s = s || {};
    var steer = Math.round(clamp(+s.steer || 0, -1, 1) * 1023) + 1023;
    var gas = Math.round(clamp(+s.gas || 0, 0, 1) * 255);
    var brake = Math.round(clamp(+s.brake || 0, 0, 1) * 255);
    return (
      (steer & 2047) |
      (gas << 11) |
      (brake << 19) |
      (s.keys ? 1 << 27 : 0) |
      (s.hand ? 1 << 28 : 0) |
      (s.boost ? 1 << 29 : 0) |
      (s.recover ? 1 << 30 : 0)
    );
  }

  function unpackInput(bits) {
    bits = bits >>> 0;
    return {
      steer: clamp(((bits & 2047) - 1023) / 1023, -1, 1),
      gas: ((bits >>> 11) & 255) / 255,
      brake: ((bits >>> 19) & 255) / 255,
      keys: !!(bits & (1 << 27)),
      hand: !!(bits & (1 << 28)),
      boost: !!(bits & (1 << 29)),
      recover: !!(bits & (1 << 30)),
    };
  }

  // Accumulates real frame time and yields whole fixed steps plus a remainder.
  // A long frame (tab switch, GC pause) is cut to maxFrame so the simulation
  // never jumps more than 10.5 steps at once.
  function FixedStep(options) {
    options = options || {};
    this.step = options.step || STEP;
    this.maxFrame = options.maxFrame == null ? MAX_FRAME : options.maxFrame;
    this.acc = 0;
  }

  FixedStep.prototype.reset = function () {
    this.acc = 0;
  };

  FixedStep.prototype.advance = function (dt) {
    if (!(dt > 0)) return 0;
    this.acc += Math.min(dt, this.maxFrame);
    var steps = Math.floor((this.acc + 1e-9) / this.step);
    this.acc -= steps * this.step;
    if (this.acc < 0) this.acc = 0;
    return steps;
  };

  // Online mode: the client knows how far its simulation sits behind the
  // server clock. Cap that lag, then return how many fixed steps to run.
  FixedStep.prototype.consume = function (available, maxCatchUp) {
    var limit = maxCatchUp == null ? MAX_CATCH_UP : maxCatchUp;
    this.acc = clamp(+available || 0, 0, limit);
    var steps = 0;
    while (this.acc + 1e-9 >= this.step) {
      this.acc -= this.step;
      steps++;
    }
    return steps;
  };

  FixedStep.prototype.alpha = function () {
    return clamp(this.acc / this.step, 0, 1);
  };

  // ---------------------------------------------------------------- vehicle model
  // Handling constants. Shared by the browser bundle (Play.html), the host
  // simulation (Server.cjs) and the tests, so every side runs the same tune.
  var TUNING = {
    mech: 15.2, aero: 0.0099, aeroMax: 42,
    frontStiff: 15, rearStiff: 17.5, frontShape: 1.5, rearShape: 1.42, relaxation: 0.38,
    frontSlide: 0.18, rearSlide: 0.28, loadSens: 0.5,
    brake: 0.74, brakeMax: 42, brakeBias: 0.052, brakeShare: 0.84,
    brakeIn: 15, brakeOut: 21, gasIn: 12, gasOut: 20, handIn: 4.1, handOut: 6.0,
    lift: 2.1, liftAero: 78e-5, awdFront: 0.32, traction: 0.72, rearTraction: 0.55,
    catch: 22, caster: 1, casterFade: 20, casterRate: 14,
    settle: 34, transfer: 0.105, transferMin: -0.1, transferMax: 0.13,
    weightFreq: 3.2, weightDamping: 0.8,
    driftSpinIn: 9.8, driftSpinOut: 6.2, driftSlipHighSpeed: 0.26, driftHandHighSpeed: 0.16,
    lockMax: 0.4, over: [0.062, 0.082, 0.105], overKeys: [0.052, 0.066, 0.078],
    turnIn: [19, 8.6], release: 26, reverse: 30,
    keysIn: [5.65, 3.0], keysBack: [16.5, 11], keyGain: [0.87, 1, 1.08],
    keyCentre: [0.55, 0.42], keyReverse: 19.5, keyCarry: 0.82, keyBuild: 1.1,
    steerHighSpeed: 0.4, yawDampSpeed: 0.95,
    pitch: 0.00125, pitchMin: -0.03, pitchMax: 0.064,
    roll: 0.0011, rollMax: 0.05,
    rollFreq: 2.2, rollDamping: 0.68, pitchFreq: 2.7, pitchDamping: 0.58,
    kerbShake: 0.95, kerbFreq: 0.9,
    wallScrape: 1.55, wallBounce: 0.13, wallImpactLat: 3.6,
    kerbIn: 1.5, verge: 0.62, kerbGrip: 0.91, vergeGrip: 0.7, vergeDrag: 4.5,
    wheel: 0.86, botGrip: 0.83, botBrake: 0.6, botTop: 68,
  };

  var FRONT_AXLE = 1.47;
  var REAR_AXLE = 1.25;
  var WHEELBASE = FRONT_AXLE + REAR_AXLE;
  // Static front axle load share. Tyre grip is load sensitive around this point.
  var STATIC_FRONT_SHARE = REAR_AXLE / WHEELBASE;
  var ZERO = { x: 0, y: 0 };

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }
  function damp(from, to, rate, dt) {
    return lerp(from, to, 1 - DM.exp(-rate * dt));
  }
  function wrap(value, period) {
    return ((value % period) + period) % period;
  }
  function wrapAngle(angle) {
    return DM.atan2(DM.sin(angle), DM.cos(angle));
  }
  function circleRemaining(r) {
    return Math.sqrt(Math.max(0, 1 - r * r));
  }
  function wrapGap(a, b, length) {
    return wrap(a - b + length / 2, length) - length / 2;
  }
  // Magic-formula tyre curve: normalised lateral force (-1..1) for a slip angle.
  // Optional retention keeps more force after the peak so a sliding tyre stays
  // progressive instead of losing grip sharply. Peak slip is unchanged.
  function tyreForce(slip, stiffness, shape, retention) {
    var angle = shape * DM.atan(stiffness * slip), force = DM.sin(angle);
    if (retention) {
      var post = clamp01((Math.abs(angle) - Math.PI / 2) / (Math.PI / 2));
      if (post > 0) force += (force < 0 ? -1 : 1) * Math.min(retention * post, 1 - Math.abs(force));
    }
    return force;
  }
  // Rolling + aero load base. Braking and cornering capacity scale with it.
  function R0(speed) {
    return TUNING.mech + Math.min(TUNING.aeroMax, TUNING.aero * speed * speed);
  }
  function brakeDecel(speed, mu) {
    return Math.min(TUNING.brakeMax, TUNING.brake * mu * R0(speed));
  }
  // Highest cornering speed that a lateral grip level e sustains on curvature k.
  function cornerSpeed(curvature, grip) {
    curvature = Math.max(1e-4, Math.abs(curvature));
    var net = curvature - grip * TUNING.aero;
    return Math.sqrt(Math.min(net > 0 ? (grip * TUNING.mech) / net : 1 / 0, (grip * (TUNING.mech + TUNING.aeroMax)) / curvature));
  }
  function kerbFactor(track, s) {
    var k = 0;
    for (var i = -24; i <= 24; i += 12) k = Math.max(k, Math.abs(track.k(s + i)));
    return clamp((k - 0.0045) / 0.0025, 0, 1);
  }
  function surfaceAt(track, x) {
    var edge = Math.abs(x) + TUNING.wheel - track.width;
    return edge < -TUNING.kerbIn ? 0 : edge < -TUNING.verge ? 1 : 2;
  }

  // Minimal 2D vector matching the operations used by the handling model.
  function Vec2(x, y) {
    this.x = x || 0;
    this.y = y || 0;
  }
  Vec2.prototype.set = function (x, y) {
    this.x = x;
    this.y = y;
    return this;
  };
  Vec2.prototype.copy = function (v) {
    this.x = v.x;
    this.y = v.y;
    return this;
  };
  Vec2.prototype.addScaledVector = function (v, s) {
    this.x += v.x * s;
    this.y += v.y * s;
    return this;
  };
  Vec2.prototype.multiplyScalar = function (s) {
    this.x *= s;
    this.y *= s;
    return this;
  };
  Vec2.prototype.rotateAround = function (center, angle) {
    var dx = this.x - center.x, dy = this.y - center.y;
    var c = DM.cos(angle), s = DM.sin(angle);
    this.x = center.x + c * dx - s * dy;
    this.y = center.y + s * dx + c * dy;
    return this;
  };
  Vec2.prototype.dot = function (v) {
    return this.x * v.x + this.y * v.y;
  };
  Vec2.prototype.cross = function (v) {
    return this.x * v.y - this.y * v.x;
  };
  Vec2.prototype.lengthSq = function () {
    return this.x * this.x + this.y * this.y;
  };
  Vec2.prototype.length = function () {
    return Math.sqrt(this.x * this.x + this.y * this.y);
  };
  Vec2.prototype.setLength = function (length) {
    var scale = length / (Math.sqrt(this.x * this.x + this.y * this.y) || 1);
    this.x *= scale;
    this.y *= scale;
    return this;
  };
  Vec2.prototype.normalize = function () {
    return this.setLength(1);
  };
  Vec2.prototype.lerp = function (v, alpha) {
    this.x += (v.x - this.x) * alpha;
    this.y += (v.y - this.y) * alpha;
    return this;
  };

  // Bicycle-model chassis motion in track coordinates. All tyre, load and
  // yaw calculations run once per fixed 100 Hz step.
  function Motion(p) {
    this.p = p;
    this.forward = p.forward = new Vec2();
    this.velocity = p.velocity = new Vec2();
    this.pos = p.pos = new Vec2();
    this.tangent = new Vec2();
    this.right = new Vec2();
    this.target = new Vec2();
    this.first = {};
    this.last = {};
    this.reset();
  }

  Motion.prototype.reset = function () {
    this.valid = false;
    this.yawSpeed = 0;
    this.front = this.rear = this.p.use = this.intent = this.p.rearSpin = this.p.slideArm = this.p.counterLock = 0;
    this.p.rollVel = this.p.pitchVel = this.p.weightVel = 0;
  };

  Motion.prototype.project = function (track) {
    var t = this.p, i = track.at(t.s, 0, 0, this.first);
    this.tangent.set(i.sin, -i.cos);
    this.right.set(i.cos, i.sin);
    this.pos.set(i.x, i.z).addScaledVector(this.right, t.x);
    if (!this.valid) {
      this.forward.copy(this.tangent).rotateAround(ZERO, t.yaw - t.slip);
      this.velocity.copy(this.tangent).multiplyScalar(t.v).addScaledVector(this.right, t.lat);
      this.valid = true;
    }
  };

  // Longitudinal tyre model: load transfer, brake split, traction and
  // combined-slip limits per axle for the current drive and brake request.
  Motion.prototype.pedals = function (car, mu, drive, brake, handPressure, dt, steer) {
    var p = this.p, base = R0(p.v), grip = mu * base;
    var frontShare = clamp(REAR_AXLE / WHEELBASE + (p.weight || 0) - 0.012, 0.3, 0.66);
    var rearShare = 1 - frontShare;
    // Load-sensitive axles: the more loaded axle loses a little grip and the
    // unloaded axle gains a little, centred on the static weight split.
    var frontCap = frontShare * grip * (1 - TUNING.loadSens * (frontShare - STATIC_FRONT_SHARE));
    var rearCap = rearShare * grip * (1 - TUNING.loadSens * (rearShare - (1 - STATIC_FRONT_SHARE)));
    var use = p.use, awd = car.drive === "AWD", awdFront = awd ? TUNING.awdFront : 0;
    var longRequest = drive - brake;
    var intent = Math.max(Math.abs(steer), Math.abs(p.steer));
    this.intent = damp(this.intent, intent, intent > this.intent ? 13 : 17, dt);
    var share = clamp01(Math.max(use * 0.86, this.intent * 0.57 + use * 0.57));
    var brakeUse = TUNING.brakeShare * share;
    var brakeRequest = Math.min(Math.max(0, -longRequest), grip * circleRemaining(brakeUse));
    var bias = TUNING.brakeBias - 0.074 * share;
    var frontBrake = Math.min(frontCap * Math.min(0.991, circleRemaining(share * 0.85)), brakeRequest * (frontShare + bias));
    var rearBrake = Math.min(rearCap * Math.min(0.991, circleRemaining(share * 0.744)), brakeRequest - frontBrake);
    p.brakingForce = frontBrake + rearBrake;
    var throttleRequest = Math.max(0, longRequest);
    var hand = handPressure * handPressure * (3 - 2 * handPressure);
    var frontDrive = Math.min(throttleRequest * awdFront, frontCap * circleRemaining(use * TUNING.traction));
    var rearDrive = Math.min(throttleRequest * (1 - awdFront), rearCap * circleRemaining(use * (awd ? TUNING.traction : TUNING.rearTraction)));
    var rearLock = Math.min(rearCap * 0.99, rearBrake + Math.min(7.8, rearCap * 0.73) * handPressure);
    var fxF = frontDrive - frontBrake;
    var rearNet = rearDrive * (1 - hand) * (1 - 0.155 * p.rearSpin) - rearLock;
    this.fxF = fxF;
    this.limitF = frontCap * circleRemaining(fxF / frontCap);
    this.limitR = rearCap * circleRemaining(rearNet / rearCap) *
      (1 - hand * (0.455 + 0.126 * car.drift)) *
      (1 - (1 - hand) * p.rearSpin * (0.208 + 0.12 * car.drift));
    var total = fxF + rearNet;
    // Spring-damper load transfer: dives under braking, squats under power
    // and settles instead of snapping between the two.
    var weightTarget = clamp(-total * TUNING.transfer / base, TUNING.transferMin, TUNING.transferMax);
    var weightW = 2 * Math.PI * TUNING.weightFreq, weightV = p.weightVel || 0;
    weightV += (weightW * weightW * (weightTarget - (p.weight || 0)) - 2 * TUNING.weightDamping * weightW * weightV) * dt;
    var weightNext = (p.weight || 0) + weightV * dt;
    if (weightNext < TUNING.transferMin) { weightNext = TUNING.transferMin; weightV = Math.max(0, weightV); }
    if (weightNext > TUNING.transferMax) { weightNext = TUNING.transferMax; weightV = Math.min(0, weightV); }
    p.weight = weightNext;
    p.weightVel = weightV;
    return total;
  };

  // Lateral tyre model: slip angles, relaxed tyre forces, yaw balance and
  // speed scrub. Drift mode hands slip control to the Slide state machine.
  Motion.prototype.steer = function (track, car, wheelAngle, mu, handPressure, dt, slide) {
    var p = this.p, vel = this.velocity, fwd = this.forward, right = this.right;
    var speed = Math.abs(p.v), dir = p.v < 0 ? -1 : 1;
    var longSpeed = vel.dot(fwd), latSpeed = fwd.cross(vel), yawRate = this.yawSpeed;
    var grip = mu * R0(speed);
    if (slide && slide.live && dir > 0 && speed > 6) {
      var out = slide.step(p, car, track.id === 1, grip, speed, handPressure, yawRate, dt);
      this.yawSpeed = out.yaw;
      if (vel.lengthSq() < 0.001) vel.copy(fwd);
      vel.setLength(Math.max(0.01, speed - out.scrub * dt)).rotateAround(ZERO, out.rate * dt);
      fwd.copy(vel).normalize().rotateAround(ZERO, -out.slip);
      p.v = vel.length();
      p.sideSpeed = fwd.cross(vel);
      p.slip = p.tireAngle = out.slip;
      p.tireRear = -DM.atan2(p.sideSpeed - REAR_AXLE * out.yaw, Math.max(7.8, vel.dot(fwd)));
      p.wheelAngle = clamp(wheelAngle * (1 - 0.64 * slide.strength) + out.slip * 0.84, -0.505, 0.505);
      p.tireFront = p.wheelAngle - DM.atan2(p.sideSpeed + FRONT_AXLE * out.yaw, Math.max(7.8, vel.dot(fwd)));
      p.load = out.rate * speed / grip;
      p.use = damp(p.use, clamp01(Math.abs(p.load) * 0.86 + slide.strength * 0.07), 17, dt);
      p.scrub = slide.strength;
      this.front = tyreForce(p.tireFront, TUNING.frontStiff, TUNING.frontShape, TUNING.frontSlide);
      this.rear = tyreForce(p.tireRear, TUNING.rearStiff, TUNING.rearShape, TUNING.rearSlide);
      this.advance(track, dt);
      return;
    }
    var refSpeed = Math.max(7.8, Math.abs(longSpeed));
    var lowBlend = dir < 0 ? 0 : clamp01((speed - 6) / 6);
    var blend = lowBlend * lowBlend * (3 - 2 * lowBlend);
    var steerAxle = DM.atan(DM.tan(wheelAngle) * REAR_AXLE / WHEELBASE);
    var kinYaw = dir * speed * DM.sin(steerAxle) / REAR_AXLE;
    var frontSlip = wheelAngle * dir - DM.atan2(latSpeed + FRONT_AXLE * yawRate, refSpeed);
    var rearSlip = -DM.atan2(latSpeed - REAR_AXLE * yawRate, refSpeed);
    var relax = 1 - DM.exp(-dt * refSpeed / TUNING.relaxation);
    this.front += (tyreForce(frontSlip, TUNING.frontStiff, TUNING.frontShape, TUNING.frontSlide) - this.front) * relax;
    this.rear += (tyreForce(rearSlip, TUNING.rearStiff, TUNING.rearShape, TUNING.rearSlide) - this.rear) * relax;
    var demand = clamp01(Math.abs(kinYaw) * speed / grip);
    p.use = damp(p.use, (1 - blend) * demand + blend * Math.max(Math.abs(this.front), Math.abs(this.rear)), 28, dt);
    var slideBlend = clamp01((Math.abs(p.slip) - 0.063) / 0.16) * clamp01(p.slideArm * 6 + p.rearSpin);
    var slideAmt = slideBlend * slideBlend * (3 - 2 * slideBlend) * (0.04 + 0.96 * clamp01((speed - 33) / 27));
    var frontLat = this.limitF * this.front * DM.cos(wheelAngle) * (1 - 0.45 * slideAmt) + this.fxF * DM.sin(wheelAngle);
    var rearLat = this.limitR * this.rear * (1 - 0.36 * slideAmt);
    var inertia = 1.36 / car.turn;
    var yawMoment = (frontLat * FRONT_AXLE - rearLat * REAR_AXLE) / inertia;
    var bodySlip = DM.atan2(latSpeed, refSpeed);
    var catchAmt = clamp01((Math.abs(bodySlip) - 0.054) / 0.249);
    var spinAmt = clamp01((Math.abs(bodySlip) - 0.29) / 0.17);
    var assistRelease = clamp01(handPressure + p.rearSpin * 0.68 * (1 - handPressure));
    var counter = clamp01(wheelAngle * bodySlip * 64) * clamp01((Math.abs(bodySlip) - 0.05) * 12);
    yawMoment += bodySlip * catchAmt * (14 + TUNING.catch * (1 - assistRelease) + 56 * spinAmt + 24 * counter);
    if (track.id === 1) {
      var snow = clamp01((Math.abs(bodySlip) - 0.052) / 0.13);
      yawMoment += snow * (bodySlip * 19 - yawRate * 4.8) * (1 - 0.55 * handPressure);
    }
    // Extra yaw damping at speed keeps high-speed steering calm and stable.
    var speedDamp = TUNING.yawDampSpeed * clamp01((speed - 30) / 50) * (1 - 0.55 * assistRelease);
    yawMoment -= yawRate * (1.17 + catchAmt * 2.62 + spinAmt * 4.3 + speedDamp);
    yawMoment -= (yawRate - (frontLat + rearLat) / Math.max(12, speed)) * TUNING.settle * clamp01(speed / 45) * (1 - assistRelease);
    var yawLimit = Math.min(1.89, grip / Math.max(9, speed) * (1.2 + assistRelease * 0.45));
    var nextYaw = clamp(yawRate + dt * yawMoment, -yawLimit, yawLimit);
    this.yawSpeed = speed < 0.01 ? 0 : damp(yawRate, kinYaw, 29, dt) * (1 - blend) + nextYaw * blend;
    var totalLat = frontLat + rearLat;
    if (vel.lengthSq() < 0.001 || longSpeed * dir < 0) vel.copy(fwd).multiplyScalar(dir);
    vel.setLength(speed);
    var scrub = (Math.abs(frontLat * frontSlip) + Math.abs(rearLat * rearSlip)) * 0.44 * blend;
    var newSpeed = Math.max(0, speed - scrub * dt);
    vel.x -= fwd.y * totalLat * dt * blend;
    vel.y += fwd.x * totalLat * dt * blend;
    fwd.rotateAround(ZERO, this.yawSpeed * dt).normalize();
    if (blend < 1) {
      this.target.copy(fwd).rotateAround(ZERO, steerAxle).multiplyScalar(dir * speed);
      vel.lerp(this.target, (1 - blend) * (1 - DM.exp(-dt * 21)));
    }
    vel.setLength(newSpeed);
    p.v = newSpeed * dir;
    p.sideSpeed = fwd.cross(vel);
    p.slip = dir < 0 || newSpeed < 0.05 ? 0 : DM.atan2(p.sideSpeed, vel.dot(fwd));
    p.tireAngle = p.slip;
    p.tireFront = frontSlip;
    p.tireRear = rearSlip;
    p.load = (totalLat * blend + kinYaw * speed * (1 - blend)) / Math.max(1, grip);
    p.scrub = blend * clamp01((Math.max(Math.abs(frontSlip), Math.abs(rearSlip)) - 0.06) * 4.6);
    this.advance(track, dt);
  };

  // Integrates velocity and maps the car back onto the track centreline.
  Motion.prototype.advance = function (track, dt) {
    var p = this.p, vel = this.velocity, fwd = this.forward, tan = this.tangent, right = this.right;
    this.pos.addScaledVector(vel, dt);
    var s = p.s, nextS = s + vel.dot(tan) * dt / Math.max(0.72, 1 - (this.first.k || 0) * p.x);
    for (var h = 0; h < 2; h++) {
      var sample = track.at(nextS, 0, 0, this.last), dx = this.pos.x - sample.x, dz = this.pos.y - sample.z;
      tan.set(sample.sin, -sample.cos);
      right.set(sample.cos, sample.sin);
      p.x = dx * right.x + dz * right.y;
      if (!h) nextS += (dx * tan.x + dz * tan.y) / Math.max(0.72, 1 - sample.k * p.x);
    }
    p.s = Math.max(-11, nextS);
    if (p.s <= -11) {
      p.v = Math.max(p.v, 0);
      vel.set(0, 0);
    }
    p.lat = vel.dot(right);
    p.yaw = wrapAngle(DM.atan2(tan.cross(fwd), tan.dot(fwd)) + p.slip);
    return p.s - s;
  };

  // Drift state machine for the tap-to-drift ("Nitro") style. The manual
  // handbrake style is driven directly by hand pressure in updatePlayer.
  function Slide() {
    this.reset();
  }
  Slide.prototype.reset = function () {
    this.held = this.tap = this.active = this.live = this.boostKey = this.fresh = false;
    this.side = this.age = this.loose = this.arm = this.release = this.burst = this.ramp = 0;
    this.rate = this.lockout = this.press = this.strength = 0;
  };
  Slide.prototype.cancel = function () {
    var held = this.held, boostKey = this.boostKey;
    this.reset();
    this.held = held;
    this.boostKey = boostKey;
    this.lockout = 0.23;
  };
  Slide.prototype.input = function (p, input, dt) {
    var hand = !!input.hand, boost = !!input.boost;
    var down = hand && !this.held, up = !hand && this.held, boostDown = boost && !this.boostKey;
    this.held = hand;
    this.boostKey = boost;
    this.lockout = Math.max(0, this.lockout - dt);
    this.burst = Math.max(0, this.burst - dt);
    if (p.v < 7.5 || p.bump > 0) {
      this.cancel();
      return;
    }
    var steer = input.steer || 0, steering = Math.abs(steer) > 0.115;
    var retap = down && this.active && this.tap;
    if (down && !retap) {
      this.press = 0;
      if (this.lockout <= 0 && p.v >= 10.5) this.arm = 0.29;
    }
    if (hand) this.press += dt;
    if (this.arm > 0 && steering && p.v >= 10.5 && !this.active && !this.lockout) {
      this.active = this.live = true;
      this.side = Math.sign(steer);
      this.tap = !hand;
      this.arm = this.loose = this.age = this.release = this.burst = 0;
      this.rate = 0;
      this.fresh = true;
    }
    this.arm = Math.max(0, this.arm - dt);
    if (this.active) {
      this.age += dt;
      this.loose = steering ? 0 : this.loose + dt;
      var counter = this.tap && steering && steer * this.side < 0;
      if (steering && !counter && !up && !boostDown && !retap) this.side = Math.sign(steer);
      if (up && this.press < 0.235) this.tap = true;
      var looseOut = this.tap ? this.loose > 0.147 && this.age > 0.32 : this.loose > 0.48;
      if (boostDown || retap || counter || (up && !this.tap) || looseOut || p.v < 9.25) {
        if (boostDown && p.nitro > 0.02) this.burst = 0.54;
        this.active = this.tap = false;
        this.release = 0;
        this.arm = 0;
      }
    }
    if (!this.active && this.live) this.release += dt;
    var ramp = clamp01(this.age / 0.325);
    this.ramp = this.active ? ramp * ramp * (3 - 2 * ramp) : 0;
    if (this.live && !this.active && this.release > 0.08 && Math.abs(p.slip) < 0.009) {
      this.live = false;
      this.strength = 0;
      this.side = 0;
    }
  };
  Slide.prototype.step = function (p, car, snow, grip, speed, handPressure, yawRate, dt) {
    if (this.fresh) {
      this.rate = clamp(yawRate, -1.25, 1.25);
      this.fresh = false;
    }
    var steer = clamp(p.steer * 1.13, -1, 1), steerAbs = Math.abs(steer);
    var speedFactor = clamp01((speed - 7.5) / 11);
    var throttleFactor = clamp01(1 - (p.pedal || 0) * 0.21);
    var looseFactor = 1 - clamp01(this.loose / 0.48) * 0.59;
    var surface = snow ? 0.71 : 1;
    var targetAngle = (0.297 + 0.174 * steerAbs + 0.038 * (p.throttle || 0)) * (0.89 + 0.11 * car.drift) * surface;
    // Cap the drift angle at very high speed so the car stays controllable.
    targetAngle *= 1 - TUNING.driftSlipHighSpeed * clamp01((speed - 50) / 40);
    var targetSlip = -this.side * targetAngle * speedFactor * this.ramp * looseFactor;
    var bursting = this.burst > 0;
    var slipRate = grip * (this.active ? 1.83 : bursting ? 3.65 : 2.37);
    var slip = p.slip + clamp(damp(p.slip, targetSlip, this.active ? 11.2 : bursting ? 28 : 16, dt) - p.slip, -slipRate, slipRate);
    this.strength = clamp01(Math.abs(slip) * 2.3);
    var speedLimit = Math.min(1.48, grip / Math.max(10, speed));
    var angleBias = speed > 0 ? (snow ? -0.047 : 0.127 * clamp01((48 - speed) / 18)) : 0;
    var rateGain = lerp(0.95, 1.163 + angleBias - 0.211 * clamp01((speed - 45) / 28), this.strength) * (0.92 + 0.08 * car.turn);
    var counter = !this.active && steer * this.side < 0;
    var steerRate = (counter ? steer * lerp(0.053, 1, clamp01((this.release - 0.18) / 0.17)) : steer) * Math.min(1.62, speedLimit * rateGain) * throttleFactor;
    var highSpeedFactor = clamp01((48 - speed) / 13) * (snow ? 0.19 : 1);
    var trackRate = this.active ? 10.4 - (this.loose > 0 ? 6.8 * highSpeedFactor : 0) : 14 - (counter ? 7.8 * highSpeedFactor : 0);
    this.rate = damp(this.rate, steerRate, trackRate, dt);
    var yaw = this.rate - (slip - p.slip) / dt;
    var scrub = this.strength * (0.59 + Math.max(0, speed - 19) * (0.084 + 0.035 * steerAbs) + (1 - (p.throttle || 0)) * clamp01((speed - 11) / 16) * 5.6);
    return { slip: slip, rate: this.rate, yaw: yaw, scrub: scrub };
  };
  function stopSlide(race, award) {
    var p = race.p;
    if (award && race.chain >= 9 && p.v > 9 && p.off !== 2 && p.bump <= 0) {
      race.longest = Math.max(race.longest || 0, race.chain);
      var reward = Math.round(race.chain * (1 + Math.min(race.link, 4) * 0.25) * 8);
      var quality = clamp01(race.driftQuality / Math.max(1, race.chain));
      var charge = clamp(0.035 + race.chain * 0.0012 + quality * 0.02 + race.link * 0.008, 0.04, 0.13);
      var percent = Math.round(100 * (clamp01(p.nitro + charge) - p.nitro));
      race.bank = (race.bank || 0) + reward;
      p.nitro = clamp01(p.nitro + charge);
      p.kick = 0.34 + quality * 0.2 + Math.min(0.26, race.chain * 0.0045);
      p.kickFull = p.kick;
      p.kickWait = 1.55;
      if (race.msg) race.msg("DRIFT  +" + reward, percent ? "Exit boost  \xB7  ERS +" + percent + "%" : "Exit boost  \xB7  ERS full", 1.65);
      if (race.emit) race.emit("gate");
    }
    if (!award) {
      p.kick = p.kickWait = p.exitBoost = 0;
      if (race.slide && race.slide.cancel) race.slide.cancel();
    }
    race.driftQuality = 0;
    race.chain = 0;
    race.slideTime = 0;
    race.link = 0;
    race.side = 0;
    race.streak = 0;
  }

  // Per-tick player update: inputs, power, brakes, steering, drift scoring,
  // suspension body motion, wall contact, gearing. dt is always STEP (0.01 s).
  function updatePlayer(race, input, dt) {
    var map = race.map, p = race.p, car = race.car, tune = race.tune, A = TUNING;
    race.motion.project(map);
    var speed = Math.abs(p.v), autoDrift = race.set.driftStyle !== 1, slide = race.slide;
    if (autoDrift && !car.noDrift) slide.input(p, input, dt);
    else if (slide.live || slide.held || slide.burst) slide.reset();
    var handHeld = !car.noDrift && (autoDrift ? slide.active : !!input.hand && speed > 5 && p.v > 0);
    var handTarget = autoDrift ? 0.165 + (1 - slide.ramp) * 0.255 : (map.id === 1 ? 0.758 : 0.94) * (1 - A.driftHandHighSpeed * clamp01((speed - 55) / 35));
    p.handPressure = damp(p.handPressure || 0, handHeld ? handTarget : 0, handHeld ? A.handIn : autoDrift ? 13 : A.handOut, dt);
    var pedal = p.pedal = damp(p.pedal || 0, input.brake || 0, input.brake ? A.brakeIn : A.brakeOut, dt);
    var throttle = p.throttle = damp(p.throttle || 0, (input.gas || 0) * (1 - pedal), input.gas && !input.brake ? A.gasIn : A.gasOut, dt);
    var dir = p.v < 0 ? -1 : 1, reversing = dir < 0, speedNorm = clamp(speed / 40, 0, 1);
    var tuneGrip = tune === 1 ? 1.07 : tune === 2 ? 0.94 : 1;
    var surface = p.off = surfaceAt(map, p.x);
    p.kerb = surface === 1 ? kerbFactor(map, p.s) : 0;
    var grip = map.grip * car.grip * tuneGrip * (surface === 2 ? A.vergeGrip : 1 - p.kerb * (1 - A.kerbGrip));
    var top = car.top * (tune === 2 ? 1.08 : tune === 1 ? 0.96 : 1);
    if (car.infiniteBoost) p.nitro = 1;
    if (p.nitro < 0.003) p.depleted = true;
    if (p.nitro > 0.065 || !input.boost) p.depleted = false;
    var boosting = (!!input.boost || slide.burst > 0) && !p.depleted && p.nitro > 0.002 && speed > 7 && pedal < 0.04 && !handHeld && !reversing;
    p.boost = damp(p.boost, +boosting, boosting ? 9 : 5, dt);
    if (boosting && !race.boosted) race.emit("nitro");
    race.boosted = +boosting;
    var draftTarget = 0;
    for (var i = 0; i < race.all.length; i++) {
      var other = race.all[i];
      if (other !== p && !other.remote) {
        var gap = wrapGap(other.s, p.s, map.length);
        if (gap > 4.6 && gap < 29 && Math.abs(other.x - p.x) < 1.6 && p.v > 20) draftTarget = Math.max(draftTarget, clamp01((29 - gap) / 14));
      }
    }
    p.draft = damp(p.draft, draftTarget, 4, dt);
    p.nitro = car.infiniteBoost ? 1 : clamp01(p.nitro + dt * (boosting ? -0.25 / (car.capacity || 1) : 0.016 * speedNorm + p.draft * 0.071 + pedal * 0.118 * speedNorm));
    if (input.brake > 0.25 && speed < 0.32 && pedal > 0.25 && throttle < 0.055 && !input.gas) p.reverseWait += dt;
    else if (!input.brake || pedal < 0.1 || throttle > 0.055 || input.gas) p.reverseWait = 0;
    var shiftCut = clamp01((p.shiftWait || 0) * 8);
    p.shiftWait = Math.max(0, (p.shiftWait || 0) - dt);
    var drive = (1 - shiftCut * 0.5) * car.pull * (tune === 1 ? 1.04 : tune === 2 ? 0.96 : 1) * throttle * (1 - 0.14 * clamp01(speed / 70));
    if (speed < 18) drive *= Math.min(1, grip * 1.22);
    if (surface === 2 && speed > 12) drive *= 0.8;
    var drag = 0.45 + speed * 0.013 + speed * speed * (car.pull * 0.86 - 1.55) / (top * top);
    var lift = (clamp01(speed / 13) * A.lift + speed * speed * A.liftAero) * (1 - throttle);
    var reverseMode = reversing || p.reverseWait >= 0.26;
    var exitBoostOn = throttle > 0.21 && pedal < 0.1 && !handHeld && !reversing;
    if (!exitBoostOn && p.kickWait > 0) p.kickWait = Math.max(0, p.kickWait - dt);
    else {
      p.kickWait = 0;
      p.kick = Math.max(0, p.kick - dt);
    }
    p.exitBoost = exitBoostOn ? clamp01(p.kick * 3.4) * throttle * clamp01(1 - Math.abs(p.slip) * 4) * (1 - pedal) : 0;
    var driveForce = reverseMode ? 0 : drive + p.boost * 10 * (1 - pedal) + p.draft * 1.2 + p.exitBoost * 4.8;
    var brakeForce = reverseMode ? 0 : pedal * brakeDecel(speed, grip) + (1 - pedal) * lift;
    var steerInput = clamp(input.steer || 0, -1, 1);
    var armSpeed = clamp01((speed - 7) / 10) * clamp01((102 - speed) / 44);
    var slideArming = handHeld && Math.abs(steerInput) > 0.08 && speed > 10 && !reversing;
    p.slideArm = slideArming ? 0.87 : Math.max(0, p.slideArm - dt);
    var slideSlip = clamp01((Math.abs(p.slip) - 0.036) / 0.089);
    var countersteer = steerInput * p.slip > 0.02;
    var powerSlide = countersteer ? 0 : throttle * clamp01(Math.abs(p.steer) * 2.1) * slideSlip;
    var handSpin = slideArming ? clamp01((p.handPressure - 0.155) * 2.12) : 0;
    var rearSpinTarget = autoDrift ? slide.ramp * 0.77 : (map.id === 1 ? 0.76 : 1) * armSpeed * Math.max(handSpin, p.slideArm > 0 ? powerSlide * 0.83 : 0);
    p.rearSpin = damp(p.rearSpin, rearSpinTarget, rearSpinTarget > p.rearSpin ? A.driftSpinIn : countersteer ? 11.2 : steerInput && input.gas ? 3.47 : A.driftSpinOut, dt);
    var netForce = race.motion.pedals(car, grip, driveForce, brakeForce, p.handPressure, dt, steerInput);
    var extraDrag = (reverseMode ? lift + throttle * 18 : 0) + (surface === 2 ? A.vergeDrag * clamp01(speed / 20) : 0);
    var road = race.roadSample || (race.roadSample = {});
    var accel = (reverseMode ? (throttle > 0.01 ? 0 : -pedal * 5.9) : netForce) - 9.81 * map.at(p.s, 0, 0, road).slope;
    var nextSpeed = p.v + accel * dt;
    var slipDrag = Math.abs(p.slip) * (8.8 - 4.2 * p.rearSpin) * clamp01((speed - 6) / 6);
    nextSpeed = Math.sign(nextSpeed) * Math.max(0, Math.abs(nextSpeed) - (drag + extraDrag + slipDrag) * dt);
    if (throttle < 0.01 && pedal < 0.01 && speed < 0.5) nextSpeed = 0;
    if (p.v >= 0 && nextSpeed < 0 && p.reverseWait < 0.26) nextSpeed = 0;
    if (reversing && nextSpeed > 0) nextSpeed = 0;
    p.v = clamp(nextSpeed, -13.5, top + (car.infiniteBoost ? 34 : 13));
    p.brake = pedal > 0.08 || handHeld ? 1 : 0;
    var longAccel = (p.v - dir * speed) / dt;
    var steerTarget = steerInput, assist = race.set.assist, speedFactor = clamp01(speed / 80);
    if (steerTarget) p.digital = !!input.keys;
    var centreGain = 0.62;
    if (p.digital) {
      var keySpeed = clamp01((speed - 10) / 64);
      var backRate = lerp(A.keysBack[0], A.keysBack[1], keySpeed);
      centreGain = lerp(A.keyCentre[0], A.keyCentre[1], keySpeed);
      var remaining = dt;
      if (!steerTarget) {
        p.steer = damp(p.steer, 0, backRate, dt);
        if (Math.abs(p.steer) < 0.002) p.steer = 0;
        p.keyCarry = 0;
        if (!p.steer) p.digital = false;
      } else {
        if (p.steer * steerTarget < 0) {
          p.keyCarry = Math.max(p.keyCarry || 0, clamp01((Math.abs(p.steer) - 0.42) / 0.58) * A.keyCarry);
          var reverseRate = A.keyReverse;
          var reverseTime = Math.min(dt, Math.abs(p.steer) / reverseRate);
          p.steer = reverseTime < dt ? 0 : p.steer + steerTarget * reverseRate * reverseTime;
          remaining -= reverseTime;
        }
        if (remaining > 0) {
          var keyGap = Math.abs(steerTarget - p.steer);
          var keyRate = lerp(A.keysIn[0], A.keysIn[1], keySpeed) * A.keyGain[assist] * (1 + (p.keyCarry || 0) + A.keyBuild * p.steer * p.steer);
          var keyStep = Math.min(keyRate * remaining, keyGap * (1 - DM.exp(-5 * keyRate * remaining)));
          p.steer += Math.sign(steerTarget - p.steer) * keyStep;
          p.keyCarry = (p.keyCarry || 0) * DM.exp(-remaining * 13);
        }
      }
    } else {
      p.steer = damp(p.steer, steerTarget, p.steer * steerTarget < 0 ? A.reverse : steerTarget ? lerp(A.turnIn[0], A.turnIn[1], speedFactor) : A.release, dt);
      p.keyCarry = 0;
    }
    var overLimit = (p.digital ? A.overKeys : A.over)[assist];
    var maxSteer = Math.min(A.lockMax, overLimit + 2.72 * grip * (A.mech + Math.min(A.aeroMax, A.aero * speed * speed)) / (speed * speed + 70));
    // Fade steering lock with speed so high-speed inputs are less twitchy.
    maxSteer *= 1 - A.steerHighSpeed * clamp01((speed - 32) / 56);
    var steerCurve = p.steer * (centreGain + (1 - centreGain) * Math.abs(p.steer));
    p.loose = damp(p.loose || 0, clamp01(1 - Math.abs(steerTarget) * A.casterFade), A.casterRate, dt);
    var handSlide = autoDrift ? 0 : clamp01(p.slideArm * 5 + Math.max(0, p.rearSpin - 0.075));
    var counterBase = handSlide * clamp01((Math.abs(p.slip) - 0.033) / 0.068);
    var counterDir = clamp01(steerTarget * Math.sign(p.slip) * 3.3);
    var counterGain = clamp01((1 - Math.abs(steerTarget)) * 0.94 + counterDir);
    var highSpeedFactor = clamp01((speed - 31) / 23);
    p.counterLock = damp(p.counterLock, counterBase * counterGain * (0.516 + 0.484 * highSpeedFactor), counterGain > 0 ? 15 + 10 * highSpeedFactor : 13, dt);
    var casterInput = Math.max((1 - p.handPressure) * p.loose, p.counterLock * (1 - 0.26 * p.handPressure));
    var casterSteer = reversing ? 0 : casterInput * A.caster * clamp(p.slip, -A.lockMax, A.lockMax) * clamp01((speed - 8) / 7);
    var wheelAngle = steerCurve * maxSteer * car.turn + casterSteer;
    p.wheelAngle = handSlide ? clamp(wheelAngle, -0.524, 0.524) : wheelAngle;
    race.motion.steer(map, car, p.wheelAngle, grip, p.handPressure, dt, slide);
    var driftDir = -Math.sign(p.slip);
    if (!car.noDrift && (!autoDrift || slide.live) && Math.abs(p.slip) > 0.085 && Math.abs(p.tireRear) > 0.079 && p.v > 10 && !p.bump && p.off !== 2 && Math.abs(p.slip) < 0.72) {
      if (race.side && race.side !== driftDir && race.chain > 5) race.link++;
      race.side = driftDir;
      race.drift += speed * dt;
      race.chain += speed * dt;
      race.streak = autoDrift ? 0.105 : 0.238;
      var quality = clamp01(1 - Math.abs(Math.abs(p.slip) - (autoDrift ? 0.418 : 0.22)) * (autoDrift ? 2.35 : 3.2));
      race.driftQuality += speed * dt * quality;
      p.nitro = clamp01(p.nitro + dt * (autoDrift ? 0.064 + 0.076 * quality : 0.042));
    } else if (race.chain > 0) {
      race.streak -= dt;
      if (race.streak <= 0 && (!handHeld || p.v < 10)) stopSlide(race, Math.abs(p.slip) < 0.115 && !handHeld && p.off !== 2);
    }
    race.distance += Math.abs(p.v) * dt;
    // Suspension: second-order spring-damper body roll and pitch. Kerbs add a
    // small high-frequency shake on top of the sprung body angle.
    var rollTarget = clamp(race.motion.yawSpeed * p.v * A.roll * (car.rollScale || 1), -A.rollMax, A.rollMax);
    var pitchTarget = clamp(-longAccel * A.pitch, A.pitchMin, A.pitchMax);
    var rollW = 2 * Math.PI * A.rollFreq, pitchW = 2 * Math.PI * A.pitchFreq;
    var rollVel = (p.rollVel || 0) + (rollW * rollW * (rollTarget - p.roll) - 2 * A.rollDamping * rollW * (p.rollVel || 0)) * dt;
    var nextRoll = p.roll + rollVel * dt;
    if (nextRoll < -A.rollMax) { nextRoll = -A.rollMax; rollVel = Math.max(0, rollVel); }
    if (nextRoll > A.rollMax) { nextRoll = A.rollMax; rollVel = Math.min(0, rollVel); }
    p.rollVel = rollVel;
    var pitchVel = (p.pitchVel || 0) + (pitchW * pitchW * (pitchTarget - p.pitch) - 2 * A.pitchDamping * pitchW * (p.pitchVel || 0)) * dt;
    var nextPitch = p.pitch + pitchVel * dt;
    if (nextPitch < A.pitchMin) { nextPitch = A.pitchMin; pitchVel = Math.max(0, pitchVel); }
    if (nextPitch > A.pitchMax) { nextPitch = A.pitchMax; pitchVel = Math.min(0, pitchVel); }
    p.pitchVel = pitchVel;
    var buzzRoll = 0, buzzPitch = 0;
    if (p.kerb > 0) {
      var kerbPhase = p.spin * A.kerbFreq;
      buzzRoll = p.kerb * A.kerbShake * 0.007 * DM.sin(kerbPhase + p.s * 1.9);
      buzzPitch = p.kerb * A.kerbShake * 0.009 * DM.sin(kerbPhase * 1.53 + 1.3);
    }
    p.roll = clamp(nextRoll + buzzRoll, -A.rollMax, A.rollMax);
    p.pitch = clamp(nextPitch + buzzPitch, A.pitchMin, A.pitchMax);
    resolveWallContact(race, dt);
    race.wallCool -= dt;
    p.spin += p.v * dt / (car.rad || 0.355);
    var ratios = [0, 0.215, 0.344, 0.473, 0.603, 0.735, 0.859, 1.07];
    var gear = Math.max(1, p.gear);
    if (speed > top * ratios[gear] * 0.992 && gear < 7) {
      gear++;
      p.shiftWait = 0.124;
      race.emit("shift");
    }
    if (gear > 1 && speed < top * ratios[gear - 1] * 0.84) gear--;
    p.gear = p.v < -0.1 ? -1 : gear;
    p.rpm = damp(p.rpm, clamp(910 + speed / (top * ratios[gear]) * 7220 + throttle * 270 + Math.abs(p.slip) * 3200, 910, 8700), 13, dt);
    race.top = Math.max(race.top, p.v);
  }

  // Wall contact. A barrier hit is one bounded impact event, followed by
  // continuous scrape friction while the car stays against the wall. Pose and
  // cached motion state are resynced on every contact tick so the chassis
  // never fights its own barrier correction.
  function resolveWallContact(race, dt) {
    var p = race.p, map = race.map, A = TUNING, limitX = map.width - 1.11;
    if (Math.abs(p.x) <= limitX) {
      race.wallFree = (race.wallFree == null ? 1 : race.wallFree) + dt;
      return;
    }
    var side = Math.sign(p.x), latSpeed = Math.abs(p.lat), toward = p.lat * side;
    var free = race.wallFree == null ? 1 : race.wallFree;
    race.wallFree = 0;
    p.x = side * (limitX - 0.04);
    // A crash needs a real impact: the car was clear of the wall for a moment
    // and arrives with sideways speed. Holding steering into the barrier stays
    // a continuous, quiet scrape with a single impact event.
    if (race.wallCool <= 0 && free > 0.3 && latSpeed > A.wallImpactLat) {
      stopSlide(race, false);
      race.crashes++;
      race.wallCool = 0.7;
      p.v *= clamp(0.94 - latSpeed * 0.015, 0.66, 0.96);
      race.emit("hit", clamp01(0.18 + latSpeed * 0.06));
      race.pit.hit("WALL CONTACT", latSpeed + 3);
      // Impact: scrub the drift and angle the car slightly off the barrier.
      p.yaw = -side * clamp(Math.abs(p.yaw) * 0.3, 0.02, 0.22);
      p.slip *= 0.25;
      p.rollVel = (p.rollVel || 0) * 0.5;
      p.pitchVel = (p.pitchVel || 0) * 0.5;
      race.motion.yawSpeed *= 0.35;
      race.motion.front *= 0.6;
      race.motion.rear *= 0.6;
    } else if (race.slide && race.slide.active) {
      // Touching the barrier ends an active drift instead of fighting it.
      stopSlide(race, false);
    }
    // Continuous scrape: drag, a small restitution only when moving into the
    // barrier and strong alignment so the chassis settles instead of bouncing.
    p.v *= DM.exp(-dt * A.wallScrape);
    p.lat = toward > 0 ? -side * Math.min(3, toward * A.wallBounce) : p.lat;
    p.yaw = damp(p.yaw, 0, 40, dt);
    p.slip *= DM.exp(-dt * 60);
    race.motion.valid = false;
    race.motion.project(map);
    race.motion.yawSpeed *= DM.exp(-dt * 45);
    race.motion.front *= DM.exp(-dt * 20);
    race.motion.rear *= DM.exp(-dt * 20);
  }

  // Car-to-car contact for offline racing (online races have no contact).
  function contact(race, e, t, dt) {
    var map = race.map, s = wrapGap(t.s, e.s, map.length), a = t.x - e.x;
    if (Math.abs(s) > 5 || Math.abs(a) > 3.3) return;
    if (!e.id && s < 0 && s >= -1.85 && Math.abs(a) > 2.07 && Math.abs(a) < 3.25 && e.v - t.v > 5 && (t.lastPass == null ? -9 : t.lastPass) < race.time - 3 && !e.bump) {
      race.near++;
      e.nitro = Math.min(1, e.nitro + 0.17);
      t.lastPass = race.time;
      race.emit("close");
      race.msg("CLOSE PASS", "ERS +17%", 1.1);
    }
    var overlapX = 2.02 - Math.abs(a), overlapS = 4.36 - Math.abs(s);
    if (overlapX <= 0 || overlapS <= 0) return;
    var sideX = Math.sign(a) || 1, sideS = Math.sign(s) || 1;
    var lateralHit = overlapX < overlapS * 0.72;
    var closing = lateralHit ? (e.lat - t.lat) * sideX : (e.v - t.v) * sideS;
    var impulse = Math.max(0, closing);
    if (!e.id && !e.bump && impulse > 1.5) {
      stopSlide(race, false);
      race.crashes++;
      e.bump = 0.55;
      race.emit("hit", clamp01(0.18 + impulse * 0.025));
      race.pit.hit("CONTACT", impulse);
    }
    if (lateralHit) {
      e.x -= sideX * overlapX * 0.55;
      t.x += sideX * overlapX * 0.46;
      var push = sideX * (e.id ? clamp(overlapX * 8, 0, 3) : Math.min(3, impulse * 0.56));
      e.lat -= push;
      t.lat += push;
      e.v *= 1 - 0.22 * dt;
    } else {
      e.s -= sideS * overlapS * 0.56;
      t.s += sideS * overlapS * 0.46;
      if (closing > 0) {
        e.v -= sideS * closing * 0.64;
        t.v += sideS * closing * 0.48;
      }
      var shove = e.id ? (Math.abs(a) < 0.45 ? sideX * 0.6 : 0) : clamp(a * impulse * 0.055, -0.72, 0.72);
      e.lat -= shove;
      t.lat += shove;
    }
    if (e === race.p) {
      // Contact moved the chassis: resync cached motion state with the pose.
      race.motion.valid = false;
      race.motion.yawSpeed *= 0.6;
      race.motion.project(map);
    }
    var limit = map.width - 1.15;
    e.x = clamp(e.x, -limit, limit);
    t.x = clamp(t.x, -limit, limit);
  }

  return {
    DM: DM,
    STEP: STEP,
    STEP_MS: STEP_MS,
    MAX_FRAME: MAX_FRAME,
    MAX_CATCH_UP: MAX_CATCH_UP,
    clamp: clamp,
    packInput: packInput,
    unpackInput: unpackInput,
    FixedStep: FixedStep,
    TUNING: TUNING,
    Motion: Motion,
    Slide: Slide,
    updatePlayer: updatePlayer,
    contact: contact,
    R0: R0,
    brakeDecel: brakeDecel,
    cornerSpeed: cornerSpeed,
    kerbFactor: kerbFactor,
    surfaceAt: surfaceAt,
    tyreForce: tyreForce,
  };
});
