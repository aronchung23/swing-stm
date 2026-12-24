/* visual.mjs - 畫面檢查：玩家「看到」的球和拍子。
 * 畫面上的拍心 = 板子最新姿態的拍心 + reachShift（手臂 / 腳步把拍面送到球那裡），跟 scene.js 一樣；
 * 畫面上的球 = 停在拍面時（game.stopped）是停住的位置，否則是模擬的位置。
 * 每次打到量三件事：
 *   contact：接觸時刻前後最近的一格，畫面拍心離球多遠
 *   pass：接觸之後、判定打到之前，有幾格畫面上的球已經離拍心 30 cm 以上（球穿過拍子）
 *   jump：判定打到那一格，畫面上的球瞬移多遠（扣掉正常飛行） */
import { loadBlocks } from './run.mjs';
import { replayBlock } from './twin.mjs';
import * as R from '../../pc/web/js/racket.js';

const center = R.humanCenter ?? R.racketCenter;
const dist = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]));
export function visualCheck(blocks, opts = {}) {
  const hits = [], holds = { total: 0, hit: 0, released: 0 }, noHold = [];
  for (const b of blocks) {
    const frames = [];
    const assist = b.assist ?? 0.6;
    const sim = replayBlock(b, {
      ...opts,
      onFrame: (g) => {
        const pose = g.racketPoses?.[0];
        if (!pose) return;
        const shift = g.reachShift ? g.reachShift(0, pose, assist) : [0, 0, 0];
        const racket = center(0, g.players[0], pose.dir).map((v, k) => v + shift[k]);
        const ball = g.stopped ? [...g.stopped.p] : [...g.shuttle.p];
        frames.push({ t: g.time, ball, racket, v: [...g.shuttle.v], hold: !!g.stopped, incoming: g.phase === 'rally' && g.lastHitter === 1 });
      },
    });
    for (const f of sim) {
      if (!f.hit) continue;
      const tc = f.hit.t - f.hit.back, tr = f.hit.t;
      const k = frames.findIndex((x) => x.t > tc - 1e-6 && !x.incoming);   // 判定打到之後的第一格
      const before = frames.slice(0, Math.max(0, k)), near = before.filter((x) => Math.abs(x.t - tc) <= 1 / 120 + 1e-6);
      const at = near.length ? near : before.filter((x) => x.t >= tc - 0.02).slice(-1);
      const contact = at.length ? Math.min(...at.map((x) => dist(x.ball, x.racket))) : NaN;
      const pass = before.filter((x) => x.t > tc && x.incoming && dist(x.ball, x.racket) > 0.3).length;
      let jump = NaN;
      if (k > 0) {
        const a = frames[k - 1], c = frames[k], dt = c.t - a.t;
        jump = dist(c.ball, a.ball.map((v, j) => v + c.v[j] * dt));
      }
      hits.push({ kind: b.kind, contact, pass, jump, held: !!f.hit.held, back: f.hit.back });
    }
    for (const f of sim) {
      holds.total += f.holds; if (f.hit?.held) holds.hit++; else if (f.holds) holds.released += f.holds;
    }
  }
  return { hits, holds };
}

const q = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
if (process.argv[1]?.replace(/\\/g, '/').endsWith('visual.mjs')) {
  const { hits, holds } = visualCheck(loadBlocks());
  console.log(`停在拍面 ${holds.total} 次：之後打到 ${holds.hit}、放開（沒打到 / 超時）${holds.released}`);
  for (const kind of ['high', 'mid', 'low', null]) {
    const hs = hits.filter((h) => !kind || h.kind === kind);
    const cm = (a, p) => (100 * q(a, p)).toFixed(0);
    const c = hs.map((h) => h.contact), j = hs.map((h) => h.jump), ps = hs.map((h) => h.pass);
    console.log(`${(kind ?? '全部').padEnd(4)} 打到 ${String(hs.length).padStart(2)}：停在拍面 ${hs.filter((h) => h.held).length}；` +
      `接觸那格離拍心 中位 ${cm(c, .5)} / 80% ${cm(c, .8)} cm；球穿過拍子 中位 ${q(ps, .5)} / 80% ${q(ps, .8)} 格；` +
      `判定時瞬移 中位 ${cm(j, .5)} / 80% ${cm(j, .8)} cm；判定延遲 中位 ${(1000 * q(hs.map((h) => h.back), .5)).toFixed(0)} ms`);
  }
}
