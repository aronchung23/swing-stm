import test from 'node:test';
import assert from 'node:assert/strict';
import { STANCE, GRIP_TO_CENTER, chestCenter, wantedWeight, stanceWeight } from './stance.js';

const game = (pl = {}, g = {}) => ({ time: 10, stopped: null, blockable: () => false, players: [{ x: 1, z: 4, swingT: 0, ...pl }, { x: 0, z: -4, swingT: 0 }], ...g });

test('待機時手在胸前，不管拍頭朝哪裡', () => {
  for (const dir of [[0, 1, 0], [0, 0, -1], [0, -1, 0], [-1, 0, 0]]) for (const i of [0, 1]) {
    const p = { x: 1, z: 4 }, c = chestCenter(i, p, dir), hand = c.map((v, k) => v - dir[k] * GRIP_TO_CENTER);
    assert.ok(hand[1] > 0.95 && hand[1] < 1.25, `手高 ${hand[1]}`);
    assert.equal(Math.sign(hand[2] - p.z), i === 0 ? -1 : 1);           // 在身體前面
    assert.equal(Math.sign(hand[0] - p.x), i === 0 ? 1 : -1);           // 在自己的右手邊
    assert.ok(c[1] > 0.4);
  }
});
test('拿著不動留在胸前；揮拍、停球、剛打到用判定的位置', () => {
  assert.equal(wantedWeight(game(), 0, { gyro: 40 }), 0);
  assert.equal(wantedWeight(game(), 0, { gyro: 400 }), 1);
  assert.equal(wantedWeight(game({}, { stopped: { i: 0 } }), 0, { gyro: 0 }), 1);
  assert.equal(wantedWeight(game({}, { stopped: { i: 1 } }), 0, { gyro: 0 }), 0);
  assert.equal(wantedWeight(game({ lastHit: { t: 9.9 } }), 0, { gyro: 0 }), 1);
});
test('球快到時先到判定的位置，球還遠或是自己剛打出去就留在胸前', () => {
  const at = (eta, g = {}) => wantedWeight(game({ intercept: { time: 10 + eta } }, { phase: 'rally', lastHitter: 1, ...g }), 0, { gyro: 0 });
  assert.equal(at(0.6), 0);
  assert.equal(at(0.15), 1);
  assert.ok(at(0.3) > 0 && at(0.3) < 1);
  assert.equal(at(0.15, { lastHitter: 0 }), 0);
});
test('舉起來快、收回去慢，不會瞬移', () => {
  for (const dt of [1 / 60, 1 / 144]) {
    const s = {};
    for (let t = 0; t < 0.08; t += dt) stanceWeight(s, 1, dt);
    assert.ok(s.w > 0.97);
    const before = s.w;
    assert.equal(stanceWeight(s, 0, dt), before);
    for (let t = 0; t < 0.2; t += dt) stanceWeight(s, 0, dt);
    assert.ok(s.w > 0.3 && s.w < 0.9);
    for (let t = 0; t < 0.8; t += dt) stanceWeight(s, 0, dt);
    assert.ok(s.w < 0.03);
  }
});
