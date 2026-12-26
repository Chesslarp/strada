// Slickvane Pass checks, house bots, and the pages search engines read.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { GAME, PROTOCOL } = require('./helpers.cjs');
const { startHost } = require('../Server.cjs');

const LINK = 'https://buy.stripe.com/test_abc';
async function host(options = {}) {
  let now = 1e12;
  const h = startHost({ html: path.join(GAME, 'Play.html'), storage: ':memory:', databaseUrl: '', port: 0, host: '127.0.0.1', origin: '', log: () => {}, clock: () => now, ...options });
  await new Promise((r) => h.server.once('listening', r));
  const port = h.server.address().port;
  return { h, port, url: `http://127.0.0.1:${port}`, advance: (ms) => (now += ms) };
}
async function fakeStripe() {
  const server = http.createServer((q, s) => {
    if (q.url.includes('sessions?')) return s.end(JSON.stringify({ data: [{ id: 'cs_test_good00000001', client_reference_id: 'ref_' + 'a'.repeat(32), payment_status: 'paid' }, { id: 'cs_test_refund0000001', client_reference_id: 'ref_' + 'b'.repeat(32), payment_status: 'paid' }] }));
    const id = q.url.match(/sessions\/([^?]+)/)[1];
    assert.equal(q.headers.authorization, 'Bearer rk_test');
    s.statusCode = id.includes('down') ? 500 : id.includes('none') ? 404 : 200;
    s.end(JSON.stringify({
      payment_status: id.includes('unpaid') ? 'unpaid' : 'paid',
      payment_link: { url: id.includes('other') ? 'https://buy.stripe.com/other' : LINK },
      payment_intent: { latest_charge: { refunded: id.includes('refund'), disputed: false } },
    }));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { api: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
async function driver(port, login) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/race`), seen = [];
  ws.onmessage = (e) => seen.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
  const send = (m) => ws.send(JSON.stringify(m));
  const wait = async (t) => { for (let i = 0; i < 600; i++) { const m = seen.find((x) => x.t === t); if (m) return m; await new Promise((r) => setTimeout(r, 5)); } throw new Error('no ' + t); };
  const setup = { car: 0, color: '#ffffff', wheels: 4, finish: 5, assist: 2, driftStyle: 0, ...login };
  send({ t: 'login', v: PROTOCOL, lanes: true, name: 'Ada', ...setup });
  await wait('welcome');
  return { ws, send, wait, setup };
}

test('only a paid, unrefunded purchase of this pass unlocks it', async () => {
  const stripe = await fakeStripe();
  const s = await host({ passLink: LINK, stripeKey: 'rk_test', stripeApi: stripe.api });
  const check = async (code) => { const r = await fetch(s.url + '/pass', { method: 'POST', body: code }); return r.ok ? (await r.json()).ok : r.status; };
  try {
    assert.deepEqual(await (await fetch(s.url + '/pass')).json(), { on: true, url: LINK });
    assert.equal(await check('cs_test_good00000001'), true);
    for (const bad of ['cs_test_unpaid0000001', 'cs_test_other00000001', 'cs_test_refund0000001', 'cs_test_none000000001', '../../v1/customers', '']) assert.equal(await check(bad), false, bad);
    assert.equal(await check('cs_test_down000000001'), 503, 'an outage is not a refusal');
  } finally { await s.h.stop(); await stripe.close(); }
});

test('a buyer who never came back is found by the id their browser kept', async () => {
  const stripe = await fakeStripe();
  const s = await host({ passLink: LINK, stripeKey: 'rk_test', stripeApi: stripe.api });
  const claim = async (c) => (await fetch(s.url + '/pass', { method: 'POST', body: 'ref_' + c.repeat(32) })).json();
  try {
    assert.deepEqual(await claim('a'), { ok: true, code: 'cs_test_good00000001' });
    assert.deepEqual(await claim('b'), { ok: false, code: '' }, 'refunded');
    assert.deepEqual(await claim('c'), { ok: false, code: '' }, 'never paid');
  } finally { await s.h.stop(); await stripe.close(); }
});

test('the pass is off until it is set up, and pass looks need it online', async () => {
  const stripe = await fakeStripe();
  const off = await host({ passLink: '', stripeKey: '' });
  const on = await host({ passLink: LINK, stripeKey: 'rk_test', stripeApi: stripe.api });
  try {
    assert.deepEqual(await (await fetch(off.url + '/pass')).json(), { on: false, url: '' });
    const cases = [
      [off, {}, [0, 0]],
      [on, {}, [0, 0]],
      [on, { name: 'Bo', pass: 'cs_test_good00000001' }, [5, 4]],
      [off, { name: 'Cy', finish: 9, wheels: 8 }, [9, 8]],
      [off, { name: 'Di', finish: 11, wheels: 10 }, [0, 0]],
    ];
    for (const [i, [s, login, want]] of cases.entries()) {
      const d = await driver(s.port, login);
      d.send({ t: 'queue', track: i, reverse: false, ...d.setup });
      const me = (await d.wait('room')).drivers.find((x) => x.id > 0);
      assert.deepEqual([me.finish, me.wheels], want);
      d.ws.close();
    }
  } finally { await off.h.stop(); await on.h.stop(); await stripe.close(); }
});

test('gift codes unlock the pass without Stripe, and guessing is capped', async () => {
  const s = await host({ passLink: '', stripeKey: '', freeCodes: 'friends-only-1, short' });
  const check = async (code) => { const r = await fetch(s.url + '/pass', { method: 'POST', body: code }); return r.ok ? r.json() : r.status; };
  try {
    assert.deepEqual(await check('Friends-Only-1'), { ok: true, gift: true });
    assert.equal((await check('short')).ok, false, 'codes that are easy to guess are ignored');
    assert.doesNotMatch(await (await fetch(s.url + '/pass')).text(), /friends/i);
    const d = await driver(s.port, { pass: 'friends-only-1' });
    d.send({ t: 'queue', track: 0, reverse: false, ...d.setup });
    assert.equal((await d.wait('room')).drivers.find((x) => x.id > 0).finish, 5);
    d.ws.close();
    let last;
    for (let i = 0; i < 40; i++) last = await check('wrong-guess-' + i);
    assert.equal(last, 503);
    s.advance(61000);
    assert.equal((await check('friends-only-1')).ok, true);
  } finally { await s.h.stop(); }
});

test('three labelled bots join a lone driver, finish, and post nothing', async () => {
  const s = await host({ houseBots: true });
  try {
    const d = await driver(s.port, {});
    d.send({ t: 'queue', track: 5, reverse: false, ...d.setup });
    await d.wait('room');
    s.h.pump();
    assert.equal([...s.h.rooms.values()][0].drivers.length, 1, 'people get a chance to join first');
    s.advance(9000);
    s.h.pump();
    const grid = (await d.wait('prepare')).drivers.filter((x) => x.id < 0);
    assert.equal(grid.length, 3);
    assert.ok(grid.every((x) => x.name.endsWith('(BOT)')));
    d.send({ t: 'loaded' });
    await d.wait('lights');
    const room = [...s.h.rooms.values()][0], me = room.drivers.find((x) => x.id > 0), bots = room.drivers.filter((x) => x.bot);
    s.advance(4800);
    for (let i = 0; i < 1500 && bots.some((b) => !b.result && !b.retired); i++) { s.advance(100); me.race.tick += 10; s.h.pump(); }
    assert.ok(bots.every((b) => b.result && b.result.ms > 30000 && b.result.ms < 200000), 'every bot finishes');
    const board = await (await fetch(s.url + '/top', { method: 'POST', body: JSON.stringify({ t: 'board', track: 5, reverse: false, kind: 0 }) })).json();
    assert.equal(board.total, 0);
    d.ws.close();
    for (let i = 0; i < 200 && s.h.rooms.size; i++) { s.advance(100); s.h.pump(); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(s.h.rooms.size, 0, 'bots do not keep an empty race open');
  } finally { await s.h.stop(); }
});

test('search engines get a title, a sitemap and a light page', async () => {
  const s = await host();
  const get = async (p) => { const r = await fetch(s.url + p); return [r.status, r.headers.get('content-type'), await r.text()]; };
  try {
    const home = (await get('/'))[2].slice(0, 2e6);
    assert.match(home, /<title>Slickvane: Free Online Car Racing Game in 3D<\/title>/);
    assert.match(home, /<meta name="description" content="[^"]{50,}"/);
    assert.match(home, /<h1>Slickvane<\/h1>/);
    const facts = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(home)[1]);
    assert.equal(facts.sameAs.length, 3);
    assert.match((await get('/robots.txt'))[2], /Sitemap: https:\/\/.+\/sitemap\.xml/);
    const llms = await get('/llms.txt');
    assert.equal(llms[0], 200);
    assert.match(llms[2], /^# Slickvane\r?\n/);
    assert.match((await get('/sitemap.xml'))[2], /<loc>https:\/\/.+\/about<\/loc>/);
    const about = await get('/about');
    assert.equal(about[0], 200);
    assert.ok(about[2].length < 1e5);
    assert.equal((await get('/share.jpg'))[1], 'image/jpeg');
  } finally { await s.h.stop(); }
});

test('upgrades and tune come along to the public queue, and bots match them', async () => {
  const s = await host({ houseBots: true });
  try {
    const d = await driver(s.port, { car: 2, build: [15, 9, 3], tune: 2 });
    d.send({ t: 'queue', track: 5, reverse: false, ...d.setup });
    await d.wait('room');
    s.advance(9000);
    s.h.pump();
    const grid = (await d.wait('prepare')).drivers, me = grid.find((x) => x.id > 0);
    assert.deepEqual([me.build, me.tune], [[15, 9, 3], 2]);
    assert.ok(grid.filter((x) => x.id < 0).every((x) => x.build.join() === '15,9,3' && x.car !== 2));
    d.send({ t: 'loaded' });
    await d.wait('lights');
    const room = [...s.h.rooms.values()][0], mine = room.drivers.find((x) => x.id > 0);
    assert.equal(mine.race.car.code, '15-9-3', 'the server simulates the upgraded car');
    d.ws.close();
    await Promise.all([['Bo', { build: [16, 0, 0] }], ['Cy', { build: [1, 1] }], ['Di', { build: 'max' }], ['Ed', { tune: 3 }]].map(([name, bad]) =>
      assert.rejects(driver(s.port, { name, ...bad }), /no welcome/, JSON.stringify(bad))));
    const old = await driver(s.port, { name: 'Fay' });
    old.send({ t: 'queue', track: 1, reverse: false, ...old.setup });
    assert.deepEqual((await old.wait('room')).drivers.find((x) => x.id > 0).build, [0, 0, 0], 'older pages still connect');
    old.ws.close();
  } finally { await s.h.stop(); }
});
