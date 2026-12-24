/* node pc/web/js/heading.test.mjs：追「正前方」漂到哪裡（heading.js），和它接到球拍、出球之後的效果。 */
import { HEADING, HeadingTracker, sideways } from './heading.js';
import { RacketInput, CALIB } from './input.js';
import { COURT, physicsHit } from './sim.js';

let failures = 0;
const check = (ok, text) => { console.log(`  ${ok ? 'ok:  ' : 'FAIL:'} ${text}`); if (!ok) failures++; };
const wrap = (a) => a - 360 * Math.round(a / 360), RAD = Math.PI / 180;
const at = (l, p) => [...l].sort((a, b) => a - b)[Math.floor((l.length - 1) * p)];
function noise(seed) {                                       // 常態分布的亂數
  let s = seed >>> 0;
  const u = () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}
/* 一個人打 n 拍：每拍漂 drift 度，habit 是引拍時拍面的習慣偏角，aim(k) 是第 k 拍想打的方向 */
function play(seed, n, { drift = 0.5, habit = -20, aim = null, face = true, tracker = new HeadingTracker(), from = 0 } = {}) {
  const g = noise(seed), err = [];
  let real = from;
  for (let k = 0; k < n; k++) {
    real += drift;
    const want = aim ? aim(k) : 20 * g();
    const guess = tracker.x[0] + tracker.x[1];
    err.push(wrap(guess - real));
    tracker.update(wrap(real + want + 8 * g()), face ? wrap(real + habit + 18 * g()) : null, 0.7);
  }
  return { tracker, err, real };
}
const many = (f) => Array.from({ length: 60 }, (_, k) => f(k + 1));

console.log('[漂移] 每揮一拍正前方就多轉一點');
{
  // 界限留在實測（−1.2°、−2.5°、4.0°，中位數 3～5°）之上一點：以前的平均法，每拍漂 0.5° 就固定慢 8°
  for (const [name, limit, o] of [['一般', 2, { habit: -5 }], ['引拍時拍面偏左 20°', 3.5, {}], ['漂得快、往左、習慣也相反', 5, { drift: -0.8, habit: 15 }]]) {
    const tail = many((s) => play(s, 80, o).err.slice(20)).flat();
    check(Math.abs(at(tail, 0.5)) < limit && at(tail.map(Math.abs), 0.5) < limit + 2.5, `${name}：20 拍之後固定偏差 ${at(tail, 0.5).toFixed(1)}°，誤差中位數 ${at(tail.map(Math.abs), 0.5).toFixed(1)}°`);
  }
  const still = many((s) => play(s, 80, { drift: 0 }).err).flat();
  check(at(still.map(Math.abs), 0.9) < 10, `沒有漂移時不會自己亂跑：九成在 ${at(still.map(Math.abs), 0.9).toFixed(0)}° 以內`);
  const rate = at(many((s) => play(s, 80).tracker.x[1]), 0.5);
  check(Math.abs(rate - 0.5) < 0.15, `學到每拍漂 ${rate.toFixed(2)}°（真的是 0.5°）`);
}

console.log('[意圖] 故意連續往同一邊打，不是漂移');
{
  const six = (k) => (k >= 30 && k < 36 ? -35 : 0);
  const pulled = (face) => at(many((s) => play(s, 37, { aim: six, face }).err.at(-1) - play(s, 37, { aim: () => 0, face }).err.at(-1)), 0.5);
  const both = pulled(true), one = pulled(false);
  check(Math.abs(both) < 13 && Math.abs(both) < 0.8 * Math.abs(one), `連續 6 拍往左 35°：正前方只被帶走 ${both.toFixed(0)}°（不看引拍的拍面會是 ${one.toFixed(0)}°）`);
}

