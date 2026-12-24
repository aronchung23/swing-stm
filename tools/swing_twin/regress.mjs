/* 新版和真實結果不一樣的球：列出接觸時刻（相對峰值）、拍桿仰角補償、出球仰角、球高 */
import { loadBlocks } from './run.mjs';
import { replayBlock } from './twin.mjs';
const kinds = process.argv.slice(2);
for (const b of loadBlocks().filter((b) => !kinds.length || kinds.includes(b.kind))) {
  const info = new Map();
  const sim = replayBlock(b, {
    setup: (g) => {
      const orig = g.tryHit.bind(g);
      g.tryHit = (i, sw, rehit, snap) => {
        const t = snap?.t ?? g.time;
        const r = orig(i, sw, rehit, snap);
        if (i === 0 && r) info.set(g.feedCount, { dt: (t - sw.peakTime) * 1000, y: g.players[0].lastHit.pos[1], off: g.players[0].lastHit.off });
        return r;
      };
    },
    onSwing: (s, p, g) => {},
  });
  for (const f of sim) {
    const real = b.real.get(f.n);
    const x = info.get(f.n);
    const tag = real === f.result ? '  ' : '≠ ';
    console.log(`${tag}${b.kind} #${f.n} 真實 ${real} 分身 ${f.result} ${f.hit ? `接觸 ${x?.dt.toFixed(0)}ms 球高 ${f.hit.y.toFixed(2)} off ${x?.off.toFixed(2)} 仰角 ${f.hit.el?.toFixed(0)} cm ${f.hit.cm}` : ''} 揮 ${f.swings} 揮空 ${f.whiffs.map((w) => w.why).join('/')}`);
  }
}
