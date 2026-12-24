"""Record per-heartbeat counters from the running local game without sending commands."""
import argparse
import asyncio
import csv
import json
from pathlib import Path
import time

import aiohttp


async def capture(path, seconds):
    url = "http://127.0.0.1:8765/"
    async with aiohttp.ClientSession() as session:
        async with session.get(url) as page:
            page.raise_for_status()
            print("Game HTTP", page.status)
        async with session.ws_connect(url+"ws") as ws, asyncio.timeout(seconds+5):
            start = time.monotonic()
            seats = {}
            counts = [[0, 0], [0, 0]]
            phases = [set(), set()]
            with path.open("x", newline="", encoding="utf-8") as out:
                writer = csv.writer(out)
                writer.writerow(["elapsed_s", "player", "port", "uid", "fw", "sample_hz",
                                 "poses", "hits", "rest", "drops", "udp_gaps", "wifi_drops",
                                 "udp_recovered", "udp_packets"])
                while time.monotonic()-start < seconds:
                    line = await ws.receive_str(timeout=4)
                    if line.startswith("{"):
                        msg = json.loads(line)
                        if msg.get("type") == "status":
                            seats = {b["idx"]: b for b in msg["boards"] if b["open"]}
                        continue
                    idx, _, record = line.partition("|")
                    if idx not in ("0", "1"):
                        continue
                    i = int(idx)
                    f = record.split(",")
                    if f[0] in ("Q", "H"):
                        counts[i][int(f[0] == "H")] += 1
                    if f[0] != "I" or len(f) < 9:
                        continue
                    b = seats.get(i, {})
                    rest = int(f[9]) & 1 if len(f)>9 else ""
                    row = [round(time.monotonic()-start, 3), i+1, b.get("port", ""),
                           f[1], f[2], f[4], *counts[i], rest, f[5],
                           b.get("wifiLost", ""), b.get("boardDrops", ""),
                           b.get("wifiRecovered", ""), b.get("wifiPackets", "")]
                    writer.writerow(row)
                    out.flush()
                    print(*row, flush=True)
                    if b.get("uid") == f[1]:
                        if counts[i][0] > 0:
                            phases[i].add("active")
                        if rest and counts[i][0] == int(f[4]) == 0:
                            phases[i].add("rest")
                    counts[i] = [0, 0]
            print("Observed phases", phases)
            if not all("active" in p for p in phases):
                raise SystemExit("Missing active poses from at least one player")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("output", type=Path)
    ap.add_argument("--seconds", type=int, default=60)
    args = ap.parse_args()
    asyncio.run(capture(args.output, args.seconds))
