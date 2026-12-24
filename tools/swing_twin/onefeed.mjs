/* 單顆球除錯：node onefeed.mjs <組的開始時間 hh:mm:ss> <第幾顆>，印出那一下揮拍的判定流程 */
import { loadBlocks } from './run.mjs';
import { replayBlock } from './twin.mjs';
const [hhmmss, nStr] = process.argv.slice(2);
const b = loadBlocks().find((x) => new Date(x.t0 * 1000).toTimeString().startsWith(hhmmss));
const n = +nStr;
let on = false;
replayBlock(b, {
  setup: (g) => {
    for (const name of ['tryHit', 'scanContact', 'scanInterval', 'tryShownContact']) {
      const orig = g[name].bind(g);
      g[name] = (...a) => {
        const r = orig(...a);
        if (on) console.log(`  ${name} t=${g.time.toFixed(3)} →`, name === 'tryHit' ? r : JSON.stringify(r, (k, v) => (k === 'sw' || k === 'players' || k === 'v' ? undefined : typeof v === 'number' ? +v.toFixed(3) : v)));
        return r;
      };
    }
  },
  onSwing: (s, p, g) => {
    on = s.feed.n === n;
    if (on) console.log(`swing feed#${n} 收到 t=${g.time.toFixed(3)} 峰值 ${(g.time - p.age).toFixed(3)} age ${(p.age * 1000).toFixed(0)}ms power ${p.power.toFixed(2)}`);
  },
  onFrame: (g) => {
    if (!on) return;
    const pd = g.players[0].pending;
    console.log(`frame t=${g.time.toFixed(3)} ball y=${g.shuttle.p[1].toFixed(2)} pending=${pd ? `ttl ${pd.ttl.toFixed(3)} best ${pd.best ? pd.best.off.toFixed(2) : '-'}` : '-'} landed=${g.landedAt}`);
    if (g.lastHitter === 0 || g.phase !== 'rally') on = false;
  },
});
