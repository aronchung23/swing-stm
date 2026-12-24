/* strength.mjs - 電腦對手有多強：拿真人在比賽裡打出去的球，看不同強度的電腦接不接得回來。
 *
 * 每一拍重播很多次（電腦的失誤、落點、球種有亂數）：
 *   1. 紀錄裡電腦上一拍的球（foe.ball）推到真人擊球的時刻，得到擊球點；加上那一拍的仰角、方位、球速（hit.final）就是真人的出球；
 *   2. 電腦從它上一拍的位置往中間跑了同樣久；
 *   3. 用遊戲本身的規則讓電腦接這一球。
 * 再配上真人對每一種來球的成功率（同一段紀錄），算出這種強度下真人拿到幾成的分、一球平均打幾拍。
 * 成功率假設不會因為對手變強而改變，所以是估計，不是保證。
 * 用法：node tools/swing_twin/strength.mjs [--since=unix秒] [--until=unix秒] [--n=每拍重播幾次] */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Game, PLAYER, COURT, predict } from '../../pc/web/js/sim.js';
import { seeded } from './twin.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (k, d) => +(process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d);
const since = arg('since', 1797938000), until = arg('until', 9e9), N = arg('n', 30);

/* 來球的種類。殺球分快慢：到網後 3 m 不到 0.4 秒的，真人幾乎接不到（12/22：3/22，慢的 12/14） */
const kindOf = (shot, z, speed) => shot !== 'smash' ? shot : (Math.exp(0.215 * (Math.abs(z) + 3)) - 1) / (0.215 * speed) < 0.4 ? 'smash快' : 'smash慢';

/* 真人的出球，和對每一種來球的成功率 */
export function load(file = join(root, 'pc/logs/swings.jsonl')) {
  const shots = [], faced = {}, real = { user: 0, ai: 0 };
  let foe = null, last = null;
  const seen = (shot) => (faced[shot] ??= { n: 0, hit: 0, bad: 0 });
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (!(r.t > since && r.t < until) || r.drill || r.check) continue;
    if (r.k === 'foe') { foe = r.ball ? { ...r, shot: kindOf(r.shot, r.ball[2], r.kmh / 3.6) } : r; last = null; }
    else if (r.k === 'hit' && r.p === 0) {
      last = foe && !r.rehit ? foe.shot : null;
      if (last) { const c = seen(last); c.n++; c.hit++; }
      if (last && r.final && foe.ball) {
        const path = predict(foe.ball.slice(0, 3), foe.ball.slice(3)).path, dt = r.t - foe.t;
        const at = path.filter((q) => Math.abs(q.t - dt) < 0.35).sort((a, b) => Math.abs(a.y - r.y) - Math.abs(b.y - r.y) || a.t - b.t)[0];
        if (at) shots.push({ from: foe.shot, foe: foe.ball, dt, p: [at.x, r.y, at.z], ...r.final, shot: r.shot, t: r.t });
      }
      foe = null;
    } else if (r.k === 'point') {
      real[r.scorer === 0 ? 'user' : 'ai']++;
      if (r.scorer === 1 && r.reason === '得分' && foe) seen(foe.shot).n++;
      else if (r.scorer === 1 && last) seen(last).bad++;
      foe = last = null;
    }
  }
  return { shots, faced, real };
}

