"""Measure 100 labelled USB request / Wi-Fi reply pairs on a running dual bridge."""
import argparse
import asyncio
import csv
import json
from pathlib import Path
import time
import aiohttp


async def measure(ws, out):
    deadline = time.monotonic()+5
    while time.monotonic() < deadline:
        data = await ws.receive_str(timeout=3)
        if data.startswith("{"):
            seats = json.loads(data).get("boards", [])
            if len(seats) == 2 and all(b["port"] == "Wi-Fi" and b["usbControl"] for b in seats):
                break
    else:
        raise RuntimeError("請先用 start_wifi.bat 連線，確認兩支球拍都有 USB 控制通道")
    replies = {}
    start = time.monotonic()
    for trial in range(1, 101):
        for p in range(2):
            await ws.send_str(f"{p}|probe/{trial}")
        end = start + trial*.1 + (1 if trial == 100 else 0)
        while time.monotonic() < end:
            try:
                line = await ws.receive_str(timeout=max(.001, end-time.monotonic()))
            except asyncio.TimeoutError:
                break
            if line[1:4] != "|L," or ",trial=" not in line:
                continue
            f = line[2:].split(",")
            meta = dict(s.split("=", 1) for s in f[11:])
            def word(k):
                return (int(f[k]) & 65535) + ((int(f[k+1]) & 65535) << 16)
            replies[int(meta["trial"]), int(line[0])] = [f[1],meta["rttus"],word(3),word(5),word(7),word(9)]
    table = csv.writer(out)
    table.writerow("trial,player,stamp,usb_to_wifi_us,sample_us,dsp_us,dtw_us,queue_us".split(","))
    for trial in range(1,101):
        for p in range(2):
            table.writerow([trial,p+1]+replies.get((trial,p),[""]*6))
    for p in range(2):
        ms = sorted(int(v[1])/1000 for (_,seat),v in replies.items() if seat == p)
        print(f"P{p+1}: {len(ms)}/100", end=" ")
        if ms:
            print(f"P50 {ms[(len(ms)-1)//2]:.3f} ms, P99 {ms[(len(ms)*99-1)//100]:.3f} ms")
        else:
            print("no replies")


async def main(path):
    async with aiohttp.ClientSession() as session, session.ws_connect("http://127.0.0.1:8765/ws") as ws:
        with path.open("x", newline="") as out:
            await measure(ws, out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("output", type=Path)
    asyncio.run(main(ap.parse_args().output))
