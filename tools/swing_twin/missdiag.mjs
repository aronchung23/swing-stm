/* 新版沒打到、但舊版（真實）打到的球：揮拍那段時間球離拍心（手臂範圍度量）最近多少、那時角速度多少 */
import { loadBlocks } from './run.mjs';
import { replayBlock } from './twin.mjs';
import { humanCenter, reachCoordinates, reachSize } from '../../pc/web/js/racket.js';
for (const b of loadBlocks()) {
  const swings = [], pend = [];
  const sim = replayBlock(b, {
    onSwing: (s, p, g) => { pend.push({ s, p, peak: g.time - p.age }); },
    // 峰值後 150 ms 再算：這時姿態資料都收到了（收到 H 當下，峰值後的姿態還沒到，trace 只是撐著最後一筆）
    onFrame: (g) => {
      for (const x of pend.filter((x) => g.time >= x.peak + 0.15)) { pend.splice(pend.indexOf(x), 1); evaluate(x.s, x.p, x.peak, g); }
    },
  });
  function evaluate(s, p, peak, g) {
      const rows = [];
      for (let ms = -200; ms <= 150; ms += 5) {
        const t = peak + ms / 1000, snap = g.snapshotAt(t);
        if (!snap || t > g.time) continue;
        const pose = p.trace(ms / 1000);
        const c = humanCenter(0, snap.players[0], pose.dir);
        const off = Math.hypot(...reachCoordinates(snap.p.map((v, k) => v - c[k]), p.assist));
        rows.push({ ms, off, gyro: pose.gyro, d: snap.p.map((v, k) => v - c[k]) });
      }
      swings.push({ n: s.feed.n, rows, rs: reachSize(p.assist) });
  }
  for (const f of sim) {
    if (f.hit || b.real.get(f.n) === 'missed' || !f.swings) continue;
    for (const w of swings.filter((x) => x.n === f.n)) {
      const best = w.rows.reduce((a, r) => (!a || r.off < a.off ? r : a), null);
      const act = w.rows.filter((r) => r.gyro >= 400).reduce((a, r) => (!a || r.off < a.off ? r : a), null);
      const fmt = (r) => r ? `${r.ms}ms off ${r.off.toFixed(2)} gyro ${Math.round(r.gyro)} 球−拍心 ${r.d.map((v) => (v * 100).toFixed(0)).join(',')}cm` : '-';
      console.log(`${b.kind} #${f.n} 真實 ${b.real.get(f.n)} 揮空 ${f.whiffs.map((x) => x.why)}\n   最近：${fmt(best)}\n   揮動中最近：${fmt(act)}  窗 -${w.rs.late * 1000}/+${w.rs.early * 1000}ms`);
    }
  }
}
