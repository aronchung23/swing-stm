/* launch.mjs - 把真人打到的每一拍重播一次、讓球落地，數進場 / 沒過網 / 出界，比較出球規則。
 *
 *   node tools/swing_twin/launch.mjs [--since=時間戳] [--until=時間戳] [--assist=0.3] [--verbose]
 *
 * 跟 run.mjs、match.mjs 的差別：那兩個看「打到還是揮空」，這個只看打到之後球往哪飛，
 * 比賽和發球機（含混合球）的揮拍都算。球用紀錄裡揮拍那一刻的位置和速度倒推回對面再放出來，
 * 揮拍用紀錄的姿態軌跡，走正式的 input.js / sim.js。
 * 兩種規則：只看揮動方向（12/22 以前），和 sim.js 現在的設定（HIT.faceBelow、HIT.faceGrip）。
 * --since 預設 12/22 08:21：之前的紀錄有握法校正錯誤的，拍面方向不能用。 */
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { makeRacket, swingProfile, seeded, sendSwing } from './twin.mjs';
import { Game, HIT, PLAYER, predict } from '../../pc/web/js/sim.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const G = 9.81, DRAG = 0.215, RADIO_MS = 4;
const qText = (q) => q.map((v) => Math.round(v * 1e4)).join(',');

/* 把球倒推回去：發球機知道是多久前送出的，比賽就倒推到對面場地 */
function rewind(ball, seconds, h = 1 / 480) {
  const p = ball.slice(0, 3), v = ball.slice(3, 6);
  let t = 0;
  while (seconds != null ? t < seconds - h / 2 : t < 2.4 && p[2] > -2.5 && p[1] < 12) {
    const k = DRAG * Math.hypot(...v);
    v[0] += k * v[0] * h; v[1] += (G + k * v[1]) * h; v[2] += k * v[2] * h;
    for (let i = 0; i < 3; i++) p[i] -= v[i] * h;
    t += h;
  }
  return { p, v, t };
}

/* 重播一拍。回傳 { result: 進場 | 沒過網 | 出界 | 沒打到, hit: 擊球事件 } */
export function replayHit({ swing: s, kind, sinceFeed }, assist = s.assist ?? 0.3) {
  const start = rewind(s.ball, sinceFeed), g = new Game({ rng: seeded(7) });
  g.ai = [false, true]; g.feed = 'mix'; g.reset(); g.drainEvents();
  g.humanAssist = assist;
  if (kind) g.feedKind = kind;
  const racket = makeRacket(s), profile = swingProfile(s);
  if (s.full) racket.peakFull = s.full;
  const peak = (start.t - ((s.age ?? 30) + RADIO_MS) / 1000) * 1000;      // 揮拍峰值在模擬裡的時刻（毫秒）
  const pl = g.players[0];
  pl.x = pl.tx = 0; pl.z = pl.tz = PLAYER.baseZ;
  Object.assign(g, { phase: 'rally', lastHitter: 1, netTouched: false, landedAt: null, hitCount: 2 });
  g.shuttle.p = [...start.p]; g.shuttle.v = [...start.v];

  const rel = (ms) => (ms - peak) / 1000;
  const sendQ = (ms) => racket.handleLine(`Q,${Math.round(ms)},${qText(profile.q(Math.max(-0.6, rel(ms))))},` +
    `${Math.round(rel(ms) < -0.6 ? 0 : profile.qGyro(rel(ms)))},1000`, ms + RADIO_MS);
  let nextQ = 0;
  for (; nextQ <= 0; nextQ += 1000 / 52) sendQ(nextQ);
  g.racketPoses = [{ ...racket.liveAxes(0), gyro: 0 }, null];
  g.hist = []; g.rememberPositions();
  g.planIntercept(0, predict(g.shuttle.p, g.shuttle.v), 0);
  racket.onSwing = (p) => g.swing(0, { ...p, power: s.power, assist, dir: s.dir ?? p.dir });

  const H = Math.round(peak + (s.age ?? 30)), arrive = H + RADIO_MS, dt = 1 / 60;
  let sent = false, hit = null;
  for (let frame = 0; frame < 360; frame++) {
    const now = (g.time + dt) * 1000;
    for (;;) {
      const qAt = nextQ + RADIO_MS, hAt = sent ? Infinity : arrive;
      if (Math.min(qAt, hAt) > now) break;
      if (qAt <= hAt) { sendQ(nextQ); nextQ += 1000 / 52; }
      else { sent = true; sendSwing(racket, s, H, arrive, RADIO_MS); }
    }
    g.racketPoses = [{ ...racket.liveAxes(now), gyro: racket.liveGyro(now) }, null];
    g.step(dt);
    for (const e of g.drainEvents()) {
      if (e.type === 'hit' && e.player === 0) hit ??= e;
      else if (hit && e.type === 'hit') return { result: '進場', hit };     // 電腦回得到，就是進場
      if (e.type === 'point')
        return { result: !hit ? '沒打到' : e.scorer === 0 ? '進場' : e.reason === '出界' ? '出界' : '沒過網', hit };
    }
  }
  return { result: '沒打到', hit };
}