/* 真人這一拍打出去之後：'user'（自己就沒進）、'late'（電腦跑不到）、'miss'（電腦打壞）、或電腦打回來的球 */
export function reply(shot, seed, setup) {
  const g = new Game({ rng: seeded(seed) });
  g.ai = [false, true]; setup(g); g.drainEvents();
  Object.assign(g, { phase: 'rally', lastHitter: 0, hitCount: 5 });
  const el = shot.el * Math.PI / 180, az = shot.az * Math.PI / 180, v = shot.speed;
  g.shuttle = { p: [...shot.p], v: [Math.cos(el) * Math.sin(az) * v, Math.sin(el) * v, -Math.cos(el) * Math.cos(az) * v] };
  const [me, ai] = g.players;
  me.x = me.tx = shot.p[0]; me.z = me.tz = Math.max(0.7, shot.p[2]);
  ai.x = shot.foe[0] + 0.44; ai.z = Math.min(-0.7, shot.foe[2] - 0.36);
  const d = Math.hypot(ai.x, ai.z + PLAYER.baseZ), run = Math.min(1, PLAYER.speed * shot.dt / Math.max(d, 1e-6));
  ai.x -= ai.x * run; ai.z += (-PLAYER.baseZ - ai.z) * run; ai.tx = 0; ai.tz = -PLAYER.baseZ;
  const pr = predict(g.shuttle.p, g.shuttle.v);
  if (pr.netY === null || pr.netHit || Math.abs(pr.land[0]) > COURT.halfWid || Math.abs(pr.land[2]) > COURT.halfLen || pr.land[2] > 0) return { end: 'user' };
  g.rememberPositions(); g.planIntercept(1, pr);
  for (let k = 0, hit = null; k < 900; k++) {
    g.step(1 / 60);
    for (const e of g.drainEvents()) {
      if (e.type === 'hit') hit = e;
      // 重播裡沒有真人去接：電腦打過網但出界的球，比賽時真人的角色一樣會去打（紀錄裡沒有一分是電腦出界），算打回來
      if (e.type === 'point') return hit ? { end: e.scorer === 1 || !hit.miss && e.reason === '出界' ? 'back' : 'miss', shot: kindOf(hit.shot, hit.pos[2], hit.speed), kmh: hit.speed * 3.6, land: e.pos } : { end: 'late' };
    }
  }
  return { end: 'late' };
}

/* 一種強度的結果。u = 真人把來球打回去的機會，c = 電腦把真人的好球打回來的機會 */
export function strength(data, setup) {
  const end = { back: 0, late: 0, miss: 0 }, kinds = {};
  let speed = 0;
  data.shots.forEach((shot, i) => {
    for (let k = 0; k < N; k++) {
      const r = reply(shot, 1000 * i + k + 1, setup);
      if (r.end === 'user') return;
      end[r.end]++;
      if (r.end === 'back') { kinds[r.shot] = (kinds[r.shot] ?? 0) + 1; if (r.shot.startsWith('smash')) speed += r.kmh; }
    }
  });
  const total = end.back + end.late + end.miss, c = end.back / total;
  const ok = (shot) => { const f = data.faced[shot]; return f && f.n >= 5 ? (f.hit - f.bad) / f.n : 0.85; };
  const u = Object.entries(kinds).reduce((a, [shot, n]) => a + n * ok(shot), 0) / end.back;
  const win = u * (1 - c) / (1 - u * c);
  return { c, late: end.late / total, miss: end.miss / total, u, win, shots: 1 + (u + u * c) / (1 - u * c),
    kinds: Object.fromEntries(Object.entries(kinds).map(([k, n]) => [k, n / end.back])), smashKmh: speed / ((kinds.smash快 ?? 0) + (kinds.smash慢 ?? 0) || 1) };
}

export function row(name, s) {
  const p = (x) => `${Math.round(100 * x)}%`.padStart(4);
  return `${name}  電腦打回來 ${p(s.c)}（跑不到 ${p(s.late)}，打壞 ${p(s.miss)}）｜真人打回去 ${p(s.u)}｜真人得分 ${p(s.win)}，一球約 ${s.shots.toFixed(1)} 拍｜殺球 快${p(s.kinds.smash快 ?? 0)} 慢${p(s.kinds.smash慢 ?? 0)}（${Math.round(s.smashKmh)} km/h）短球 ${p(s.kinds.drop ?? 0)}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1])) {
  const data = load(), games = data.real.user + data.real.ai;
  console.log(`真人在比賽裡的 ${data.shots.length} 拍；實際 ${games} 分，真人拿 ${data.real.user}（${Math.round(100 * data.real.user / games)}%）`);
  for (const [k, f] of Object.entries(data.faced)) console.log(`  來球 ${k.padEnd(6)} ${String(f.n).padStart(3)} 顆，打回去 ${Math.round(100 * (f.hit - f.bad) / f.n)}%`);
  for (const skill of [0.4, 0.6, 0.8, 1]) console.log(row(`技術 ${skill.toFixed(1)}`, strength(data, (g) => { g.aiSkill = skill; })));
}
