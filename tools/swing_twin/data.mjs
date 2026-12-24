/* data.mjs - 從 pc/logs/swings.jsonl 取出真人揮拍，還原每一段的校正，給數位分身重播用。
 *
 * 每一下揮拍的紀錄有板子在峰值送出的原始資料 raw = [峰值 dps, wx, wy, wz（世界座標 dps）, q×1e4]、
 * 拍頭高度 headY、量到的方向 rawDir（玩家座標）、偵測延遲 age。紀錄裡沒有校正值，所以反推：
 *   rBody（拍桿是板子的哪個軸）：headY = (q·rBody·q*) 的鉛直分量，對整段做最小平方；
 *   yaw0（螢幕在哪個方位）：rawDir 是同一個拍頭速度轉到玩家座標的結果，兩者的水平方位角相差就是 yaw0，
 *     每一下都能精確算出來（方向可靠的揮拍才有）。 */
import { readFileSync } from 'node:fs';
import { qRotate } from '../../pc/web/js/input.js';

const norm = (a) => Math.hypot(...a);
const normalize = (a) => { const n = norm(a) || 1; return a.map((x) => x / n); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/* 電腦突然斷電時，檔案最後會留下寫到一半的行（12/23 22:20 有一行全是 0）：讀不懂的行跳過 */
export function loadRows(path) {
  const read = (l) => { try { return JSON.parse(l.replace(/\0/g, '')); } catch { return null; } };
  return readFileSync(path, 'utf8').split('\n').map(read).filter(Boolean).sort((a, b) => a.t - b.t);
}

/* 解 3x3 線性方程（高斯消去） */
function solve3(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) if (r !== c) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[3] / row[i]);
}

/* 由一串 (q, headY) 用最小平方求 rBody；回傳單位向量與殘差 */
export function fitRBody(samples) {
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
  for (const { q, headY } of samples) {
    const [w, x, y, z] = q;
    const row = [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
    for (let i = 0; i < 3; i++) { b[i] += row[i] * headY; for (let j = 0; j < 3; j++) A[i][j] += row[i] * row[j]; }
  }
  const r = normalize(solve3(A, b));
  const res = samples.map(({ q, headY }) => qRotate(q, r)[2] - headY);
  return { r, rms: Math.sqrt(res.reduce((s, e) => s + e * e, 0) / (res.length || 1)), res };
}

/* 一下揮拍的 yaw0（只有方向可靠、水平分量夠大的揮拍才有） */
export function swingYaw0(sw, rBody) {
  const q = sw.q, w = sw.w;
  const vel = normalize(cross(w, qRotate(q, rBody)));
  const perp = Math.min(1, norm(cross(w, qRotate(q, rBody))) / (norm(w) || 1));
  if (perp < 0.35 || Math.hypot(vel[0], vel[1]) < 0.3) return null;
  const hLocal = Math.hypot(sw.rawDir[0], sw.rawDir[1]);
  if (hLocal < 0.3) return null;
  return wrap(Math.atan2(vel[1], vel[0]) - Math.atan2(-sw.rawDir[1], sw.rawDir[0]));
}

/* 取出揮拍：每一下附上它後面的結果（hit / whiff）與所屬的發球機組別、第幾顆 */
export function extractSwings(rows, { since = 0, until = Infinity, uid = null } = {}) {
  const out = [];
  let drillFeed = null;
  const last = [null, null];                    // 每位玩家自己的上一下：雙人的紀錄是交錯的，結果要配給打的那個人
  for (const r of rows) {
    if (r.t < since || r.t > until) continue;
    if (r.k === 'feed') drillFeed = { t: r.t, n: r.n, kind: r.drill, kmh: r.kmh };
    if (r.k === 'drillStart' || r.k === 'drillEnd') drillFeed = null;
    if (r.k === 'swing' && r.raw && (!uid || r.uid === uid)) {
      const raw = r.raw;
      const q = normalize(raw.slice(4, 8).map((x) => x / 1e4));
      const s = {
        t: r.t, p: r.p, uid: r.uid, peak: raw[0], w: raw.slice(1, 4), q, rawQ: raw.slice(4, 8),
        headY: r.headY, rawDir: r.rawDir, dir: r.dir, power: r.power, effectivePeak: r.effectivePeak, full: r.full,
        perp: r.perp, age: r.age, acc: r.acc, stroke: r.stroke ?? 0, gd: r.gd, assist: r.assist, phase: r.phase,
        shuttleY: r.shuttleY, drill: r.drill ?? null,
        // 12/23 以後的紀錄：真實姿態軌跡 [相對峰值 ms, q×1e4, Q 的角速度]、拍頭速度分量、揮拍時的遊戲狀態
        trail: r.trail ?? null, headVel: r.headVel ?? null, gt: r.gt ?? null, ball: r.ball ?? null, pl: r.pl ?? null,
        turn: r.turn ?? 0,                                        // 當時扣掉了幾度的方位漂移（heading.js，12/23 01:45 以後才有）
        logLead: r.lead ?? null, logRaised: r.raised ?? null,      // 遊戲自己記的：揮拍比提示晚幾秒、等球時拍子舉多高
        feed: drillFeed && r.drill === drillFeed.kind ? { ...drillFeed, sincePeak: r.t - (r.age ?? 0) / 1000 - drillFeed.t } : null,
        outcome: null,
      };
      out.push(s);
      last[r.p] = s;
    }
    const lastSwing = last[r.p];
    if ((r.k === 'hit' || r.k === 'whiff' || r.k === 'block') && lastSwing && !lastSwing.outcome && r.t - lastSwing.t < 0.6) {
      lastSwing.outcome = r.k === 'block' ? { k: 'block' }        // 揮拍的時機不對，球是被擋回去的
        : r.k === 'hit'
        ? { k: 'hit', shot: r.shot, y: r.y, contact: r.contact ?? null, shown: !!r.shown, back: r.back, raw: r.raw, final: r.final }
        : { k: 'whiff', why: r.why, quiet: !!r.quiet, diag: r.diag ?? null };
    }
  }
  return out;
}

/* 依時間間隔（超過 gapSec 秒沒揮拍）切段，每段求 rBody，每一下求 yaw0（缺的用前後補）。每塊板子各自一段 */
export function calibrate(swings, gapSec = 120) {
  const segs = [], open = new Map();
  for (const s of swings) {
    const seg = open.get(s.uid);
    if (!seg || s.t - seg.at(-1).t > gapSec) { segs.push([s]); open.set(s.uid, segs.at(-1)); }
    else seg.push(s);
  }
  const result = [];
  for (const seg of segs) {
    const usable = seg.filter((s) => Number.isFinite(s.headY));
    if (usable.length < 6) continue;
    const fit = fitRBody(usable);
    let lastYaw = null;
    for (const s of seg) {
      const y = swingYaw0(s, fit.r);
      if (y !== null) lastYaw = y;
      s.calib = { rBody: fit.r, yaw0: y, rms: fit.rms };
    }
    // 沒有 yaw0 的揮拍，用最接近的一下補
    for (let i = 0; i < seg.length; i++) {
      if (seg[i].calib.yaw0 !== null) continue;
      let best = null;
      for (let d = 1; d < seg.length && best === null; d++) {
        for (const j of [i - d, i + d]) if (seg[j]?.calib?.yaw0 != null && best === null) best = seg[j].calib.yaw0;
      }
      seg[i].calib.yaw0 = best ?? lastYaw ?? 0;
    }
    result.push({ from: seg[0].t, to: seg.at(-1).t, n: seg.length, rBody: fit.r, rms: fit.rms, swings: seg });
  }
  return result;
}
