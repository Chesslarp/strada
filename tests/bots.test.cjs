// Tests for selectable bot count, on/off control and bot skill.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Bots = require(path.join(__dirname, '..', 'src', 'bots.js'));
const GAME = path.join(__dirname, '..');

test('new custom setup defaults to three Street bots', () => {
  assert.deepEqual(Bots.SKILLS, ['Street', 'Sport', 'Expert']);
  assert.deepEqual(Bots.defaultCustom(), { bots: true, botCount: 3, botSkill: 0 });
  assert.deepEqual(Bots.resolve(Bots.defaultCustom(), 3, 0), { opponents: 3, difficulty: 0 });
});

test('old saves keep their old grid size and skill', () => {
  for (const skill of [0, 1, 2]) {
    const migrated = Bots.normalizeCustom({ track: 2, mode: 'sprint', reverse: true }, skill);
    assert.deepEqual(migrated, { bots: true, botCount: 3 + skill, botSkill: skill });
    assert.deepEqual(Bots.resolve(migrated, 3, skill), { opponents: 3 + skill, difficulty: skill });
  }
});

test('career events keep difficulty-based fields and rivals', () => {
  for (const skill of [0, 1, 2]) {
    assert.deepEqual(Bots.resolve({ event: 4, mode: 'sprint' }, 3, skill), { opponents: 3 + skill, difficulty: skill });
    assert.deepEqual(Bots.resolve({ event: 2, mode: 'duel' }, 1, skill), { opponents: 1, difficulty: skill });
    assert.deepEqual(Bots.resolve({ event: 3, mode: 'trial' }, 0, skill), { opponents: 0, difficulty: skill });
  }
});

test('custom race can turn bots off and choose count and skill', () => {
  assert.deepEqual(Bots.resolve({ bots: false, botCount: 5, botSkill: 2 }, 3, 0), { opponents: 0, difficulty: 0 });
  assert.deepEqual(Bots.resolve({ bots: true, botCount: 2, botSkill: 2 }, 3, 0), { opponents: 2, difficulty: 2 });
  assert.deepEqual(Bots.resolve({ bots: true, botCount: 5, botSkill: 1 }, 1, 0), { opponents: 1, difficulty: 1 });
  assert.deepEqual(Bots.resolve({ bots: false, botCount: 5, botSkill: 1 }, 1, 0), { opponents: 0, difficulty: 0 });
});

test('custom modes without bots ignore bot fields and use the difficulty setting', () => {
  assert.deepEqual(Bots.resolve({ bots: true, botCount: 5, botSkill: 2 }, 0, 1), { opponents: 0, difficulty: 1 });
});

test('bot count and skill are clamped and steppers wrap', () => {
  assert.deepEqual(Bots.resolve({ bots: true, botCount: 0, botSkill: 9 }, 3, 0), { opponents: 1, difficulty: 2 });
  assert.deepEqual(Bots.resolve({ bots: true, botCount: 99, botSkill: -4 }, 3, 0), { opponents: 5, difficulty: 0 });
  assert.equal(Bots.stepCount(5, 1), 1);
  assert.equal(Bots.stepCount(1, -1), 5);
  assert.equal(Bots.stepCount(3, -1), 2);
  assert.equal(Bots.stepSkill(2, 1), 0);
  assert.equal(Bots.stepSkill(0, -1), 2);
});

test('Play and server are wired to the shared bot setup', () => {
  const play = fs.readFileSync(path.join(GAME, 'Play.html'), 'utf8');
  const server = fs.readFileSync(path.join(GAME, 'Server.cjs'), 'utf8');
  assert.ok(play.includes('<script src="src/bots.js"></script>'), 'Play loads src/bots.js');
  assert.ok(play.includes('F9=MCBots.SKILLS'), 'skill labels share one table');
  assert.ok(play.includes('MCBots.resolve(t,i.ai,e.difficulty)'), 'Play resolves bot setup');
  assert.ok(play.includes('m5("bots","Bots"'), 'custom race has a bot on/off control');
  assert.ok(play.includes('m5("botCount","Bot count"'), 'custom race has a bot count control');
  assert.ok(play.includes('m5("botSkill","Bot skill"'), 'custom race has a bot skill control');
  assert.ok(play.includes('case"bots":'), 'bot toggle action exists');
  assert.ok(play.includes('case"botCount":'), 'bot count action exists');
  assert.ok(play.includes('case"botSkill":'), 'bot skill action exists');
  assert.ok(play.includes('MCBots.normalizeCustom'), 'saved custom setups are normalized');
  assert.ok(server.includes('require("./src/bots.js")'), 'server loads src/bots.js');
  assert.ok(server.includes('MCBots.resolve(e,i.ai,t.difficulty)'), 'server resolves bot setup');
});
