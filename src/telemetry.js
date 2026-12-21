/*! Midnight Current · telemetry and debug dashboard
 *  Measures frame time, FPS, physics and render cost, draw calls, ping, jitter,
 *  packet loss and prediction error. Press F3 (or add ?debug=1) for the overlay.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCTelemetry = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function now() {
    return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  }

  // Keeps timestamped samples inside a sliding window.
  function Samples(windowMs) {
    this.windowMs = windowMs || 2000;
    this.items = [];
  }

  Samples.prototype.push = function (t, value) {
    if (!isFinite(value)) return;
    this.items.push({ t: t, v: value });
    this._trim(t);
  };

  Samples.prototype._trim = function (t) {
    var cutoff = t - this.windowMs;
    while (this.items.length && this.items[0].t < cutoff) this.items.shift();
  };

  Samples.prototype.mean = function (t) {
    if (t != null) this._trim(t);
    var n = this.items.length;
    if (!n) return 0;
    var sum = 0;
    for (var i = 0; i < n; i++) sum += this.items[i].v;
    return sum / n;
  };

  Samples.prototype.max = function (t) {
    if (t != null) this._trim(t);
    var m = 0;
    for (var i = 0; i < this.items.length; i++) if (this.items[i].v > m) m = this.items[i].v;
    return m;
  };

  Samples.prototype.percentile = function (p, t) {
    if (t != null) this._trim(t);
    if (!this.items.length) return 0;
    var values = this.items.map(function (s) {
      return s.v;
    });
    values.sort(function (a, b) {
      return a - b;
    });
    return values[Math.min(values.length - 1, Math.floor(values.length * p))];
  };

  Samples.prototype.count = function (t) {
    if (t != null) this._trim(t);
    return this.items.length;
  };

  Samples.prototype.clear = function () {
    this.items.length = 0;
  };

  function round(value, digits) {
    if (!isFinite(value)) return NaN;
    var f = Math.pow(10, digits == null ? 1 : digits);
    return Math.round(value * f) / f;
  }

  function pad(value, size) {
    var s = String(value);
    while (s.length < size) s = " " + s;
    return s;
  }

  // ------------------------------------------------------------------ Telemetry
  function Telemetry(app) {
    this.app = app || null;
    this.frameSamples = new Samples(2000);
    this.physicsSamples = new Samples(2000);
    this.renderSamples = new Samples(2000);
    this.drawSamples = new Samples(2000);
    this.lastFrameT = 0;
    this.fps = 0;
    this.drawCalls = 0;
    this.drawCallsPeak = 0;
    this.drawCallsLast = 0;
    this.triangles = 0;
    this.programs = 0;
    this.lastSnapshot = null;
    this.lastDashboardAt = 0;
    this.dashboard = null;
  }

  Telemetry.prototype.attach = function (app) {
    this.app = app;
    return this;
  };

  // Call once per animation frame with the rAF timestamp.
  Telemetry.prototype.frame = function (t) {
    if (this.lastFrameT) {
      var dt = t - this.lastFrameT;
      if (dt > 0 && dt < 2000) this.frameSamples.push(t, dt);
    }
    this.lastFrameT = t;
    var count = this.frameSamples.count(t);
    var span = count > 1 ? (this.frameSamples.items[count - 1].t - this.frameSamples.items[0].t) / 1000 : 0;
    this.fps = span > 0 ? (count - 1) / span : 0;
    if (this.dashboard && this.dashboard.visible && t - this.lastDashboardAt >= 200) {
      this.lastDashboardAt = t;
      this.dashboard.update(this.snapshot());
    }
  };

  Telemetry.prototype.physics = function (ms) {
    this.physicsSamples.push(now(), ms);
  };

  Telemetry.prototype.render = function (ms) {
    this.renderSamples.push(now(), ms);
  };

  // Called once per rendered frame. `drawCalls` is the effective average per
  // frame over the last two seconds, so intermittent passes (the mirror
  // reflection runs at 20 Hz) do not make the dashboard report the peak.
  Telemetry.prototype.renderInfo = function (info) {
    if (!info) return;
    var t = now();
    var calls = info.render.calls;
    this.drawSamples.push(t, calls);
    this.drawCallsLast = calls;
    this.drawCalls = this.drawSamples.mean(t);
    this.drawCallsPeak = this.drawSamples.max(t);
    this.triangles = info.render.triangles;
    this.programs = info.programs ? info.programs.length : this.programs;
  };

  Telemetry.prototype.snapshot = function () {
    var t = now();
    var app = this.app;
    var online = app && app.online;
    var epoch = Date.now();
    var net = online && online.packets ? online.packets.snapshot(t, epoch) : null;
    var pred = online && online.pred ? online.pred.snapshot(t) : null;
    var journal = online && online.journal ? online.journal.snapshot() : null;
    var interp = online && online.interp ? online.interp.snapshot() : null;
    var race = app && app.race;
    var view = app ? app.view : "";
    var onlineRace = !!(race && race.online);
    var data = {
      t: t,
      view: view,
      online: onlineRace,
      intervalMs: round(1 / 60, 3),
      fps: Math.round(this.fps),
      frameMs: round(this.frameSamples.mean(t), 2),
      frameP95: round(this.frameSamples.percentile(0.95, t), 2),
      frameMax: round(this.frameSamples.max(t), 2),
      physicsMs: round(this.physicsSamples.mean(t), 3),
      physicsP95: round(this.physicsSamples.percentile(0.95, t), 3),
      physicsMax: round(this.physicsSamples.max(t), 3),
      renderMs: round(this.renderSamples.mean(t), 2),
      drawCalls: Math.round(this.drawCalls),
      drawCallsPeak: Math.round(this.drawCallsPeak),
      drawCallsLast: this.drawCallsLast,
      triangles: this.triangles,
      mode: race && race.conf ? race.conf.mode || "" : "",
      tick: race ? race.tick : 0,
      ping: net ? round(net.rtt, 1) : 0,
      pingAvg: net ? round(net.rttAvg, 1) : 0,
      jitter: net ? round(net.jitter, 1) : 0,
      lossPct: net ? round(net.lossPct, 2) : 0,
      poseLossPct: net ? round(net.poseLossPct, 2) : 0,
      predictionError: pred && pred.samples ? round(pred.mean, 3) : 0,
      predictionLast: pred && pred.samples ? round(pred.last, 3) : 0,
      predictionP95: pred && pred.samples ? round(pred.p95, 3) : 0,
      reconciliationRate: pred ? round(pred.reconcileRate, 2) : 0,
      reconciliations: pred ? pred.reconciles : 0,
      predictionSamples: pred ? pred.samples : 0,
      serverTick: online && online.serverTick != null ? online.serverTick : 0,
      reconnects: online ? online.reconnects || 0 : 0,
      backlog: journal ? journal.backlog : 0,
      retransmitted: journal ? journal.retransmitted : 0,
      interpExtrapolated: interp ? interp.extrapolated : 0,
      interpInterpolated: interp ? interp.interpolated : 0,
    };
    this.lastSnapshot = data;
    return data;
  };

  // ------------------------------------------------------------------ Dashboard
  var STYLE =
    "position:fixed;left:8px;bottom:8px;z-index:30;pointer-events:none;" +
    "min-width:212px;padding:7px 9px 6px;border:1px solid rgba(129,233,255,.28);border-radius:4px;" +
    "background:rgba(4,10,18,.82);color:#d7e6f2;font:600 11px/1.42 Consolas,Menlo,monospace;" +
    "letter-spacing:.02em;white-space:pre;text-shadow:0 1px 2px #000;backdrop-filter:blur(2px)";
  var TITLE_STYLE = "color:#81e9ff;letter-spacing:.09em;font-size:10px;margin-bottom:2px";

  function row(label, value) {
    return pad(label, 9) + " " + value;
  }

  function DebugDashboard(telemetry) {
    this.telemetry = telemetry;
    this.visible = false;
    this.el = null;
    this.boundKey = this.onKey.bind(this);
    if (typeof document !== "undefined") document.addEventListener("keydown", this.boundKey);
  }

  DebugDashboard.prototype.onKey = function (event) {
    if (event.key === "F3" || event.code === "F3") {
      event.preventDefault();
      this.toggle();
    }
  };

  DebugDashboard.prototype.ensure = function () {
    if (this.el || typeof document === "undefined") return this.el;
    var el = document.createElement("div");
    el.id = "mcDebug";
    el.setAttribute("style", STYLE + ";display:none");
    el.setAttribute("aria-live", "off");
    document.body.appendChild(el);
    this.el = el;
    return el;
  };

  DebugDashboard.prototype.show = function () {
    var el = this.ensure();
    if (!el) return;
    this.visible = true;
    el.style.display = "block";
    this.update(this.telemetry.snapshot());
  };

  DebugDashboard.prototype.hide = function () {
    this.visible = false;
    if (this.el) this.el.style.display = "none";
  };

  DebugDashboard.prototype.toggle = function () {
    if (this.visible) this.hide();
    else this.show();
  };

  DebugDashboard.prototype.update = function (d) {
    if (!this.visible || !this.el || !d) return;
    var net = d.online
      ? row("ping", (d.ping ? d.ping + " ms" : "--") + (d.jitter ? "  jit " + d.jitter + " ms" : "")) +
        "\n" +
        row("loss", d.lossPct.toFixed(2) + " %" + (d.retransmitted ? "  resend " + d.retransmitted : "") + (d.reconnects ? "  reconn " + d.reconnects : "")) +
        "\n" +
        row("pred err", (d.predictionSamples ? d.predictionError.toFixed(3) + " m" : "--") + (d.predictionSamples ? "  p95 " + d.predictionP95.toFixed(2) + " m" : "")) +
        "\n" +
        row("reconcile", d.reconciliationRate.toFixed(2) + " /s  total " + d.reconciliations +
          (d.backlog ? "  lag " + d.backlog : ""))
      : row("net", "offline");
    var html =
      '<div style="' + TITLE_STYLE + '">DEBUG  ·  F3 hide</div>' +
      row("fps", d.fps + "  (" + d.frameMs.toFixed(1) + " ms, p95 " + d.frameP95.toFixed(1) + ")") +
      "\n" +
      row("physics", d.physicsMs.toFixed(2) + " ms  p95 " + d.physicsP95.toFixed(2)) +
      "\n" +
      row("render", d.renderMs.toFixed(2) + " ms") +
      "\n" +
      row("draws", d.drawCalls + " avg  " + d.drawCallsPeak + " peak") +
      "\n" +
      row("tris", String(d.triangles)) +
      "\n" +
      net;
    this.el.innerHTML = html;
  };

  // Creates a telemetry object, links it to the game and wires the dashboard.
  function create(app) {
    var telemetry = new Telemetry(app);
    var dashboard = new DebugDashboard(telemetry);
    telemetry.dashboard = dashboard;
    var wanted = false;
    try {
      wanted = typeof location !== "undefined" && /[?&]debug=1\b/.test(location.search);
    } catch (e) {}
    if (wanted) {
      if (typeof document !== "undefined" && document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () {
          dashboard.show();
        });
      } else dashboard.show();
    }
    return telemetry;
  }

  // Pages expose the reconnect helper directly; load it here for standalone
  // Play.html builds that only include physics, netcode and telemetry.
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    var bootReconnect = function () {
      if (window.MCReconnect && typeof window.MCReconnect.install === "function") window.MCReconnect.install();
    };
    if (window.MCReconnect) bootReconnect();
    else if (!window.__mcReconnectLoading) {
      window.__mcReconnectLoading = true;
      var reconnectScript = document.createElement("script");
      reconnectScript.src = "src/reconnect.js";
      reconnectScript.onload = function () {
        window.__mcReconnectLoading = false;
        bootReconnect();
      };
      reconnectScript.onerror = function () {
        window.__mcReconnectLoading = false;
      };
      (document.head || document.documentElement).appendChild(reconnectScript);
    }
  }

  return {
    Samples: Samples,
    Telemetry: Telemetry,
    DebugDashboard: DebugDashboard,
    create: create,
    round: round,
  };
});
