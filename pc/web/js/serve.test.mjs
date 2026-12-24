import test from 'node:test';
import assert from 'node:assert/strict';
import { Game } from './sim.js';
import { GRIP_TO_CENTER } from './stance.js';
import { SERVE, place, direct, serving, stand, ballAt, dropHeight, humanGrip, aiSwing, serveClock, ease } from './serve.js';

const ARM = 0.66;                                                  // scene.js 兩節手臂的總長
const gap = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]));
/* 側身之後，肩膀在哪裡 [右, 上, 前]；right 是右肩 */
const shoulder = (right) => { const s = right ? 0.18 : -0.18, c = Math.cos(SERVE.turn), n = Math.sin(SERVE.turn); return [s * c, 1.32, -s * n]; };

const random = (a) => () => { a = (a * 1103515245 + 12345) & 0x7fffffff; return a / 0x80000000; };      // 固定的亂數，每次結果一樣

function match(ai, seconds, onStep, seed = 1) {
  const g = new Game({ rng: random(seed) });
  g.ai = ai;
  g.reset();
  for (let t = 0; t < seconds; t += 1 / 60) { g.step(1 / 60); onStep(g); }
  return g;
}

test('電腦打到球的那一刻，拍心就在球的位置', () => {
  const { grip, dir } = aiSwing(0);
  assert.ok(gap(grip.map((v, k) => v + dir[k] * GRIP_TO_CENTER), ballAt(true)) < 1e-9);
});
test('電腦整段動作手都搆得到，拍頭不碰地，也不會瞬移', () => {
  let prev = null;
  for (let t = -0.7; t < 0.6; t += 1 / 240) {
    const { grip, dir } = aiSwing(t), head = grip.map((v, k) => v + dir[k] * (GRIP_TO_CENTER + 0.13));
    assert.ok(gap(grip, shoulder(true)) < ARM, `${t.toFixed(2)} 秒手伸太長`);
    assert.ok(head[1] > 0.02, `${t.toFixed(2)} 秒拍頭在地板下面`);
    if (prev) assert.ok(gap(prev, head) * 240 < 30, `${t.toFixed(2)} 秒拍頭 ${(gap(prev, head) * 240).toFixed(0)} m/s`);
    prev = head;
  }
});
test('放手後自由落下，打到時剛好在判定的高度', () => {
  assert.equal(dropHeight(0), 0);
  assert.ok(Math.abs(dropHeight(SERVE.release) - 0.5 * 9.81 * SERVE.release ** 2) < 1e-12);
  assert.equal(dropHeight(2), dropHeight(SERVE.release));                        // 還沒放手就停在手上
  for (let t = 0; t < SERVE.release; t += 0.01) assert.ok(dropHeight(t + 0.01) > dropHeight(t));
});
test('真人不管球拍指哪裡，兩隻手都搆得到；揮的時候手在腰的高度', () => {
  for (const dir of [[0, 1, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [1, 0, 0], [0.5, 0.5, 0.7]]) for (const swing of [0, 0.5, 1]) {
    const hand = humanGrip(dir, swing);
    assert.ok(gap(hand, shoulder(true)) < ARM);
    assert.ok(hand[1] > 0.85 && hand[1] < 1.2, `手高 ${hand[1].toFixed(2)}`);
  }
  for (const who of ['human', 'ai']) {
    const show = who === 'human' ? SERVE.show : [0, dropHeight(1), 0];
    const hand = ballAt(who === 'ai').map((v, k) => v + show[k] + SERVE.fingers[who][k]);
    assert.ok(gap(hand, shoulder(false)) < ARM, `${who} 左手差 ${(gap(hand, shoulder(false)) - ARM).toFixed(2)} m`);
  }
});
test('兩邊的人是鏡像', () => {
  assert.deepEqual(place(0, { x: 1, z: 4 }, [0.3, 1, 0.5]), [1.3, 1, 3.5]);
  assert.deepEqual(place(1, { x: -1, z: -4 }, [0.3, 1, 0.5]), [-1.3, 1, -3.5]);
  assert.deepEqual(direct(0, [0, 0, 1]).map((v) => v + 0), [0, 0, -1]);
  assert.deepEqual(direct(1, [0, 0, 1]).map((v) => v + 0), [0, 0, 1]);
  assert.deepEqual(stand(true), SERVE.body.ai);
});
test('只有發球的人、只在發球前後做；對打和練習高拋不受影響', () => {
  let served = 0, rally = 0;
  match([true, true], 60, (g) => {
    for (const i of [0, 1]) {
      const on = serving(g, i), hit = g.players[i].lastHit;
      if (g.phase === 'serve') assert.equal(on, g.server === i);
      else if (on) assert.ok(hit.serve && g.time - hit.t < SERVE.after);
      served += on; rally += !on;
    }
  });
  assert.ok(served > 100 && rally > 1000);
  const g = { phase: 'serve', server: 0, time: 1, players: [{}, {}], nextBall: { y: 2.4 } };
  assert.equal(serving(g, 0), false);
  assert.equal(serving({ ...g, nextBall: { y: 1.05, aim: { x: 0 } } }, 0), false);
  assert.equal(serving({ ...g, nextBall: { y: 1.05 } }, 0), true);
});
test('倒數走到 0 才打；自己發球後、對方回來之前已經收好姿勢', () => {
  let last = null, checked = 0, soonest = Infinity;
  for (const seed of [1, 2, 3, 4, 5]) match([true, true], 120, (g) => {
    const i = g.server;
    if (g.phase === 'serve') last = { i, clock: serveClock(g, i) };
    else {
      if (last) { assert.ok(last.clock > -0.05 && last.clock <= 0, `打出去時還剩 ${last.clock}`); checked++; last = null; }
      const p = g.players[i];
      if (p.lastHit && !p.lastHit.serve && g.serveAt?.i === i) { soonest = Math.min(soonest, p.lastHit.t - g.serveAt.t); g.serveAt = null; }
      if (p.lastHit?.serve) g.serveAt = { i, t: p.lastHit.t };
    }
  }, seed);
  assert.ok(checked > 30, `只看到 ${checked} 次發球`);
  const left = Math.exp(-(soonest - SERVE.after) / SERVE.out);
  assert.ok(left < 0.02, `最快 ${soonest.toFixed(2)} 秒後就要打下一拍，姿勢還剩 ${(left * 100).toFixed(1)}%`);
});
test('靠近的速度跟畫面更新率無關', () => {
  const run = (hz) => { let v = 0; for (let k = 0; k < hz / 5; k++) v = ease(v, 1, 1 / hz, SERVE.in); return v; };
  assert.ok(Math.abs(run(60) - run(240)) < 1e-9);
});
