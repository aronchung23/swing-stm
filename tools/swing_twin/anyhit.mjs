/* anyhit.mjs - 同一顆球，用高手、平手、低手往上，是不是都打得到、打得過去。
 * 用法：node tools/swing_twin/anyhit.mjs [--rules=1～5] [參數=值 ...]      規則時期、參數跟 weak.mjs 一樣
 *   來球：電腦對電腦打 14 場，長發球、短發球、高遠球、平球、網前球各取 6 顆落在界內的。
 *   揮拍：真人對電腦的每一拍，照揮法分三堆，各取 24 拍；姿態、力道、方向都是真的。
 *   時機：球落到拍心高度的那一刻，加上這個人當時真的揮早 / 揮晚的秒數，所以手的高度對得上球，早晚的誤差照實算。
 * 印出每一格：打到 / 進場 / 落到後場（離網超過 4.3 m）的百分比，和球速中位數。 */
import { loadMatch, replay, setParams, ERAS } from './weak.mjs';
import { poseFn, seeded } from './twin.mjs';
import { Game, PLAYER, predict } from '../../pc/web/js/sim.js';
import { humanCenter } from '../../pc/web/js/racket.js';

const args = process.argv.slice(2), rules = args.find((a) => a.startsWith('--rules='))?.split('=')[1] ?? '6';
setParams({ ...ERAS[6].rules, ...ERAS[rules].rules });
setParams(Object.fromEntries(args.filter((a) => /^\w+=/.test(a)).map((a) => [a.split('=')[0], +a.split('=')[1]])));

const strokeOf = (s) => (s.headY > 0.5 ? '高手' : s.headY >= -0.1 ? '平手' : s.dir[2] > 0.1 ? '低手往上' : '低手其他');
/* 球往下掉、經過高度 y 的時刻 */
const fall = (path, y) => {
  for (let k = 1; k < path.length; k++) if (path[k].vy < 0 && path[k].y <= y && path[k - 1].y > y)
    return path[k - 1].t + (path[k - 1].y - y) / (path[k - 1].y - path[k].y) * (path[k].t - path[k - 1].t);
  return null;
};
/* 這一拍揮早（負）或揮晚幾秒：峰值跟「球落到拍心高度」比 */
function timing(s) {
  s.yc = humanCenter(0, { x: 0, z: 0 }, poseFn(s)(0).dir)[1];
  const a = (s.age ?? 30) / 1000, v = s.ball.slice(3, 6), p = s.ball.slice(0, 3).map((x, k) => x - v[k] * a);
  const t = p[1] > s.yc ? fall([{ t: 0, y: p[1], vy: -1 }, ...predict(p, v).path], s.yc) : -(s.yc - p[1]) / Math.max(1.5, Math.abs(v[1]));
  return t === null ? null : -t;
}

const swings = loadMatch(undefined, ERAS[1].from, Infinity);
for (const s of swings) s.err = timing(s);
const pick = (list, n) => Array.from({ length: Math.min(n, list.length) }, (_, k) => list[Math.floor(k * list.length / Math.min(n, list.length))]);
const pools = Object.fromEntries(['高手', '平手', '低手往上'].map((k) => [k, pick(swings.filter((s) => strokeOf(s) === k && s.err !== null && Math.abs(s.err) < 0.3), 24)]));

const balls = {}, NAME = { clear: '高遠球', lift: '高遠球', drive: '平球', drop: '網前球', net: '網前球' };
for (let k = 0; k < 14; k++) {
  const g = new Game({ rng: seeded(300 + k), aiSkill: 0.6 });
  g.ai = [true, true]; g.reset(); g.drainEvents();
  for (let i = 0; i < 60 * 200 && g.phase !== 'gameover'; i++) {
    g.step(1 / 60);
    for (const e of g.drainEvents()) {
      if (e.type !== 'hit' || e.player !== 1 || e.shot === 'smash') continue;
      const pr = predict(g.shuttle.p, g.shuttle.v), serve = e.shot === 'serve';
      if (pr.netHit || pr.land[2] < 0.5 || pr.land[2] > 6.6 || Math.abs(pr.land[0]) > 2.5) continue;
      (balls[serve ? (pr.land[2] > 4.5 ? '長發球' : '短發球') : NAME[e.shot]] ??= []).push({ p: [...g.shuttle.p], v: [...g.shuttle.v], path: pr.path, serve });
    }
  }
}

const pct = (a, b) => `${Math.round(100 * a / (b || 1))}%`.padStart(4), DEG = Math.PI / 180;
console.log(`規則 ${rules}`, args.filter((a) => /^\w+=/.test(a)).join(' '), '｜每一格：打到 / 進場 / 落到後場，球速中位數');
console.log('來球    ' + Object.entries(pools).map(([k, p]) => `${k}（${p.length} 拍）`.padEnd(24)).join(''));
for (const kind of ['長發球', '短發球', '高遠球', '平球', '網前球']) {
  const row = Object.values(pools).map((pool) => {
    let n = 0, hit = 0, land = 0, deep = 0; const kmh = [];
    for (const b of pick(balls[kind] ?? [], 6)) for (const s of pool) {
      const t = fall(b.path, s.yc);
      if (t === null) continue;
      const from = b.serve ? [b.p[0] >= 0 ? -1.2 : 1.2, null] : [0, PLAYER.baseZ];
      const r = replay(s, { launch: { p: [...b.p], v: [...b.v] }, when: Math.max(0.1, t + s.err), rally: !b.serve, from });
      n++;
      if (r.result !== 'hit') continue;
      hit++; land += r.land === 'IN'; kmh.push(r.e.speed * 3.6);
      const f = r.e.launch?.final;
      if (r.land === 'IN' && f) deep += -predict(r.e.pos, [0, Math.sin(f.el * DEG) * f.speed, -Math.cos(f.el * DEG) * Math.cos(f.az * DEG) * f.speed]).land[2] > 4.3;
    }
    kmh.sort((x, y) => x - y);
    return `${pct(hit, n)} /${pct(land, n)} /${pct(deep, n)} ${String(Math.round(kmh[Math.floor(kmh.length / 2)] ?? 0)).padStart(4)} km/h`.padEnd(28);
  });
  console.log(kind.padEnd(4, '　'), row.join(''));
}