console.log('[重新對準] 和正前方整個錯掉');
{
  const { tracker, real } = play(3, 60);
  const learned = Math.abs(tracker.bias - real) < 12 && Math.abs(tracker.x[2] + 20) < 10;
  tracker.restart();
  check(real > 25 && learned && tracker.x.join() === new HeadingTracker().x.join() && tracker.P.join() === new HeadingTracker().P.join(), '按一下按鈕：全部從頭學（每次握法和站的角度都不同）');
  const t = new HeadingTracker(), seen = [];
  for (const a of [172, -178, 176, -175]) { seen.push(Math.abs(t.bias)); t.update(a, null, 0.8); }
  check(Math.max(...seen) < 1 && Math.abs(Math.abs(t.bias) - 180) < 8, `連續 4 拍都在背後，第 4 拍才改信：${t.bias.toFixed(0)}°`);
  const u = new HeadingTracker();
  for (const a of [100, -120, 170, -80, 95, -160]) u.update(a, null, 0.8);
  check(Math.abs(u.bias) < 1, '亂揮（方向不一致）：不會跟著跑');
  const w = new HeadingTracker(); w.x[1] = 0.5;
  for (let k = 0; k < 10; k++) w.update(50, 50, HEADING.minPower - 0.01);
  check(Math.abs(w.bias - 5) < 1e-9, '輕輕揮：方向不拿來量，但每拍的漂移照算');
  const P = play(9, 300).tracker.P, det = P[0][0] * P[1][1] - P[0][1] ** 2;
  check(P.every((row, i) => row[i] >= 0 && row.every((v, j) => Math.abs(v - P[j][i]) < 1e-9)) && det > 0, '300 拍之後，共變異數仍然對稱、正定');
}

console.log('[左右算幾度] 大角度慢慢收回來，不能突然變');
{
  const all = Array.from({ length: 361 }, (_, k) => sideways(k - 180));
  check([-45, -20, 0, 20, 45].every((a) => Math.abs(sideways(a) - a) < 1e-9), '45° 以內照算');
  check(all.slice(1).every((v, k) => Math.abs(v - all[k]) <= 1.001), '量到的方向差 1°，出球最多差 1°（以前 60° 前後會從 60° 跳到 24°）');
  check(sideways(67) > 30 && sideways(67) < 42 && sideways(82) > 25 && sideways(82) < 36 && Math.abs(sideways(180)) < 1e-9, `量到 67°、82° 算 ${sideways(67).toFixed(0)}°、${sideways(82).toFixed(0)}°，正後方是直球`);
}

console.log('[球拍] 畫面、判定、出球用同一個扣掉漂移的正前方');
for (const idx of [0, 1]) {
  const r = new RacketInput(idx), s = idx ? -1 : 1, z = (deg) => [Math.cos(deg * RAD / 2), 0, 0, Math.sin(deg * RAD / 2)];
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3], a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1], a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
  Object.assign(r, { calib: CALIB.DONE, yaw0: 0, peakFull: 1200, info: { fw: 25 } });
  const flat = z(90), up = mul(z(-90), [Math.SQRT1_2, -Math.SQRT1_2, 0, 0]);          // 拍頭朝螢幕；舉高、藍色面朝螢幕
  let got = null, t = 1000; r.onSwing = (p) => { got = p; };
  /* 陀螺儀已經往右漂了 turn 度，玩家想往右打 aim 度 */
  const swing = (turn, aim, { habit = 0, peak = 1100 } = {}) => {
    const pose = mul(z(-turn - habit), up), hit = mul(z(-turn - aim), up), a = (-turn - aim) * RAD, w = [-Math.sin(a), Math.cos(a), 0].map((v) => Math.round(v * peak));
    t += 2000; const q = (p) => p.map((v) => Math.round(v * 1e4)).join(',');
    for (let ms = -400; ms <= 20; ms += 20) r.handleLine(`Q,${t + ms},${q(ms < -100 ? pose : hit)},${ms < -100 ? 100 : 900},1000`, t + ms);
    r.handleLine(`G,${t + 20},0,0,0,-1,-1,-1,-1,0,20`, t + 20);
    r.handleLine(`H,${t + 20},${peak},${w.join(',')},${q(hit)},3000,lagms=4,pcus=100`, t + 20);
    return Math.atan2(got.dir[1], got.dir[0]) / RAD;
  };
  let turn = 0;
  for (let k = 0; k < 60; k++) swing(turn += 0.6, [0, -25, 20, 0, -15, 25][k % 6]);
  const front = r.racketAxes(mul(z(-turn), flat)).dir, left = swing(turn += 0.6, -35);
  check(Math.abs(Math.atan2(front[0] * s, -front[2] * s) / RAD) < 5, `玩家 ${idx + 1}：漂了 ${turn.toFixed(0)}° 之後，拍頭指著螢幕，畫面上也朝前（差 ${(Math.atan2(front[0] * s, -front[2] * s) / RAD).toFixed(1)}°）`);
  check(Math.abs(left + 35) < 6, `玩家 ${idx + 1}：這時往左揮 35°，遊戲算 ${left.toFixed(0)}°`);
  check(Math.abs(got.turn - turn) < 6, `玩家 ${idx + 1}：紀錄寫著扣掉 ${got.turn.toFixed(0)}°`);
  r.track.restart(); r.peakFull = 1200;
  const soft = swing(0, -30, { peak: 760 });
  check(got.power > 0.4 && got.power < 0.55 && Math.abs(soft + 30) < 3, `力道 ${got.power.toFixed(2)}、往左 30°：左右不打折（${soft.toFixed(0)}°）`);
  r.track.restart();
  for (let k = 0; k < 30; k++) swing(0, 0, { habit: 25 });
  check(r.track.x[2] > 15 && r.track.x[2] < 30 && Math.abs(r.track.bias) < 6, `引拍時拍面偏右 25°：學到習慣 ${r.track.x[2].toFixed(0)}°，沒當成漂移（${r.track.bias.toFixed(0)}°）`);
  const fresh = () => r.track.x.join() === new HeadingTracker().x.join();
  r.checkReboot(0);
  check(fresh(), '球拍重開機：從頭學');
  r.track.x[0] = 30; r.load();
  check(fresh(), '換一支球拍：從頭學');
}

