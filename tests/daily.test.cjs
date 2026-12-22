'use strict';
// The daily race: one route a day, paid once, and more for days in a row.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'Play.html'), 'utf8');
const from = page.indexOf('function dailyOf(');
const code = page.slice(from, page.indexOf('function Ns(s,t){', from));
const { dailyOf, dailyPay, dailyNext } = new Function(code + ';return{dailyOf,dailyPay,dailyNext}')();

test('every circuit and direction comes up once in 32 days', () => {
  const seen = new Set();
  for (let d = 20800; d < 20832; d++) {
    const r = dailyOf(d);
    assert.ok(Number.isInteger(r.track) && r.track >= 0 && r.track < 16);
    seen.add(r.track + '-' + r.reverse);
  }
  assert.equal(seen.size, 32);
});

test('pays once a day, grows with the streak, stops growing at day 7 and resets after a miss', () => {
  const save = {};
  assert.equal(dailyNext(save, 100), 400);
  assert.equal(dailyPay(save, 100), 400);
  assert.equal(dailyPay(save, 100), 0);
  assert.equal(dailyNext(save, 101), 500);
  for (let d = 101; d < 110; d++) assert.equal(dailyPay(save, d), Math.min(1000, 400 + 100 * (d - 100)));
  assert.equal(save.daily.streak, 10);
  assert.equal(dailyPay(save, 105), 0);
  assert.equal(dailyPay(save, 111), 400);
  assert.equal(save.daily.streak, 1);
});
