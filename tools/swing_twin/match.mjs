/* match.mjs - 對電腦比賽的數位分身：每一下揮拍單獨重播。
 *
 * 發球機的分身（run.mjs）能整組重播，比賽不行：電腦的回球有亂數，玩家的時機也會跟著擊球點改變。
 * 所以一拍一拍做：
 *   1. 紀錄裡有收到 H 那一刻球的位置與速度（ball），往回積分到電腦那一側，當成電腦剛把球打過來；
 *   2. 角色從中間待機位置開始，照遊戲的規則跑位（planIntercept；等球時姿態用這一下揮拍之前的準備姿勢）；
 *   3. 把這一下揮拍（真實姿態軌跡 trail、H 封包）在同樣的時刻送進 RacketInput 與 Game；
 *   4. 看遊戲判定打到或揮空。
 * 新舊規則比較時，假設玩家的時機誤差不變：新規則的擊球時刻變了多少，揮拍就跟著移多少
 * （玩家是看畫面上球快到拍子才揮）。
 * 用法：node tools/swing_twin/match.mjs [--since=unix秒] [--until=unix秒] [--verbose] */
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { makeRacket, swingProfile, seeded, sendSwing, lostArrival } from './twin.mjs';
import { Game, PLAYER, predict as predictFrom } from '../../pc/web/js/sim.js';
import { humanCenter } from '../../pc/web/js/racket.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const qText = (q) => q.map((v) => Math.round(v * 1e4)).join(',');
const G = 9.81, DRAG = 0.215;

/* 球往回積分到電腦那一側（z < -back），最多 maxT 秒；回傳 {p, v, t}（t：往回了幾秒） */
function rewind(ball, back = 2.5, maxT = 2.2, h = 1 / 480) {
  const p = ball.slice(0, 3), v = ball.slice(3, 6);
  let t = 0;
  while (t < maxT && p[2] > -back && p[1] < 8) {
    // 往回一步：v' = v + (g + drag)·h（反著走），再用新的速度退回位置
    const k = DRAG * Math.hypot(...v);
    v[0] += k * v[0] * h; v[1] += (G + k * v[1]) * h; v[2] += k * v[2] * h;
    p[0] -= v[0] * h; p[1] -= v[1] * h; p[2] -= v[2] * h;
    t += h;
  }
  return { p, v, t };
}

/* 重播一下揮拍。shift：揮拍時刻往後移幾秒。回傳 {result: 'hit'|'whiff'|'none', intercept, contactY, ...} */
export function replaySwing(s, { readyIntercept = true, shift = 0, radioMs = 4, oracle = false, lost = false, logDir = true } = {}) {
  const start = rewind(s.ball);
  const g = new Game({ rng: seeded(7), readyIntercept });
  g.ai = [false, true]; g.reset(); g.drainEvents();
  g.humanAssist = s.assist ?? 0.6;
  const r = makeRacket(s), pr = swingProfile(s);
  if (s.full) r.peakFull = s.full;
  // 揮拍峰值在分身時間的哪一刻：紀錄的峰值 = 收到 H 的遊戲時間 − age
  const T = (start.t - ((s.age ?? 30) + radioMs) / 1000 + shift) * 1000;
  const poseQ = (ms) => pr.q(Math.max(-0.6, (ms - T) / 1000));
  const gyroQ = (ms) => ((ms - T) / 1000 < -0.6 ? 0 : pr.qGyro((ms - T) / 1000));
  // 電腦剛打過來：球在對面，角色在中間待機
  const pl = g.players[0];
  pl.x = pl.tx = 0; pl.z = pl.tz = PLAYER.baseZ;
  g.phase = 'rally'; g.lastHitter = 1; g.netTouched = false; g.landedAt = null; g.hitCount = 2;
  g.shuttle.p = [...start.p]; g.shuttle.v = [...start.v];
  let nextQ = 0;
  const sendQ = (ms) => r.handleLine(`Q,${Math.round(ms)},${qText(poseQ(ms))},${Math.round(gyroQ(ms))},1000`, ms + radioMs);
  for (; nextQ <= 0; nextQ += 1000 / 52) sendQ(nextQ);
  g.racketPoses = [{ ...r.liveAxes(0), gyro: 0 }, null];
  g.hist = []; g.rememberPositions();
  g.planIntercept(0, predictFrom(g.shuttle.p, g.shuttle.v), 0);
  r.onSwing = (p) => g.swing(0, { ...p, assist: s.assist ?? 0.6, dir: logDir && s.dir ? s.dir : p.dir });
  if (oracle) {
    // 上限測試：假設遊戲事先知道這一拍揮到最快時拍心多高，就挑球落到那個高度的點接
    const y = humanCenter(0, { x: 0, z: 0 }, r.racketAxes(pr.q(0)).dir)[1];
    g.readyTarget = () => y;
    g.planIntercept(0, predictFrom(g.shuttle.p, g.shuttle.v), 0);
  }
  const H = Math.round(T + (s.age ?? 30)), hAt = lost ? lostArrival(H, radioMs) : H + radioMs;
  let sent = false, out = { result: 'none' }, planAtSwing = null;
  const dt = 1 / 60;
  for (let f = 0; f < 60 * 4 && out.result === 'none'; f++) {
    const msNext = (g.time + dt) * 1000;
    for (;;) {
      const qAt = nextQ + radioMs, at = sent ? Infinity : hAt;
      if (Math.min(qAt, at) > msNext) break;
      if (qAt <= at) { sendQ(nextQ); nextQ += 1000 / 52; }
      else {
        sent = true;
        sendSwing(r, s, H, hAt, radioMs, lost);
      }
    }
    if (planAtSwing === null && g.time * 1000 >= T - 200 && pl.intercept) planAtSwing = { ...pl.intercept };
    g.racketPoses = [{ ...r.liveAxes(msNext), gyro: r.liveGyro(msNext) }, null];
    g.step(dt);
    for (const e of g.drainEvents()) {
      if (e.type === 'hit' && e.player === 0) out = { result: 'hit', y: e.pos[1], contact: e.contact, shot: e.shot, speed: e.speed, launch: e.launch?.final };
      else if (e.type === 'whiff' && e.player === 0 && out.result === 'none') out = { result: 'whiff', why: e.why, diag: e.diag };
      else if (e.type === 'point' && out.result === 'none') out = { result: 'whiff', why: 'point' };
    }
  }
  return { ...out, intercept: planAtSwing, T: T / 1000 };
}

