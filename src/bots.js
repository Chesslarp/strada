(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MCBots = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // Bot skill levels, in the same order as the existing difficulty setting.
  var SKILLS = ["Street", "Sport", "Expert"];
  var MIN_BOTS = 1;
  var MAX_BOTS = 5;
  var DEFAULT_BOT_COUNT = 3;

  function clampInt(value, min, max, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  function normalizeSkill(value, fallback) {
    var base = clampInt(fallback, 0, SKILLS.length - 1, 0);
    return clampInt(value, 0, SKILLS.length - 1, base);
  }

  // Defaults for a new profile: same field as before (3 Street bots).
  function defaultCustom() {
    return { bots: true, botCount: DEFAULT_BOT_COUNT, botSkill: 0 };
  }

  // Normalizes saved or imported custom-race setup. Old saves had no bot
  // fields, so use the saved difficulty to keep their fields and pace.
  function normalizeCustom(custom, fallbackSkill) {
    var c = custom && typeof custom === "object" ? custom : {};
    var skill = normalizeSkill(c.botSkill, fallbackSkill);
    var legacyCount = clampInt(DEFAULT_BOT_COUNT + skill, MIN_BOTS, MAX_BOTS, DEFAULT_BOT_COUNT);
    return {
      bots: c.bots !== false,
      botCount: clampInt(c.botCount, MIN_BOTS, MAX_BOTS, legacyCount),
      botSkill: skill,
    };
  }

  // Resolves the race configuration for a mode.
  // modeAi: 0 = no bots, 1 = one rival, 3 = grid.
  // Selections without bot fields are career events and keep the old
  // difficulty-based opponents and skill.
  function resolve(selection, modeAi, fallbackSkill) {
    var s = selection && typeof selection === "object" ? selection : {};
    var rawAi = Number(modeAi);
    var ai = Number.isFinite(rawAi) ? Math.max(0, Math.trunc(rawAi)) : 0;
    var base = normalizeSkill(fallbackSkill, 0);
    var custom = s.bots !== undefined || s.botCount !== undefined || s.botSkill !== undefined;

    if (!ai) return { opponents: 0, difficulty: base };
    if (!custom) {
      var careerCount = ai === 1 ? 1 : clampInt(DEFAULT_BOT_COUNT + base, MIN_BOTS, MAX_BOTS, DEFAULT_BOT_COUNT);
      return { opponents: careerCount, difficulty: base };
    }

    var setup = normalizeCustom({ bots: s.bots, botCount: s.botCount, botSkill: s.botSkill }, base);
    return {
      opponents: setup.bots ? (ai === 1 ? 1 : setup.botCount) : 0,
      difficulty: setup.bots ? setup.botSkill : 0,
    };
  }

  // Stepper helpers wrap around like the other option controls.
  function stepCount(value, delta) {
    var n = clampInt(value, MIN_BOTS, MAX_BOTS, DEFAULT_BOT_COUNT);
    var d = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
    return ((n - MIN_BOTS + d) % MAX_BOTS + MAX_BOTS) % MAX_BOTS + MIN_BOTS;
  }

  function stepSkill(value, delta) {
    var n = normalizeSkill(value, 0);
    var d = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
    return ((n + d) % SKILLS.length + SKILLS.length) % SKILLS.length;
  }

  return {
    SKILLS: SKILLS,
    defaultCustom: defaultCustom,
    normalizeCustom: normalizeCustom,
    resolve: resolve,
    stepCount: stepCount,
    stepSkill: stepSkill,
  };
});