console.log('[左右落點] 站在邊邊也能打到另一邊');
{
  const land = (x, az, power = 0.7, assist = 0.3) => {
    const dir = [Math.cos(12 * RAD) * Math.cos(az * RAD), Math.cos(12 * RAD) * Math.sin(az * RAD), Math.sin(12 * RAD)];
    return physicsHit([x, 2.2, 3.4], 1, { dir, power, assist, headY: 0.9 }, 1, [0, -2, 4]).pr.land;
  };
  const cross = land(1.6, -35), line = land(1.6, 0), other = land(-1.6, 35), wild = land(1.6, 60);
  const far = physicsHit([-1.6, 2.2, -3.4], -1, { dir: [Math.cos(12 * RAD) * Math.cos(35 * RAD), -Math.cos(12 * RAD) * Math.sin(35 * RAD), Math.sin(12 * RAD)], power: 0.7, assist: 0.3, headY: 0.9 }, 1, [0, -2, -4]).pr.land;
  check(cross[0] < -1 && cross[0] > -COURT.halfWid, `球在右邊、往左揮 35°：落在左邊 ${cross[0].toFixed(1)} m`);
  check(other[0] > 1 && other[0] < COURT.halfWid, `球在左邊、往右揮 35°：落在右邊 ${other[0].toFixed(1)} m`);
  check(Math.abs(line[0] - 1.6) < 0.2, `直直揮就是直線球（${line[0].toFixed(1)} m）`);
  check(wild[0] > COURT.halfWid + 0.5, `已經在右邊、還往外揮 60°：照樣出界（${wild[0].toFixed(1)} m）`);
  check(Math.abs(far[0] + cross[0]) < 0.01 && Math.abs(far[2] + cross[2]) < 0.01, `對面的玩家也一樣（落在 ${far[0].toFixed(1)} m，左右相反）`);
  const wide = land(1.6, 25);
  check(wide[0] <= COURT.halfWid, `在右邊、稍微往外 25°：輔助會拉回界內（${wide[0].toFixed(1)} m）`);
  const run = Math.abs(cross[0] - line[0]);
  check(run > 2.6, `同一顆球，直線和對角的落點差 ${run.toFixed(1)} m，對手要跑`);
}
console.log(failures ? `${failures} 項失敗` : '全部通過');
process.exit(failures ? 1 : 0);
