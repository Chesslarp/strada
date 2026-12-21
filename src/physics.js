/*! Midnight Current · shared physics helpers
 *  Fixed 100 Hz simulation timing and input bitmask codec.
 *  Loaded as a plain script in Play.html (window.MCPhysics) and required by Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCPhysics = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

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

  return {
    STEP: STEP,
    STEP_MS: STEP_MS,
    MAX_FRAME: MAX_FRAME,
    MAX_CATCH_UP: MAX_CATCH_UP,
    clamp: clamp,
    packInput: packInput,
    unpackInput: unpackInput,
    FixedStep: FixedStep,
  };
});
