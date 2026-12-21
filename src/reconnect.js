/*! Midnight Current · reconnect policy and browser installer
 *  Small, side-effect-free backoff helper shared by the browser client and
 *  Node tests. It only decides when to retry; the browser installer wraps the
 *  existing online client and opens a fresh socket, it does not change the
 *  wire protocol.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCReconnect = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var DEFAULTS = {
    baseMs: 600,
    maxMs: 8000,
    jitter: 0.2,
    maxAttempts: 24,
  };

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }

  // Close codes that mean the peer rejected the protocol or policy. Retrying
  // them would only repeat the same mistake. Everything else can be a network
  // blip, sleep/wake, server restart or a half-open socket.
  function isRetryableCloseCode(code) {
    if (code === 1002 || code === 1003 || code === 1007 || code === 1008 || code === 1009 || code === 1010) return false;
    return true;
  }

  // The server keeps a driver id reserved until the dead socket times out.
  // A quick reconnect can therefore see this message once or twice while the
  // old connection is being closed. It is safe to try again shortly.
  function isRetryableLoginError(message) {
    return /already connected in another tab/i.test(String(message || ""));
  }

  function ReconnectPolicy(options) {
    options = options || {};
    this.baseMs = options.baseMs == null ? DEFAULTS.baseMs : options.baseMs;
    this.maxMs = options.maxMs == null ? DEFAULTS.maxMs : options.maxMs;
    this.jitter = options.jitter == null ? DEFAULTS.jitter : clamp(options.jitter, 0, 1);
    this.maxAttempts = options.maxAttempts == null ? DEFAULTS.maxAttempts : options.maxAttempts;
    this.random = options.random || Math.random;
    this.reset();
  }

  ReconnectPolicy.prototype.reset = function () {
    this.attempts = 0;
    this.delay = 0;
  };

  // Returns the wait before the next attempt, or null when the retry budget
  // is used up. Attempt 0 waits about baseMs; later attempts double to maxMs.
  ReconnectPolicy.prototype.nextDelay = function () {
    if (this.attempts >= this.maxAttempts) return null;
    var raw = Math.min(this.maxMs, this.baseMs * Math.pow(2, this.attempts));
    var factor = 1;
    if (this.jitter > 0) factor += (this.random() * 2 - 1) * this.jitter;
    var delay = Math.max(200, Math.round(raw * factor));
    this.attempts++;
    this.delay = delay;
    return delay;
  };

  // Fast path for the browser's "online" event: retry immediately and start
  // a fresh backoff budget without discarding the lifetime retry count.
  ReconnectPolicy.prototype.skipWait = function () {
    this.delay = 0;
    return 0;
  };

  // ------------------------------------------------------------ browser glue
  // Play.html is bundled and can contain the direct reconnect code already.
  // installOnline() is a fallback: it wraps the live online client when the
  // page only has the original connect/drop methods. The wire messages stay
  // the same (login with the saved token, queue and inputs).
  function installOnline(app, online) {
    if (!online || typeof window === "undefined") return false;
    // Direct integration in Ge: nothing to wrap.
    if (online.reconnectPolicy && online.pendingRequeue !== undefined && typeof online.openSocket === "function") return true;
    if (online.__mcReconnectInstalled) return true;
    var NativeWebSocket = window.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : null);
    if (!NativeWebSocket || typeof online.connect !== "function" || typeof online.drop !== "function") return false;

    online.__mcReconnectInstalled = true;
    var policy = new ReconnectPolicy({ baseMs: 600, maxMs: 8000, jitter: 0.2, maxAttempts: 24 });
    var retry = {
      active: false,
      want: false,
      internalDrop: false,
      internalConnect: false,
      timer: null,
      pendingRequeue: null,
      leaving: false,
    };

    online.reconnectPolicy = policy;
    online.reconnects = online.reconnects || 0;
    online.reconnectAttempts = 0;
    online.reconnectDelay = 0;
    online.reconnecting = false;
    online.pendingRequeue = null;

    var origDrop = online.drop.bind(online);
    var origConnect = online.connect.bind(online);
    var origStep = typeof online.step === "function" ? online.step.bind(online) : null;

    function clearTimer() {
      if (retry.timer != null) clearTimeout(retry.timer);
      retry.timer = null;
      online.retryTimer = null;
    }

    function resetRetryFields() {
      online.reconnectDelay = 0;
      online.reconnectAttempts = 0;
      policy.reset();
    }

    function cancelAuto() {
      clearTimer();
      retry.active = false;
      retry.want = false;
      retry.pendingRequeue = null;
      online.pendingRequeue = null;
      online.reconnecting = false;
      resetRetryFields();
    }

    function captureRequeue(room) {
      if (!room) return null;
      return {
        track: room.track != null ? room.track : online.lastTrack != null ? online.lastTrack : online.track,
        reverse: room.reverse != null ? room.reverse : online.lastReverse != null ? online.lastReverse : online.reverse,
      };
    }

    function scheduleRetry(message) {
      if (!retry.want) return;
      var delay = policy.nextDelay();
      online.reconnectAttempts = policy.attempts;
      online.reconnecting = true;
      if (delay == null) {
        retry.active = false;
        retry.want = false;
        online.reconnecting = false;
        clearTimer();
        online.state = "offline";
        online.status = message + " Reconnect to try again.";
        if (typeof online.render === "function") online.render();
        return;
      }
      online.reconnectDelay = delay;
      online.state = "reconnecting";
      online.status = message + " Retrying in " + Math.max(1, Math.ceil(delay / 1000)) + " s...";
      if (typeof online.render === "function") online.render();
      clearTimer();
      online.retryTimer = retry.timer = setTimeout(function () {
        retry.timer = null;
        online.retryTimer = null;
        if (retry.want) attemptConnect();
      }, delay);
    }

    function populateInputs() {
      if (typeof document === "undefined") return;
      try {
        var nameEl = document.getElementById("driverName");
        if (nameEl && !String(nameEl.value || "").trim() && online.name) nameEl.value = online.name;
        var urlEl = document.getElementById("serverURL");
        if (urlEl && !String(urlEl.value || "").trim() && (online.address || online.base)) urlEl.value = online.address || online.base;
      } catch (e) {}
    }

    function attemptConnect() {
      retry.active = true;
      online.reconnecting = true;
      online.state = "connecting";
      online.status = "Reconnecting to race server...";
      if (typeof online.render === "function") online.render();
      populateInputs();
      retry.internalConnect = true;
      try {
        origConnect();
      } finally {
        retry.internalConnect = false;
      }
      // saveName() can refuse before a socket exists (for example, no name
      // field on the current screen). Treat that as a failed attempt.
      if (retry.active && retry.want && (!online.ws || online.ws.readyState > 1)) {
        scheduleRetry("Lost the race server.");
      }
    }

    function failAttempt(message) {
      // Stop the current socket and let Ge clear its timers/state, then retry.
      var wasInternal = retry.internalDrop;
      retry.internalDrop = true;
      try {
        origDrop();
      } finally {
        retry.internalDrop = wasInternal;
      }
      if (retry.want) scheduleRetry(message);
    }

    // Cancel automatic retries when Ge drops the connection itself (edit,
    // back, fatal error). Auto attempts call origDrop directly.
    online.drop = function () {
      var prevState = online.state;
      // A timeout inside origConnect calls this.drop() while connecting.
      var timedOutAttempt = retry.active && retry.want && !retry.internalDrop && !retry.internalConnect && prevState === "connecting";
      var result = origDrop();
      if (timedOutAttempt) {
        queueMicrotask(function () {
          if (retry.active && retry.want && online.state !== "connected" && !retry.timer) {
            retry.active = false;
            scheduleRetry("Lost the race server.");
          }
        });
      } else if (!retry.internalDrop && !retry.internalConnect) {
        cancelAuto();
      }
      return result;
    };

    online.connect = function () {
      cancelAuto();
      return origConnect();
    };

    online.retryNow = function () {
      if (!retry.want || online.state !== "reconnecting") return;
      clearTimer();
      policy.reset();
      online.reconnectAttempts = 0;
      attemptConnect();
    };

    // Keep input sends at a steady 4-tick cadence even when the frame time is
    // long, and ask the journal for reliable resends when it supports them.
    if (origStep) {
      online.step = function (t, e) {
        online.__mcFinishing = !!(t && t.finish);
        try {
          origStep(t, e);
        } finally {
          online.__mcFinishing = false;
        }
        if (online.batch && online.batch.length >= 4) {
          online.batch.length = 0;
          online.flushInputs(false);
        }
      };
    }
    if (typeof online.flushInputs === "function" && online.journal && typeof online.journal.pending === "function") {
      online.flushInputs = function (all) {
        var includeAll = all === true || online.__mcFinishing === true;
        var chunks;
        try {
          chunks = online.journal.pending(40, includeAll ? undefined : { resendAfterTicks: 20 });
        } catch (e) {
          chunks = online.journal.pending(40);
        }
        for (var i = 0; i < chunks.length; i++) {
          var c = chunks[i];
          if (online.send({ t: "inputs", start: c.start, values: c.values })) online.journal.markSent(c.start, c.values.length);
        }
      };
    }

    // Handle unexpected closes before Ge's onclose property handler runs.
    function handleClose(ws, event) {
      if (!ws || ws !== online.ws) return false;
      if (!retry.want && !retry.active) return false;
      var code = event && event.code;
      if (!isRetryableCloseCode(code)) {
        cancelAuto();
        return false;
      }
      var racing = !!((app.race && app.race.online && (app.view === "grid" || app.view === "drive")) || online.loading);
      var requeue = racing ? null : retry.pendingRequeue || captureRequeue(online.room);
      if (event && event.stopImmediatePropagation) event.stopImmediatePropagation();
      retry.internalDrop = true;
      try {
        origDrop();
      } finally {
        retry.internalDrop = false;
      }
      if (racing && typeof online.returnToLobby === "function") {
        online.returnToLobby("");
      }
      retry.pendingRequeue = requeue;
      online.pendingRequeue = requeue;
      retry.want = true;
      retry.active = true;
      online.reconnecting = true;
      scheduleRetry("Lost the race server.");
      return true;
    }

    function handleMessage(ws, event) {
      if (!ws || ws !== online.ws) return;
      var msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (!msg || typeof msg.t !== "string") return;
      if (msg.t === "welcome") {
        var wasAuto = retry.active;
        // Set this now: other message listeners (the game's handler) run after
        // this listener and a microtask could fire before they finish.
        retry.want = true;
        setTimeout(function () {
          if (online.ws !== ws || online.state !== "connected") return;
          clearTimer();
          resetRetryFields();
          retry.active = false;
          retry.want = true;
          online.reconnecting = false;
          if (!wasAuto) return;
          online.reconnects = (online.reconnects || 0) + 1;
          var q = retry.pendingRequeue || online.pendingRequeue;
          retry.pendingRequeue = null;
          online.pendingRequeue = null;
          if (q && typeof online.send === "function") {
            online.send({ t: "queue", track: q.track, reverse: q.reverse, ...online.setup() });
          }
          if (typeof online.render === "function") online.render();
        }, 0);
        return;
      }
      if (msg.t === "error" && !online.active) {
        var message = String(msg.message || "").slice(0, 170);
        if (retry.active && isRetryableLoginError(message)) {
          if (event.stopImmediatePropagation) event.stopImmediatePropagation();
          retry.want = true;
          failAttempt("Waiting for the old connection to close.");
          return;
        }
        if (retry.active) {
          // Fatal login error: let Ge show its message and stop retrying.
          cancelAuto();
        }
      }
    }

    // If installOnline() ran after connect() opened a socket, wrap that
    // socket's existing handlers so the next close is still recovered.
    function hookExistingSocket(ws) {
      if (!ws || ws.__mcReconnectHooked) return;
      ws.__mcReconnectHooked = true;
      if (online.state === "connected") retry.want = true;
      var prevClose = ws.onclose;
      ws.onclose = function (event) {
        if (ws === online.ws && retry.want && handleClose(ws, event)) return;
        if (prevClose) return prevClose.call(this, event);
      };
      var prevMessage = ws.onmessage;
      if (typeof prevMessage === "function" && online.state !== "connected") {
        ws.onmessage = function (event) {
          var msg;
          try {
            msg = JSON.parse(event.data);
          } catch (e) {}
          if (msg && msg.t === "welcome") retry.want = true;
          return prevMessage.call(this, event);
        };
      }
    }

    var wrapper = function (url, protocols) {
      var ws = protocols !== undefined ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
      ws.__mcReconnectWrapped = true;
      ws.addEventListener("message", function (event) {
        handleMessage(ws, event);
      });
      ws.addEventListener("close", function (event) {
        handleClose(ws, event);
      });
      return ws;
    };
    wrapper.prototype = NativeWebSocket.prototype;
    // Inherit CONNECTING/OPEN/CLOSING/CLOSED; they are read-only on the
    // native constructor and must not be assigned as own properties.
    try {
      Object.setPrototypeOf(wrapper, NativeWebSocket);
    } catch (e) {}
    try {
      window.WebSocket = wrapper;
    } catch (e) {
      online.__mcReconnectInstalled = false;
      return false;
    }

    if (online.ws) hookExistingSocket(online.ws);

    window.addEventListener("online", function () {
      online.retryNow();
    });
    window.addEventListener("beforeunload", function () {
      retry.leaving = true;
      cancelAuto();
    });
    return true;
  }

  // Called by src/telemetry.js and by direct Play.html integration. Waits for
  // MC.app.online if the game script has not finished initialising yet.
  function install() {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    if (window.__mcReconnectBooting) return true;
    window.__mcReconnectBooting = true;
    function attempt() {
      var mc = window.MC;
      var app = mc && mc.app;
      var online = app && app.online;
      if (!online) return false;
      var handled = installOnline(app, online);
      return handled;
    }
    try {
      if (attempt()) return true;
    } catch (e) {
      window.__mcReconnectError = String((e && e.stack) || e);
      try {
        var failedOnline = window.MC && window.MC.app && window.MC.app.online;
        if (failedOnline) failedOnline.__mcReconnectInstalled = false;
      } catch (e2) {}
    }
    var tries = 0;
    var timer = setInterval(function () {
      var done = false;
      try {
        done = attempt();
      } catch (e) {
        window.__mcReconnectError = String((e && e.stack) || e);
      }
      if (done || ++tries >= 600) {
        clearInterval(timer);
        window.__mcReconnectBooting = false;
      }
    }, 20);
    return true;
  }

  return {
    DEFAULTS: DEFAULTS,
    ReconnectPolicy: ReconnectPolicy,
    isRetryableCloseCode: isRetryableCloseCode,
    isRetryableLoginError: isRetryableLoginError,
    installOnline: installOnline,
    install: install,
  };
});

if (typeof window !== "undefined" && typeof document !== "undefined" && window.MCReconnect && typeof window.MCReconnect.install === "function") {
  window.MCReconnect.install();
}