/* 新規則：先照紀錄的時刻重播一次，量新舊擊球時刻差多少，揮拍跟著移再重播（最多三次收斂） */
export function compareSwing(s, oracle = false) {
  const old = replaySwing(s, { readyIntercept: false });
  let shift = 0, neu = replaySwing(s, { readyIntercept: true, oracle });
  for (let k = 0; k < 3 && old.intercept && neu.intercept; k++) {
    const d = neu.intercept.time - old.intercept.time - shift;
    if (Math.abs(d) < 0.01) break;
    shift += d;
    neu = replaySwing(s, { readyIntercept: true, shift, oracle });
  }
  return { old, neu, shift };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : d; };
  const since = +arg('since', 0), until = +arg('until', Infinity), verbose = process.argv.includes('--verbose');
  const rows = loadRows(join(here, '../../pc/logs/swings.jsonl'));
  const all = extractSwings(rows, { since: since - 600 });
  calibrate(all);
  const swings = all.filter((s) => s.t >= since && s.t <= until && !s.drill && s.phase === 'rally' &&
    s.ball && s.trail && s.calib && s.w && s.rawQ && s.outcome);
  const cls = (s) => (s.headY > 0.5 ? '高手' : s.headY < -0.3 ? '低手' : '平揮');
  const tally = {};
  for (const s of swings) {
    const { old, neu, shift } = compareSwing(s, process.argv.includes('--oracle'));
    const real = s.outcome.k === 'hit' ? 'hit' : 'whiff';
    const k = cls(s);
    const t = (tally[k] ??= { n: 0, real: 0, old: 0, neu: 0, agree: 0 });
    t.n++; t.real += real === 'hit'; t.old += old.result === 'hit'; t.neu += neu.result === 'hit'; t.agree += (old.result === 'hit') === (real === 'hit');
    if (verbose) {
      const tm = new Date(s.t * 1000).toLocaleTimeString('zh-TW', { hour12: false });
      const y = (o) => (o.intercept ? o.intercept.pos[1].toFixed(2) : '-');
      const dg = (o) => o.diag ? ` 峰值時球−拍心 ${o.diag.ball.map((v, j) => (v - o.diag.center[j]).toFixed(2)).join(',')} off${o.diag.off}` : '';
      console.log(`${tm} ${k} 真${real} | 舊${old.result}${old.why ? '(' + old.why + ')' : ''} 接球高${y(old)}${dg(old)} | 新${neu.result}${neu.why ? '(' + neu.why + ')' : ''} 接球高${y(neu)}${dg(neu)} 揮拍移${Math.round(shift * 1000)}ms`);
    }
  }
  let N = 0, R = 0, O = 0, Nw = 0, A = 0;
  for (const [k, t] of Object.entries(tally)) {
    console.log(`${k}：${t.n} 拍｜打到 真實 ${t.real}、舊規則分身 ${t.old}（與真實一致 ${t.agree}）、新規則分身 ${t.neu}`);
    N += t.n; R += t.real; O += t.old; Nw += t.neu; A += t.agree;
  }
  console.log(`合計 ${N} 拍｜打到 真實 ${R}、舊 ${O}（一致 ${A}）、新 ${Nw}`);
}
