/*! Midnight Current · shared rendering policy
 *  Render cadence helpers used by the game client and the tests.
 *  Loaded as a plain script in Play.html (window.MCRender) and required by Node tests.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCRender = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // The wet-road mirror reflection re-renders the scene from a second camera.
  // At 20 Hz it still looks smooth (the reflection is blurred by the road
  // material) and it costs fewer draw calls per frame than 30 Hz.
  var MIRROR_INTERVAL = 1 / 20;

  // True when the mirror pass is due. `force` draws it on this frame (for
  // example the first frame of a race or a resize).
  function mirrorDue(timer, lastAt, interval, force) {
    return !!force || timer - lastAt >= (interval == null ? MIRROR_INTERVAL : interval);
  }

  // Average draw calls per rendered frame. `draws` is a list of per-frame
  // renderer.info.render.calls values (mirror frames are higher than normal
  // frames). Rounds to one decimal place.
  function averageDraws(draws) {
    if (!draws || !draws.length) return 0;
    var sum = 0;
    for (var i = 0; i < draws.length; i++) sum += draws[i];
    return Math.round((sum / draws.length) * 10) / 10;
  }

  return {
    MIRROR_INTERVAL: MIRROR_INTERVAL,
    mirrorDue: mirrorDue,
    averageDraws: averageDraws,
  };
});