/* 紀錄裡所有真的打到、有姿態可以重播的揮拍（發球不算） */
export function collectHits(path, { since = 0, until = Infinity } = {}) {
  const rows = loadRows(path), swings = extractSwings(rows);
  calibrate(swings);
  const byTime = new Map(swings.map((s) => [s.t, s])), list = [];
  let drill = null, feed = null;
  for (const r of rows) {
    if (r.k === 'drillStart') { drill = r.drill; feed = null; }
    if (r.k === 'drillEnd') { drill = null; feed = null; }
    if (r.k === 'feed') feed = { t: r.t, kind: r.ball ?? drill };
    if (r.k !== 'swing' || r.t < since || r.t > until) continue;
    const s = byTime.get(r.t);
    if (!s?.calib || !s.ball || !s.headVel || !s.trail || s.phase !== 'rally' || s.outcome?.k !== 'hit') continue;
    const fed = drill && r.drill === drill ? feed : null;
    list.push({ swing: s, kind: fed?.kind ?? null, sinceFeed: fed ? s.t - fed.t : null });
  }
  return list;
}

const ZONES = [['高手', (y) => y > 0.6], ['胸前', (y) => y >= -0.3 && y <= 0.6], ['低手', (y) => y < -0.3]];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
  const list = collectHits(join(dirname(fileURLToPath(import.meta.url)), '../../pc/logs/swings.jsonl'),
    { since: +(args.since ?? 1797898900), until: +(args.until ?? Infinity) });
  const assist = args.assist === undefined ? undefined : +args.assist, now = HIT.faceBelow;
  const run = (below) => { HIT.faceBelow = below; return list.map((x) => replayHit(x, assist)); };
  const old = run([-9, -8]), cur = run(now);                    // 門檻放到最低 = 全部只看揮動方向
  const say = (o) => o.hit ? `${o.result} ${o.hit.shot} ${o.hit.launch.final.el.toFixed(0)}° ${(o.hit.launch.final.speed * 3.6).toFixed(0)} km/h` : o.result;
  if ('verbose' in args) list.forEach(({ swing: s }, i) => {
    if (say(old[i]) !== say(cur[i])) console.log(`${new Date(s.t * 1000).toTimeString().slice(0, 8)} headY ${s.headY.toFixed(2)}：${say(old[i])} → ${say(cur[i])}`);
  });
  const count = (a, keep, result) => a.filter((o, i) => o.hit && keep(list[i].swing.headY) && (!result || o.result === result)).length;
  for (const [name, keep] of [...ZONES, ['合計', () => true]])
    console.log(`${name}：` + [['只看揮動方向', old], ['現在', cur]].map(([label, a]) =>
      `${label} 進場 ${count(a, keep, '進場')}/${count(a, keep)}（沒過網 ${count(a, keep, '沒過網')}、出界 ${count(a, keep, '出界')}）`).join('｜'));
  const smash = old.map((o, i) => [o, cur[i]]).filter(([o]) => o.hit?.shot === 'smash');
  console.log(`殺球 ${smash.length} 拍，現在還是殺球 ${smash.filter(([, o]) => o.hit?.shot === 'smash').length} 拍`);
}
