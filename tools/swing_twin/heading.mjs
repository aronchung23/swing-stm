/* heading.mjs - 用真人的紀錄檢查「正前方」追得準不準、左右打不打得過去（heading.js、sim.js 的 azGain）。
 *
 * 每一段（兩次對準螢幕之間）用同一個 RacketInput 從頭重播：姿態 trail 和 H 封包照順序送進去，跟遊戲裡一樣一拍一拍地學。
 * 真值是事後前後都看的平滑漂移（揮動方向和引拍拍面各算一次再平均），遊戲當時不可能知道後面的資料。
 * 用法：node tools/swing_twin/heading.mjs [--since=unix秒] [--verbose] */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadRows, extractSwings, calibrate, swingYaw0 } from './data.mjs';
import { makeRacket } from './twin.mjs';
import { qRotate } from '../../pc/web/js/input.js';
import { physicsHit, COURT } from '../../pc/web/js/sim.js';

const DEG = Math.PI / 180, wrap = (a) => a - 360 * Math.round(a / 360);
const at = (list, p) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * p)];
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d;
const LOG = join(dirname(fileURLToPath(import.meta.url)), '../../pc/logs/swings.jsonl');

/* 12/23 以前的做法：最近約 12 拍的向量平均，永遠慢半拍 */
export function oldBias(list, get) {
  let v = [0.5, 0];
  return list.map((s) => {
    const b = Math.atan2(v[1], v[0]) / DEG, w = s.power ** 2, a = get(s) * DEG;
    v = [v[0] * (1 - 0.08 * w) + w * Math.cos(a), v[1] * (1 - 0.08 * w) + w * Math.sin(a)];
    return b;
  });
}

/* 前後都看的穩健平滑，只用 ok 的那幾拍 */
function smooth(y, ok, width = 9) {
  const out = y.map((_, i) => {
    const w = y.map((v, k) => (ok[k] ? Math.exp(-0.5 * ((k - i) / width) ** 2) : 0));
    let a = Math.atan2(y.reduce((s, v, k) => s + (w[k] && w[k] * Math.sin(v * DEG)), 0), y.reduce((s, v, k) => s + (w[k] && w[k] * Math.cos(v * DEG)), 0)) / DEG;
    for (let n = 0; n < 15; n++) {
      let sum = 0, all = 1e-9;
      y.forEach((v, k) => { if (!w[k]) return; const e = wrap(v - a), q = w[k] / (1 + (e / 15) ** 2); sum += q * e; all += q; });
      a += sum / all;
    }
    return a;
  });
  return out;
}

/* 兩次對準之間是一段：對準時的螢幕方位（yaw0 加回當時扣掉的漂移）不變 */
export function sessions(since = 1797870000) {
  const segs = [];
  for (const c of calibrate(extractSwings(loadRows(LOG), { since }))) {
    let seg = null;
    for (const s of c.swings) {
      const y = swingYaw0(s, c.rBody);
      if (y === null || !s.trail || s.p !== 0) continue;
      const zero = y + s.turn * DEG;
      if (!seg || Math.abs(wrap((zero - seg.zero) / DEG)) > 3) segs.push(seg = { zero, swings: [] });
      seg.swings.push(s);
    }
  }
  return segs.filter((g) => g.swings.filter((s) => s.power > 0.3).length >= 18);
}

/* 重播一段。shift(k)：第 k 拍故意多打偏幾度（檢查會不會被當成漂移） */
export function replay(seg, shift = () => 0) {
  const r = makeRacket(seg.swings[0]), out = [];
  r.yaw0 = seg.zero;
  let clock = 0;
  const q = (a) => a.map((v) => Math.round(v)).join(',');
  seg.swings.forEach((s, k) => {
    const T = clock += 2000, H = T + (s.age ?? 30), d = shift(k) * DEG;
    // 只轉揮拍那一刻（引拍的姿態不動）：往右為正，世界座標是順時針
    const c = Math.cos(d), n = Math.sin(d), w = [c * s.w[0] + n * s.w[1], -n * s.w[0] + c * s.w[1], s.w[2]];
    const [a, b] = [Math.cos(-d / 2), Math.sin(-d / 2)], [w0, x, y, z] = s.rawQ, turned = [a * w0 - b * z, a * x - b * y, a * y + b * x, a * z + b * w0];
    for (const [ms, ...p] of s.trail) if (ms <= H - T) r.handleLine(`Q,${T + ms},${q(p.slice(0, 4))},${p[4]},1000`, T + ms);
    r.lastSwing = r.recognized = null; r.peakFull = s.full ?? r.peakFull;
    let got = null; r.onSwing = (p) => { got = p; };
    const odd = r.track.odd.length;
    r.handleLine(`G,${H},${s.stroke},0,0,${(s.gd ?? [-1, -1, -1, -1]).join(',')},0,${s.age ?? 30}`, H);
    r.handleLine(`H,${H},${s.peak},${q(w)},${q(turned)},${Math.round((s.acc ?? 1) * 1000)},lagms=4,pcus=120`, H);
    if (!got) return;
    const near = s.trail.reduce((m, t) => (Math.abs(t[0] + 290) < Math.abs(m[0] + 290) ? t : m)), f = r.toLocal(qRotate(near.slice(1, 5).map((v) => v / 1e4), r.nBody), seg.zero);
    out.push({ s, got, power: got.power, odd, turn: got.turn, swing: wrap(Math.atan2(got.rawDir[1], got.rawDir[0]) / DEG + got.turn), back: got.headVel[1] < 0,
      face: Math.abs(near[0] + 290) <= 20 && Math.hypot(f[0], f[1]) > 0.35 ? Math.atan2(-f[1], f[0]) / DEG : null });
  });
  return out;
}

