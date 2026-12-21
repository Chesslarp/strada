// Solo leaderboard (POST /top) and the live player count (/here, /players).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer, Physics } = require('./helpers.cjs');

const post = async (srv, body, path = '/top') => {
  const res = await fetch(srv.http + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
// Full throttle with no steering: slow, but it scrapes round to the finish.
const run = (extra = {}) => ({
  track: 0, reverse: false, mode: 'trial', event: -1, bots: null, car: 1, build: [0, 0, 0], tune: 0, races: 0,
  assist: 2, driftStyle: 0, difficulty: 0, traffic: 0,
  inputs: [Physics.packInput({ gas: 1 }), 64000], ...extra,
});

test('a solo run posts without connecting, and forged or bad runs do not', async () => {
  const srv = await startTestServer();
  try {
    const first = await post(srv, { t: 'run', name: 'Ada', run: run() });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.rank, 1);
    assert.equal(first.body.pb, true);
    assert.match(first.body.token, /^[0-9a-f]{64}$/);
    const again = await post(srv, { t: 'run', name: 'Ada', token: first.body.token, run: run() });
    assert.equal(again.body.ms, first.body.ms, 'the replay is exact');
    assert.equal(again.body.total, 1, 'one row for each driver');

    assert.equal((await post(srv, { t: 'run', name: 'Ada', run: run() })).status, 409, 'name belongs to another token');
    assert.equal((await post(srv, { t: 'run', name: 'Bo', run: run({ inputs: [1023, 50] }) })).status, 422, 'unfinished run');
    assert.equal((await post(srv, { t: 'run', name: 'Bo', run: run({ build: [99, 0, 0] }) })).status, 400);
    assert.equal((await post(srv, { t: 'run', name: 'Bo', run: run({ bots: [true, 50, 0] }) })).status, 400);
    assert.equal((await post(srv, 'x'.repeat(950000))).status, 413);

    const board = await post(srv, { t: 'board', track: 0, reverse: false, kind: 0 });
    assert.deepEqual(board.body.rows.map((r) => [r.name, r.ms]), [['Ada', first.body.ms]]);
    assert.equal((await post(srv, { t: 'board', track: 0, reverse: true, kind: 0 })).body.total, 0);
  } finally {
    await srv.stop();
  }
});

test('the players page counts open games and forgets the ones that leave', async () => {
  const srv = await startTestServer();
  const count = async () => Number((await (await fetch(srv.http + '/players')).text()).match(/<b>(\d+)<\/b>/)[1]);
  try {
    assert.equal(await count(), 0);
    assert.equal((await post(srv, 'player01 racing', '/here')).status, 204);
    assert.equal((await post(srv, 'player01 menu', '/here')).status, 204);
    assert.equal((await post(srv, 'player02 menu', '/here')).status, 204);
    assert.equal(await count(), 2);
    await post(srv, 'player02 gone', '/here');
    assert.equal(await count(), 1);
    srv.advance(60000);
    assert.equal(await count(), 0);
    assert.equal((await post(srv, '<script>', '/here')).status, 400);
  } finally {
    await srv.stop();
  }
});
