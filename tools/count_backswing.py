"""數「用力揮，畫面卻變成輕拍」的次數：真正往前揮之前，手先往後拉的那一下先打到了球。

用法：py -3 -X utf8 tools/count_backswing.py [紀錄檔]
讀 pc/logs/swings.jsonl（遊戲自己記的，沒有放進 repo）。

規則（跟簡報、報告裡的數字相同）：
- 「用力」：峰值超過 900 度/秒的一拍。
- 「變成輕拍」：同一支球拍，用力這一拍的前 0.5 秒內有較弱的一拍，而且是較弱的那一拍先打到球。
- 時間用「拍子到最快的那一刻」，不是「電腦收到的時間」。
"""
import collections
import json
import sys
import time
from pathlib import Path

LOG = Path(__file__).resolve().parent.parent / "pc" / "logs" / "swings.jsonl"
PERIODS = (("改之前", "2026-11-12 20:00", "2026-11-12 21:00", False),
           ("改完同一晚", "2026-11-12 21:17", "2026-11-12 22:12", True),
           ("之後", "2026-12-21 23:00", "2026-12-24 00:00", True))
STRONG_DPS, GAP_S, HIT_S = 900, 0.5, 0.6


def at(text):
    return time.mktime(time.strptime(text, "%Y-%m-%d %H:%M"))


def count(rows, new_firmware):
    """回傳（變成輕拍的次數, 用力的拍數）。韌體改過之後，每一拍才帶著「晚了多久」。"""
    swings = [r for r in rows if r.get("k") == "swing" and (not new_firmware or r.get("age") is not None)]
    last, hit = {}, set()
    for r in rows:
        if r.get("k") == "swing":
            last[r.get("p")] = r
        elif r.get("k") == "hit" and r.get("p") in last and r["t"] - last[r["p"]]["t"] < HIT_S:
            hit.add(id(last[r["p"]]))
    by_racket = collections.defaultdict(list)
    for r in swings:
        by_racket[r.get("p")].append(r)

    def peak_time(r):
        return r["t"] - (r.get("age") or 0) / 1000

    stolen = sum(1 for one in by_racket.values() for weak, strong in zip(one, one[1:])
                 if 0 < peak_time(strong) - peak_time(weak) < GAP_S and strong["peak"] > STRONG_DPS
                 and weak["peak"] < strong["peak"] and strong.get("phase") == "rally" and id(weak) in hit)
    return stolen, sum(1 for r in swings if r["peak"] > STRONG_DPS)


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else LOG
    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    rows.sort(key=lambda r: r["t"])
    for name, start, end, new_firmware in PERIODS:
        part = [r for r in rows if at(start) <= r["t"] <= at(end)]
        stolen, strong = count(part, new_firmware)
        if strong:
            print(f"{name}（{start}～{end}）：用力 {strong:,} 拍，變成輕拍 {stolen} 拍，{100 * stolen / strong:.1f}%")


if __name__ == "__main__":
    main()
