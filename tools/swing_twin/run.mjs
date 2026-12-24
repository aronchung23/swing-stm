/* run.mjs - 重播紀錄裡每一組發球機練習，跟真實結果比對。
 * 用法：node tools/swing_twin/run.mjs [--since=unix秒] [--sigma=0.045] [--verbose] [--rbody=0,-1,0] [--lost]
 * --rbody：假設當時校正成這個拍軸（板子座標）重播，看「握法 / 校正對了會怎樣」；yaw0 仍用紀錄反推的。
 * --lost：假裝每一拍的揮拍封包都掉了，全部靠姿態封包重建（input.js 的 rebuildHit）。 */
import { loadRows, extractSwings, calibrate } from './data.mjs';
import { replayBlock, drillBlocks } from './twin.mjs';
import { FEEDS } from '../../pc/web/js/sim.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : d; };

/* 00:54 以前的平球是舊的發球機（太快、紀錄也沒有 contact.d），比對時排除 */
export const OLD_MID_BEFORE = 1797871980;

export function loadBlocks({ since = 0, rBody = null } = {}) {
  const rows = loadRows(join(here, '../../pc/logs/swings.jsonl'));
  const swings = extractSwings(rows, { since });
  calibrate(swings);
  if (rBody) for (const s of swings) if (s.calib) s.calib.rBody = rBody;
  // 混合球每一顆的球種不同，replayBlock 只會重播單一球種：先排除（要分析混合球請照紀錄的 feed.ball 分開看）
  return drillBlocks(rows, swings, { since }).filter((b) => b.swings.length && !FEEDS[b.kind]?.mix &&
    !(b.kind === 'mid' && b.t0 < OLD_MID_BEFORE));
}

export function runAll(blocks, opts = {}) {
  return blocks.map((b) => ({ b, sim: replayBlock(b, opts) }));
}

/* 真實的那一下打到時的 contact（球減拍心，公分） */
export function realContact(b, n) {
  const s = b.swings.find((x) => x.feed?.n === n && x.outcome?.k === 'hit');
  return s ? s.outcome.contact : null;
}

export function compare(res) {
  const m = { feeds: 0, same: 0, hitSame: 0, realHit: 0, simHit: 0, both: 0, dErr: [], realCm: [], simCm: [], realIn: 0, simIn: 0 };
  for (const { b, sim } of res) for (const s of sim) {
    const real = b.real.get(s.n);
    if (!real || real === 'feederOut') continue;
    m.feeds++;
    if (real === s.result) m.same++;
    const rh = real !== 'missed', sh = !!s.hit;
    if (rh === sh) m.hitSame++;
    m.realHit += rh; m.simHit += sh; m.realIn += real === 'in'; m.simIn += s.result === 'in';
    const rc = realContact(b, s.n);
    if (rh && sh && rc?.d && s.hit.d) {
      m.both++;
      m.dErr.push(Math.hypot(...rc.d.map((v, k) => v - s.hit.d[k])));
      m.realCm.push(rc.cm); m.simCm.push(s.hit.cm);
    }
  }
  return m;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
const tally = (list) => list.reduce((m, r) => (m[r] = (m[r] ?? 0) + 1, m), {});

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const verbose = process.argv.includes('--verbose');
  const since = +arg('since', 0), sigma = +arg('sigma', 0.045);
  const rb = arg('rbody', null)?.split(',').map(Number);
  const res = runAll(loadBlocks({ since, rBody: rb?.length === 3 ? rb : null }), { sigma, realFeeds: !process.argv.includes('--randomFeeds'),
    lost: process.argv.includes('--lost'), dirFromLog: !process.argv.includes('--lost') });
  for (const { b, sim } of res) {
    const when = new Date(b.t0 * 1000).toLocaleTimeString('zh-TW', { hour12: false });
    console.log(`\n${when} ${b.kind} 輔助${b.assist} 揮拍${b.swings.length}  真實${JSON.stringify(tally([...b.real.values()]))}  分身${JSON.stringify(tally(sim.map((s) => s.result ?? '?')))}`);
    if (verbose) for (const s of sim) {
      const r = b.real.get(s.n), rc = realContact(b, s.n);
      console.log(`   #${s.n} 真${r}${rc ? ` ${rc.cm}cm d${JSON.stringify(rc.d)}` : ''} | 分${s.result}`,
        s.hit ? `y${s.hit.y.toFixed(2)} ${s.hit.cm}cm d${JSON.stringify(s.hit.d)} back${s.hit.back.toFixed(2)}${s.hit.shown ? ' shown' : ''}` : '',
        s.whiffs.length ? `揮空${JSON.stringify(s.whiffs.map((w) => w.why))}` : '');
    }
  }
  const m = compare(res);
  console.log(`\n共 ${m.feeds} 顆：結果相同 ${m.same}（${(100 * m.same / m.feeds).toFixed(0)}%），打到與否相同 ${m.hitSame}`);
  console.log(`打到：真實 ${m.realHit}、分身 ${m.simHit}；進場：真實 ${m.realIn}、分身 ${m.simIn}`);
  console.log(`兩邊都打到 ${m.both} 顆：球相對拍心的位置差 中位數 ${median(m.dErr).toFixed(0)} cm；離拍心 真實中位數 ${median(m.realCm)} cm、分身 ${median(m.simCm)} cm`);
}