export function truth(rows) {
  const ok = rows.map((o) => o.power > 0.3 && !o.back), swing = smooth(rows.map((o) => o.swing), ok);
  const face = smooth(rows.map((o) => o.face ?? 0), rows.map((o, k) => ok[k] && o.face !== null));
  const off = at(rows.map((_, k) => wrap(face[k] - swing[k])), 0.5);
  return swing.map((a, k) => a + 0.5 * wrap(face[k] - off - a));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const segs = sessions(+arg('since', 1797870000)), err = { '以前（最近 12 拍平均）': [], '現在（heading.js）': [] }, dragged = [], land = {};
  for (const seg of segs) {
    const rows = replay(seg), real = truth(rows), old = oldBias(rows, (o) => o.swing);
    rows.forEach((o, k) => {
      if (o.power <= 0.3 || o.back) return;
      err['以前（最近 12 拍平均）'].push(wrap(old[k] - real[k])); err['現在（heading.js）'].push(wrap(o.turn - real[k]));
      const b = o.s.ball;
      if (!b || o.s.outcome?.k !== 'hit' || !o.s.outcome.raw || o.s.phase !== 'rally') return;
      const want = wrap(o.swing - real[k]), h = Math.hypot(o.got.dir[0], o.got.dir[1]);
      for (const [name, az] of [['以前', null], ['現在', 1]]) {
        const ph = wrap(o.swing - old[k]) * DEG, side = Math.atan2(Math.sin(ph), Math.abs(Math.cos(ph))) * Math.min(1, o.power / 0.6);
        const dir = az ? o.got.dir : [h * Math.cos(side * 0.5 / 0.7), h * Math.sin(side * 0.5 / 0.7), o.got.dir[2]];
        const { pr } = physicsHit([b[0], o.s.outcome.y, b[2]], 1, { ...o.got, dir, assist: o.s.assist }, 0.8, b.slice(3)), [x, , z] = pr.land;
        (land[name] ??= []).push({ x, want, ball: b[0], in: pr.netY > COURT.netH && Math.abs(x) <= COURT.halfWid && Math.abs(z) <= COURT.halfLen });
      }
    });
    if (process.argv.includes('--verbose')) console.log(rows.length, '拍：漂移', real.filter((_, k) => k % 12 === 0).map(Math.round).join(' '), '｜估計', rows.filter((_, k) => k % 12 === 0).map((o) => Math.round(o.turn)).join(' '), '｜每拍', rows.at(-1).got && '');
    // 連續 6 拍故意往左 35°：下一拍的正前方被帶走幾度
    for (let a = 10; a < rows.length - 7; a += 12) {
      const moved = replay(seg, (k) => (k >= a && k < a + 6 ? -35 : 0));
      if (moved.length === rows.length) dragged.push(wrap(moved[a + 6].turn - rows[a + 6].turn));
    }
  }
  console.log(`${segs.length} 段，${segs.reduce((n, g) => n + g.swings.length, 0)} 拍`);
  for (const [name, e] of Object.entries(err)) console.log(name.padEnd(16), `固定偏差 ${at(e, 0.5).toFixed(1)}°，誤差中位數 ${at(e.map(Math.abs), 0.5).toFixed(1)}°，九成在 ${at(e.map(Math.abs), 0.9).toFixed(0)}° 以內`);
  console.log(`連續 6 拍故意往左 35°，正前方被帶走 ${at(dragged, 0.5).toFixed(0)}°（中位數）`);
  for (const [name, l] of Object.entries(land)) {
    const cross = l.filter((o) => o.ball > 0.5 && o.want < -25), other = l.filter((o) => o.ball < -0.5 && o.want > 25);
    console.log(name, `進場 ${l.filter((o) => o.in).length}/${l.length}｜球在右邊往左揮 ${cross.length} 拍，落到左半場 ${cross.filter((o) => o.x < -0.3).length}，左角 ${cross.filter((o) => o.x < -1.3).length}｜球在左邊往右揮 ${other.length} 拍，落到右半場 ${other.filter((o) => o.x > 0.3).length}｜落點離中線平均 ${(l.reduce((s, o) => s + Math.abs(o.x), 0) / l.length).toFixed(2)} m`);
  }
}
