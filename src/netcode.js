/*! Midnight Current · netcode helpers
 *  Remote pose interpolation, prediction error tracking, input resend journal,
 *  packet-loss / ping tracking. Works in the browser (window.MCNetcode) and Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCNetcode = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var TWO_PI = Math.PI * 2;
  var LINEAR = ["s", "x", "v", "lat", "boost"];
  var ANGULAR = ["yaw", "slip", "wheelAngle", "roll", "pitch"];

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }

  // Wrap an angle in radians to [-PI, PI).
  function wrapAngle(angle) {
    var a = (angle + Math.PI) % TWO_PI;
    if (a < 0) a += TWO_PI;
    return a - Math.PI;
  }

  function lerpAngle(a, b, t) {
    return wrapAngle(a + wrapAngle(b - a) * t);
  }

  // Server pose row (15 numbers from E8) -> object in game units.
  function decodePoseRow(row) {
    if (!Array.isArray(row) || row.length !== 15) return null;
    for (var i = 0; i < 15; i++) if (typeof row[i] !== "number" || !isFinite(row[i])) return null;
    return {
      uid: row[0],
      tick: row[1],
      s: row[2] / 100,
      x: row[3] / 1000,
      v: row[4] / 100,
      yaw: row[5] / 1000,
      slip: row[6] / 1000,
      wheelAngle: row[7] / 1000,
      brake: row[8],
      boost: row[9] / 100,
      roll: row[10] / 1000,
      pitch: row[11] / 1000,
      time: row[12] / 1000,
      finish: row[13],
      lat: row[14] / 100,
    };
  }

  // Object -> server pose row. Used by tests and tools.
  function encodePoseRow(p) {
    return [
      p.uid,
      p.tick,
      Math.round(p.s * 100),
      Math.round(p.x * 1000),
      Math.round(p.v * 100),
      Math.round(p.yaw * 1000),
      Math.round(p.slip * 1000),
      Math.round((p.wheelAngle || 0) * 1000),
      p.brake,
      Math.round(Math.max(p.boost || 0, (p.exitBoost || 0) * 0.8) * 100),
      Math.round((p.roll || 0) * 1000),
      Math.round((p.pitch || 0) * 1000),
      Math.round((p.time || 0) * 1000),
      p.finish ? 1 : 0,
      Math.round((p.lat || 0) * 100),
    ];
  }

  // ---------------------------------------------------------------- interpolation
  // Buffers snapshots per remote driver and samples them in server-tick space.
  // Sampling on the tick axis (not on arrival time) removes network jitter from
  // the displayed motion. Lost snapshots are bridged; short gaps are
  // extrapolated by speed, capped at maxExtrapolationMs.
  function RemoteInterpolator(options) {
    options = options || {};
    this.interpDelayMs = options.interpDelayMs == null ? 80 : options.interpDelayMs;
    this.maxExtrapolationMs = options.maxExtrapolationMs == null ? 100 : options.maxExtrapolationMs;
    this.maxSnapshots = options.maxSnapshots || 16;
    this.buffers = new Map();
    this.stats = { received: 0, interpolated: 0, extrapolated: 0, held: 0, reordered: 0, duplicates: 0, dropped: 0 };
  }

  RemoteInterpolator.prototype.clear = function () {
    this.buffers.clear();
  };

  RemoteInterpolator.prototype.resetStats = function () {
    var s = this.stats;
    s.received = s.interpolated = s.extrapolated = s.held = s.reordered = s.duplicates = s.dropped = 0;
  };

  RemoteInterpolator.prototype.addRow = function (row, receivedAt) {
    var snap = decodePoseRow(row);
    if (!snap) return null;
    snap.t = receivedAt;
    var uid = snap.uid;
    var buf = this.buffers.get(uid);
    if (!buf) {
      buf = [];
      this.buffers.set(uid, buf);
    }
    var n = buf.length;
    if (n) {
      var last = buf[n - 1];
      if (snap.tick === last.tick) {
        this.stats.duplicates++;
        return null;
      }
      if (snap.tick < last.tick) {
        // Out-of-order snapshot: keep the buffer sorted by tick and ignore old ticks.
        var at = n - 1;
        while (at > 0 && buf[at - 1].tick > snap.tick) at--;
        if (buf[at].tick === snap.tick) {
          this.stats.duplicates++;
          return null;
        }
        if (buf[0].tick >= snap.tick) {
          this.stats.dropped++;
          return null;
        }
        buf.splice(at, 0, snap);
        this.stats.reordered++;
        this.stats.received++;
        return snap;
      }
    }
    buf.push(snap);
    if (buf.length > this.maxSnapshots) {
      buf.shift();
      this.stats.dropped++;
    }
    this.stats.received++;
    return snap;
  };

  RemoteInterpolator.prototype._view = function (a, b, f, aheadTicks) {
    var out = { tick: a.tick + (b.tick - a.tick) * f };
    var i, key;
    for (i = 0; i < LINEAR.length; i++) {
      key = LINEAR[i];
      out[key] = a[key] + (b[key] - a[key]) * f;
    }
    for (i = 0; i < ANGULAR.length; i++) {
      key = ANGULAR[i];
      out[key] = b === a ? a[key] : lerpAngle(a[key], b[key], f);
    }
    if (aheadTicks > 0) {
      var dt = aheadTicks * 0.01;
      out.s += a.v * dt;
      out.tick += aheadTicks;
      out.yaw = wrapAngle(out.yaw + (a.yaw - a.slip) * dt * 0.35);
    }
    out.yaw = wrapAngle(out.yaw);
    out.brake = aheadTicks > 0 ? 0 : b.brake;
    return out;
  };

  // targetTick: race tick the display should show (server race time minus delay).
  RemoteInterpolator.prototype.sample = function (uid, targetTick) {
    var buf = this.buffers.get(uid);
    if (!buf || !buf.length) return null;
    var first = buf[0];
    var last = buf[buf.length - 1];
    var target = targetTick == null || !isFinite(targetTick) ? last.tick : targetTick;
    if (target <= first.tick) {
      this.stats.held++;
      return this._view(first, first, 0, 0);
    }
    // Sampling only reads the buffer; addRow() trims old snapshots.
    var i = buf.length - 1;
    while (i > 0 && buf[i].tick > target) i--;
    var a = buf[i];
    var b = buf[i + 1];
    if (b) {
      var span = b.tick - a.tick;
      var f = span > 0 ? clamp((target - a.tick) / span, 0, 1) : 1;
      this.stats.interpolated++;
      return this._view(a, b, f, 0);
    }
    var maxAhead = this.maxExtrapolationMs / 10;
    var ahead = clamp(target - last.tick, 0, maxAhead);
    if (ahead > 0) this.stats.extrapolated++;
    else this.stats.held++;
    return this._view(last, last, 0, ahead);
  };

  // Sample a remote driver at "now". The target tick is interpDelayMs behind
  // that driver's own newest snapshot tick, advanced by the time since it
  // arrived. Rival tick offsets and client wall-clock drift cannot push the
  // target past the buffer, so extrapolation only happens when poses stall.
  RemoteInterpolator.prototype.sampleAtTime = function (uid, now) {
    var buf = this.buffers.get(uid);
    if (!buf || !buf.length) return null;
    var last = buf[buf.length - 1];
    var elapsed = clamp(now - last.t, 0, 500);
    return this.sample(uid, last.tick + elapsed / 10 - this.interpDelayMs / 10);
  };

  RemoteInterpolator.prototype.snapshot = function () {
    var s = this.stats;
    return {
      received: s.received,
      interpolated: s.interpolated,
      extrapolated: s.extrapolated,
      held: s.held,
      reordered: s.reordered,
      duplicates: s.duplicates,
      dropped: s.dropped,
      delayed: this.interpDelayMs,
    };
  };

  // ---------------------------------------------------------------- prediction
  // Keeps a short history of locally predicted states by tick. Each server pose
  // for the local driver is compared against the prediction for that tick.
  // Large errors can be corrected and counted as reconciliations.
  function PredictionTracker(options) {
    options = options || {};
    this.history = options.history || 192;
    this.reconcilePos = options.reconcilePos == null ? 0.9 : options.reconcilePos;
    this.reconcileSpeed = options.reconcileSpeed == null ? 3.5 : options.reconcileSpeed;
    this.windowMs = options.windowMs || 5000;
    this.frames = new Map();
    this.samples = [];
    this.reconciles = [];
    this.last = null;
    this.missing = 0;
    this.reconcileCount = 0;
  }

  PredictionTracker.prototype.reset = function () {
    this.frames.clear();
    this.samples.length = 0;
    this.reconciles.length = 0;
    this.last = null;
    this.missing = 0;
    this.reconcileCount = 0;
  };

  PredictionTracker.prototype.record = function (tick, p) {
    if (!p || !isFinite(p.s) || !isFinite(p.x)) return;
    this.frames.set(tick, { tick: tick, s: p.s, x: p.x, v: p.v, lat: p.lat, yaw: p.yaw, slip: p.slip });
    while (this.frames.size > this.history) this.frames.delete(this.frames.keys().next().value);
  };

  PredictionTracker.prototype._trim = function (now) {
    var cutoff = now - this.windowMs;
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
    while (this.reconciles.length && this.reconciles[0] < cutoff) this.reconciles.shift();
  };

  PredictionTracker.prototype.compare = function (server, now) {
    if (now == null) now = 0;
    var pred = this.frames.get(server.tick);
    if (!pred) {
      this.missing++;
      return { found: false, tick: server.tick, error: NaN, longitudinal: NaN, lateral: NaN, speedError: NaN, shouldReconcile: false };
    }
    var ds = server.s - pred.s;
    var dx = server.x - pred.x;
    var error = Math.sqrt(ds * ds + dx * dx);
    var longitudinal = Math.abs(ds);
    var lateral = Math.abs(dx);
    var speedError = Math.abs(server.v - pred.v);
    this.samples.push({ t: now, error: error, longitudinal: longitudinal, lateral: lateral, speed: speedError });
    this._trim(now);
    var shouldReconcile = error > this.reconcilePos || speedError > this.reconcileSpeed;
    this.last = {
      tick: server.tick,
      found: true,
      error: error,
      longitudinal: longitudinal,
      lateral: lateral,
      speedError: speedError,
      ds: ds,
      dx: dx,
      dv: server.v - pred.v,
      reconciled: shouldReconcile,
    };
    return {
      found: true,
      tick: server.tick,
      error: error,
      longitudinal: longitudinal,
      lateral: lateral,
      speedError: speedError,
      ds: ds,
      dx: dx,
      dv: server.v - pred.v,
      shouldReconcile: shouldReconcile,
    };
  };

  // After a correction at server.tick, move later predictions by the same delta
  // so they are compared against the corrected trajectory.
  PredictionTracker.prototype.rebase = function (tick, ds, dx, dv) {
    var self = this;
    this.frames.forEach(function (frame, key) {
      if (key > tick) {
        frame.s += ds;
        frame.x += dx;
        frame.v += dv;
      }
    });
    return self;
  };

  PredictionTracker.prototype.noteReconcile = function (now) {
    if (now == null) now = 0;
    this.reconciles.push(now);
    this.reconcileCount++;
    this._trim(now);
  };

  PredictionTracker.prototype.percentile = function (values, p) {
    if (!values.length) return 0;
    var sorted = values.slice().sort(function (a, b) {
      return a - b;
    });
    var at = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
    return sorted[at];
  };

  PredictionTracker.prototype.snapshot = function (now) {
    if (now == null) now = 0;
    this._trim(now);
    var s = this.samples;
    var errors = [];
    var sum = 0;
    var longSum = 0;
    var latSum = 0;
    var speedSum = 0;
    for (var i = 0; i < s.length; i++) {
      errors.push(s[i].error);
      sum += s[i].error;
      longSum += s[i].longitudinal;
      latSum += s[i].lateral;
      speedSum += s[i].speed;
    }
    var n = s.length;
    return {
      samples: n,
      last: this.last ? this.last.error : NaN,
      lastLongitudinal: this.last ? this.last.longitudinal : NaN,
      lastLateral: this.last ? this.last.lateral : NaN,
      mean: n ? sum / n : 0,
      p95: this.percentile(errors, 0.95),
      max: errors.length ? Math.max.apply(null, errors) : 0,
      longitudinalMean: n ? longSum / n : 0,
      lateralMean: n ? latSum / n : 0,
      speedMean: n ? speedSum / n : 0,
      reconciles: this.reconcileCount,
      reconcileWindow: this.reconciles.length,
      reconcileRate: this.reconciles.length / (this.windowMs / 1000),
      missing: this.missing,
      history: this.frames.size,
    };
  };

  // Copy authoritative pose fields onto the local driver state.
  var RECONCILE_FIELDS = ["s", "x", "v", "lat", "yaw", "slip", "wheelAngle", "brake", "boost", "roll", "pitch"];
  function applyReconcile(local, server) {
    for (var i = 0; i < RECONCILE_FIELDS.length; i++) {
      var key = RECONCILE_FIELDS[i];
      if (typeof server[key] === "number" && isFinite(server[key])) local[key] = server[key];
    }
    local.yaw = wrapAngle(local.yaw || 0);
    return local;
  }

  // ---------------------------------------------------------------- input journal
  // Stores packed inputs by tick until the server confirms them through poses.
  // pending() returns every unconfirmed input in batches of at most maxBatch,
  // so a lost message is sent again with the same start tick. Server.cjs accepts
  // overlapping batches and skips inputs it already has.
  function InputJournal(options) {
    options = options || {};
    this.maxPending = options.maxPending || 160;
    this.maxBatch = options.maxBatch || 40;
    this.reset();
  }

  InputJournal.prototype.reset = function () {
    this.entries = [];
    this.acked = 0;
    this.sentValues = 0;
    this.retransmitted = 0;
    this.batches = 0;
    this.overflows = 0;
  };

  InputJournal.prototype.push = function (tick, value) {
    var entries = this.entries;
    var last = entries.length ? entries[entries.length - 1] : null;
    if (last && tick <= last.tick) {
      if (tick === last.tick) entries[entries.length - 1] = { tick: tick, value: value, sends: 0, lastSentTick: null };
      return false;
    }
    entries.push({ tick: tick, value: value, sends: 0, lastSentTick: null });
    while (entries.length > this.maxPending) {
      entries.shift();
      this.overflows++;
    }
    return true;
  };

  InputJournal.prototype.ack = function (tick) {
    if (!(tick > this.acked)) return;
    this.acked = tick;
    while (this.entries.length && this.entries[0].tick < tick) this.entries.shift();
  };

  // pending(maxBatch) returns every unconfirmed input. Use it when the link
  // can lose messages. pending(maxBatch, { resendAfterTicks}) is for reliable
  // links: new inputs are sent once, and the unconfirmed window is sent again
  // only when the server has not acknowledged it for resendAfterTicks ticks.
  InputJournal.prototype.pending = function (maxBatch, options) {
    var limit = maxBatch || this.maxBatch;
    var out = [];
    var entries = this.entries;
    if (!entries.length) return out;
    var first = 0;
    if (options && options.resendAfterTicks != null) {
      var lastTick = entries[entries.length - 1].tick;
      var oldest = entries[0];
      var age = oldest.sends > 0 && oldest.lastSentTick != null ? lastTick - oldest.lastSentTick : Infinity;
      if (age >= options.resendAfterTicks) {
        first = 0; // stalled server: resend the whole unconfirmed window
      } else {
        first = entries.length; // only inputs that were never sent
        for (var k = 0; k < entries.length; k++) {
          if (entries[k].sends === 0) {
            first = k;
            break;
          }
        }
        if (first >= entries.length) return out;
      }
    }
    for (var i = first; i < entries.length; i += limit) {
      var chunk = entries.slice(i, i + limit);
      out.push({
        start: chunk[0].tick,
        values: chunk.map(function (e) {
          return e.value;
        }),
      });
    }
    return out;
  };

  InputJournal.prototype.markSent = function (start, count) {
    var entries = this.entries;
    var end = start + count;
    var lastTick = entries.length ? entries[entries.length - 1].tick : start + count - 1;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.tick < start) continue;
      if (e.tick >= end) break;
      if (e.sends > 0) this.retransmitted++;
      e.sends++;
      e.lastSentTick = lastTick;
    }
    this.sentValues += count;
    this.batches++;
  };

  InputJournal.prototype.snapshot = function () {
    var entries = this.entries;
    var lastTick = entries.length ? entries[entries.length - 1].tick : null;
    return {
      acked: this.acked,
      buffered: entries.length,
      lastTick: lastTick,
      backlog: lastTick == null ? 0 : Math.max(0, lastTick + 1 - this.acked),
      sent: this.sentValues,
      retransmitted: this.retransmitted,
      batches: this.batches,
      overflows: this.overflows,
    };
  };

  // ---------------------------------------------------------------- packet stats
  // Counts gaps in the server pose sequence and unanswered pings. Pose timing is
  // tracked with the performance clock (ms since page start); pings use epoch ms.
  function PacketTracker(options) {
    options = options || {};
    this.windowMs = options.windowMs || 10000;
    this.pingTimeoutMs = options.pingTimeoutMs || 2500;
    this.reset();
  }

  PacketTracker.prototype.reset = function () {
    this.lastSeq = null;
    this.poseReceived = 0;
    this.poseLost = 0;
    this.duplicates = 0;
    this.reordered = 0;
    this.poseEvents = [];
    this.pending = new Map();
    this.pingSent = 0;
    this.pingOk = 0;
    this.pingLost = 0;
    this.rtt = 0;
    this.rttAvg = 0;
    this.jitter = 0;
    this.maxRtt = 0;
  };

  PacketTracker.prototype.resetLoss = function () {
    this.lastSeq = null;
    this.poseReceived = 0;
    this.poseLost = 0;
    this.duplicates = 0;
    this.reordered = 0;
    this.poseEvents.length = 0;
    this.pingSent = 0;
    this.pingOk = 0;
    this.pingLost = 0;
  };

  PacketTracker.prototype.onSequence = function (seq, nowPerf) {
    if (typeof seq !== "number" || !isFinite(seq)) return;
    if (this.lastSeq == null) {
      this.lastSeq = seq;
      this.poseReceived++;
      this.poseEvents.push({ t: nowPerf, received: 1, lost: 0 });
      return;
    }
    var delta = seq - this.lastSeq;
    if (delta === 0) {
      this.duplicates++;
      return;
    }
    if (delta < 0) {
      this.reordered++;
      return;
    }
    var lost = delta - 1;
    this.poseReceived++;
    this.poseLost += lost;
    this.poseEvents.push({ t: nowPerf, received: 1, lost: lost });
    this.lastSeq = seq;
  };

  PacketTracker.prototype._trimPose = function (nowPerf) {
    var cutoff = nowPerf - this.windowMs;
    while (this.poseEvents.length && this.poseEvents[0].t < cutoff) this.poseEvents.shift();
  };

  PacketTracker.prototype.notePing = function (sentEpoch, nowEpoch) {
    this.expire(nowEpoch);
    if (this.pending.has(sentEpoch)) return;
    this.pending.set(sentEpoch, nowEpoch);
    this.pingSent++;
  };

  PacketTracker.prototype.notePong = function (sentEpoch, nowEpoch) {
    if (!this.pending.has(sentEpoch)) return false;
    this.pending.delete(sentEpoch);
    var rtt = Math.max(1, nowEpoch - sentEpoch);
    if (this.rtt) this.jitter = this.jitter * 0.8 + Math.abs(rtt - this.rtt) * 0.2;
    this.rtt = rtt;
    this.rttAvg = this.rttAvg ? this.rttAvg * 0.8 + rtt * 0.2 : rtt;
    if (rtt > this.maxRtt) this.maxRtt = rtt;
    this.pingOk++;
    return true;
  };

  PacketTracker.prototype.expire = function (nowEpoch) {
    var self = this;
    this.pending.forEach(function (at, sent) {
      if (nowEpoch - at > self.pingTimeoutMs) {
        self.pending.delete(sent);
        self.pingLost++;
      }
    });
  };

  PacketTracker.prototype.snapshot = function (nowPerf, nowEpoch) {
    if (nowPerf != null) this._trimPose(nowPerf);
    if (nowEpoch != null) this.expire(nowEpoch);
    var poseRecv = 0;
    var poseLost = 0;
    for (var i = 0; i < this.poseEvents.length; i++) {
      poseRecv += this.poseEvents[i].received;
      poseLost += this.poseEvents[i].lost;
    }
    var totalLost = poseLost + this.pingLost;
    var totalPackets = poseRecv + poseLost + this.pingOk + this.pingLost;
    return {
      rtt: this.rtt,
      rttAvg: this.rttAvg,
      jitter: this.jitter,
      maxRtt: this.maxRtt,
      poseReceived: this.poseReceived,
      poseLost: this.poseLost,
      poseLossPct: poseRecv + poseLost ? (100 * poseLost) / (poseRecv + poseLost) : 0,
      pingSent: this.pingSent,
      pingOk: this.pingOk,
      pingLost: this.pingLost,
      lossPct: totalPackets ? (100 * totalLost) / totalPackets : 0,
      duplicates: this.duplicates,
      reordered: this.reordered,
      pendingPings: this.pending.size,
    };
  };

  return {
    LINEAR: LINEAR,
    ANGULAR: ANGULAR,
    wrapAngle: wrapAngle,
    lerpAngle: lerpAngle,
    decodePoseRow: decodePoseRow,
    encodePoseRow: encodePoseRow,
    RemoteInterpolator: RemoteInterpolator,
    PredictionTracker: PredictionTracker,
    applyReconcile: applyReconcile,
    InputJournal: InputJournal,
    PacketTracker: PacketTracker,
  };
});
