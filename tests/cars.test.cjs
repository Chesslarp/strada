// Car list: unlock order, prices, and the same numbers in the page and the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { GAME, startTestServer, TestClient, Physics } = require('./helpers.cjs');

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

test('the unlock order follows real top speed, on the dash and on the road', () => {
  const all = cars(page);
  for (let i = 1; i < ladder.length; i++) {
    const a = all[ladder[i - 1]], b = all[ladder[i]];
    assert.ok(b.real >= a.real && b.top > a.top, `${b.name} after ${a.name}`);
    assert.ok(Math.abs(b.top * b.dash * 2.23694 - b.real) < 0.5, b.name + ' dash');
  }
  assert.equal(all[11].noDrift, true, 'the F1 car does not drift');
  assert.equal(Math.max(...ladder.map((c) => all[c].grip)), all[11].grip, 'and has the most grip');
});

test('the server takes driver colors only as four hex values', () => {
  const code = server.match(/d5=r=>[^;]*;/)[0], u4 = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const d5 = new Function('u4', 'A0', 'return ' + code.slice(3))(u4, { length: 16 });
  const ok = { car: 11, wheels: 0, finish: 0, assist: 2, color: '#ffffff' };
  assert.ok(d5(ok), 'older pages send none');
  assert.ok(d5({ ...ok, driver: ['#1c1f27', '#f2f4f6', '#ff4b1f', '#1a2230'] }));
  for (const driver of [['#1c1f27'], 'red', ['#1c1f27', '#f2f4f6', '#ff4b1f', '"><img>'], [1, 2, 3, 4]]) assert.ok(!d5({ ...ok, driver }), JSON.stringify(driver));
});

test('a car goes on sale only after the one below it', () => {
  const code = page.match(/carBefore=t=>[^\n]*?owns=\(s,t=s\.car\)=>[^\n]*?s\.cars\?\.\[t\]/)[0];
  const { onSale } = new Function('LADDER', 'CARCOST', 'const ' + code + ';return {onSale}')(ladder, cost);
  assert.equal(onSale({ cars: {} }, 10), true, 'second car');
  assert.equal(onSale({ cars: {} }, 6), false, 'third car is locked');
  assert.equal(onSale({ cars: { 10: true } }, 6), true);
  assert.equal(onSale({ cars: { 2: true } }, 6), true, 'older saves that own a faster car are not locked out');
  assert.equal(onSale({ cars: { 8: true } }, 11), false);
});

test('page and server simulate every car with the same numbers', () => {
  const a = cars(page), b = cars(server);
  assert.deepEqual(list(server, 'LADDER'), ladder);
  for (const id of ladder) for (const key of ['name', 'mass', 'drive', 'top', 'pull', 'grip', 'turn', 'drift', 'noDrift']) assert.equal(a[id][key], b[id][key], `${a[id].name} ${key}`);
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

test('every car has a named bot driver', () => {
  for (const text of [page, server]) {
    const names = new Function('return ' + text.match(/\[[^[\]]*"Tess","Seb"[^\]]*\]/)[0])();
    assert.equal(new Set(names).size, 16);
  }
});

test('other players online receive your driver colors', async () => {
  const srv = await startTestServer(), kit = ['#c20023', '#fcd452', '#f2f4f6', '#1c1f27'];
  const a = new TestClient(srv.url), b = new TestClient(srv.url);
  try {
    await a.connect(); await b.connect();
    await a.login('Ada', { car: 11, driver: kit });
    await b.login('Bo');
    a.send({ t: 'queue', track: 0, reverse: false, car: 11, color: '#ff0000', finish: 0, wheels: 0, assist: 0, driftStyle: 0, driver: kit });
    b.queue(0, false);
    const msg = await b.waitFor((m) => m.drivers && m.drivers.some((d) => d.name === 'Ada'), 'room with Ada');
    assert.deepEqual(msg.drivers.find((d) => d.name === 'Ada').driver, kit);
  } finally { a.close(); b.close(); await srv.stop(); }
});
