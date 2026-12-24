/* sim.test.mjs 的「電腦對電腦」整場測試，拆成幾個執行緒平行打（每場用自己的亂數種子，順序不影響結果） */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Game } from './sim.js';

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function play(seeds) {
  const r = { totalRally: 0, points: 0, maxRally: 0, nan: false, reasons: {}, wins: [0, 0], shots: {} };
  for (const seed of seeds) {
    const g = new Game({ rng: mulberry32(seed), pointsToWin: 11 });
    g.ai = [true, true];
    let steps = 0;
    while (g.phase !== 'gameover' && steps++ < 60 * 60 * 20) {
      g.step(1 / 60);
      if (!g.shuttle.p.every(Number.isFinite)) r.nan = true;
      for (const e of g.drainEvents()) {
        if (e.type === 'hit') r.shots[e.shot] = (r.shots[e.shot] || 0) + 1;
        if (e.type === 'point') {
          r.points++; r.totalRally += g.hitCount; r.maxRally = Math.max(r.maxRally, g.hitCount);
          r.reasons[e.reason] = (r.reasons[e.reason] || 0) + 1;
        }
      }
    }
    if (g.phase === 'gameover') r.wins[g.winner]++;
  }
  return r;
}

/* 打 seed = 1..count 的比賽，回傳加總 */
export async function playGames(count, threads = 4) {
  const parts = await Promise.all(Array.from({ length: threads }, (_, k) => new Promise((resolve, reject) => {
    const seeds = Array.from({ length: count }, (_, i) => i + 1).filter((s) => s % threads === k);
    new Worker(new URL(import.meta.url), { workerData: { seeds } }).once('message', resolve).once('error', reject);
  })));
  const add = (a, b) => { for (const [k, v] of Object.entries(b)) a[k] = (a[k] || 0) + v; return a; };
  return parts.reduce((t, r) => ({ totalRally: t.totalRally + r.totalRally, points: t.points + r.points, maxRally: Math.max(t.maxRally, r.maxRally),
    nan: t.nan || r.nan, reasons: add(t.reasons, r.reasons), wins: t.wins.map((w, i) => w + r.wins[i]), shots: add(t.shots, r.shots) }));
}

if (!isMainThread && workerData?.seeds) parentPort.postMessage(play(workerData.seeds));
