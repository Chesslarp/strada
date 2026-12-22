// Car list: unlock order, prices, and the same numbers in the page and the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { GAME, startTestServer, Physics } = require('./helpers.cjs');

const page = fs.readFileSync(path.join(GAME, 'Play.html'), 'utf8');
const server = fs.readFileSync(path.join(GAME, 'Server.cjs'), 'utf8');
const list = (text, name) => JSON.parse(text.match(new RegExp('\\b' + name + '=(\\[[\\d,]+\\])'))[1]);
const cars = (text) => {
  const from = text.indexOf('=[{brand:"Vesper",name:"R9"') + 1, last = '[i]}))';
  return new Function('return ' + text.slice(from, text.indexOf(last, from) + last.length))();
};
const ladder = list(page, 'LADDER'), cost = list(page, 'CARCOST');

test('cars cost more the faster they are, starting with a free Beetle', () => {
  assert.equal(ladder.length, 15);
  assert.equal(new Set(ladder).size, 15, 'each car once');
  assert.equal(ladder[0], 7);
  assert.equal(cost[7], 0);
  for (let i = 1; i < ladder.length; i++) assert.ok(cost[ladder[i]] > cost[ladder[i - 1]], 'step ' + i);
});

test('a car goes on sale only after the one below it', () => {
  const code = page.match(/carBefore=t=>[^\n]*?owns=\(s,t=s\.car\)=>[^\n]*?s\.cars\?\.\[t\]/)[0];
  const { onSale } = new Function('LADDER', 'CARCOST', 'const ' + code + ';return {onSale}')(ladder, cost);
  assert.equal(onSale({ cars: {} }, 10), true, 'second car');
  assert.equal(onSale({ cars: {} }, 6), false, 'third car is locked');
  assert.equal(onSale({ cars: { 10: true } }, 6), true);
  assert.equal(onSale({ cars: { 2: true } }, 6), true, 'older saves that own a faster car are not locked out');
  assert.equal(onSale({ cars: { 2: true } }, 11), false);
});

test('page and server simulate every car with the same numbers', () => {
  const a = cars(page), b = cars(server);
  assert.deepEqual(list(server, 'LADDER'), ladder);
  for (const id of ladder) for (const key of ['name', 'mass', 'drive', 'top', 'pull', 'grip', 'turn', 'drift']) assert.equal(a[id][key], b[id][key], `${a[id].name} ${key}`);
});

test('the leaderboard replays the new cars and refuses unknown ones', async () => {
  const srv = await startTestServer();
  const post = (car) => fetch(srv.http + '/top', { method: 'POST', body: JSON.stringify({ t: 'run', name: 'Car' + car, run: {
    track: 0, reverse: false, mode: 'trial', event: -1, bots: null, car, build: [0, 0, 0], tune: 0, races: 0,
    assist: 2, driftStyle: 0, difficulty: 0, traffic: 0, inputs: [Physics.packInput({ gas: 1 }), 64000] } }) });
  try {
    for (const car of [11, 14]) assert.equal((await post(car)).status, 200, 'car ' + car);
    assert.notEqual((await post(16)).status, 200, 'car 16 does not exist');
  } finally { await srv.stop(); }
});
