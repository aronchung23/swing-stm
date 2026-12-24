"""Collect independently labelled attempts and compare board and PC on held-out swings."""
import argparse
import asyncio
from collections import Counter
import json
from pathlib import Path
import time

import aiohttp
from stroke_model import StrokeWindow, predict, read_model

NAMES = ("未辨識", "高手", "低手", "平抽", "反手")


async def collect(args):
    seat = args.player - 1
    async with aiohttp.ClientSession() as session, session.ws_connect(args.url) as ws:
        await ws.send_str(f"{seat}|r")
        uid = None
        is_wifi = False
        window = StrokeWindow()
        async def next_line():
            nonlocal uid, is_wifi
            msg = await ws.receive()
            if msg.type != aiohttp.WSMsgType.TEXT:
                raise RuntimeError("橋接程式已斷線")
            text = msg.data
            if text.startswith("{"):
                boards = json.loads(text).get("boards", [])
                board = next((b for b in boards if b["idx"] == seat and b["open"]), {})
                if uid and board.get("uid") != uid:
                    raise RuntimeError("球拍已斷線或換人，請重新開始")
                if board.get("port") == "BLE":
                    raise RuntimeError("六軸波形需要 USB 或 Wi-Fi")
                uid = board.get("uid")
                is_wifi = board.get("port") == "Wi-Fi"
            elif text.startswith(f"{seat}|"):
                f = text[2:].split(",")
                if is_wifi and f[0] == "I" and len(f) >= 10 and not (int(f[9]) & 2):
                    raise RuntimeError("Wi-Fi 目前未開原始波形，請用 wifi_setup.py --raw 重新設定")
                if f[0] == "R":
                    window.push(f)
                return f
            return []
        async def warmup():
            while not uid or len(window.samples) < 35:
                await next_line()
        await asyncio.wait_for(warmup(), timeout=10)
        args.data.parent.mkdir(parents=True, exist_ok=True)
        with args.data.open("a", encoding="utf-8") as out:
            for i in range(args.count):
                # Collect while preparing, so an old swing never becomes the next trial.
                ready_at = time.monotonic()+1
                while time.monotonic() < ready_at:
                    await asyncio.wait_for(next_line(), 3)
                print(f"{uid}  {i+1}/{args.count}  現在揮一次「{NAMES[args.label]}」", flush=True)
                g = None
                board = 0
                feature = None
                hit = False
                end = time.monotonic()+args.seconds
                while time.monotonic()<end:
                    try:
                        f = await asyncio.wait_for(next_line(), max(.001,end-time.monotonic()))
                    except asyncio.TimeoutError:
                        break
                    if f and f[0] == "G":
                        g = (f[1], int(f[2]), window.feature(int(f[1]),int(f[10])))
                    if f and f[0] == "H":
                        hit = True
                        if g and g[0] == f[1]:
                            board, feature = g[1:]
                        break
                row = dict(uid=uid, split=args.split, label=args.label, hit=hit, board=board, feature=feature)
                out.write(json.dumps(row)+"\n")
                out.flush()
                print("已記錄", "完整波形" if feature else "波形不足或未觸發")


def evaluate(path):
    model = read_model(path)
    counts = Counter()
    for line in path.read_text(encoding="utf-8").splitlines():
        r = json.loads(line)
        if r["split"] != "test":
            continue
        uid, label = r["uid"], r["label"]
        if uid not in model:
            raise ValueError(f"{uid} 缺少四類有效訓練樣板")
        local = predict(model[uid], r["feature"])
        key = (uid, label)
        counts[key,"n"] += 1
        counts[key,"board"] += r["board"] == label
        counts[key,"local"] += local == label
        counts[key,"miss"] += not r["hit"]
        counts[key,"feature"] += r["feature"] is not None
    if not counts:
        raise ValueError("缺少獨立 test 揮拍")
    for key in sorted({key for key, metric in counts}):
        n = counts[key,"n"]
        print(f"{key[0]} {NAMES[key[1]]}  板端 {counts[key,'board']}/{n}  本機 {counts[key,'local']}/{n}"
              f"  有完整波形 {counts[key,'feature']}/{n}  未觸發 {counts[key,'miss']}/{n}")


def main():
    p = argparse.ArgumentParser()
    cmds = p.add_subparsers(dest="cmd",required=True)
    record = cmds.add_parser("record")
    record.add_argument("data",type=Path)
    record.add_argument("--player",type=int,choices=(1,2),required=True)
    record.add_argument("--label",type=int,choices=range(1,5),required=True)
    record.add_argument("--split",choices=("train","test"),required=True)
    record.add_argument("--count",type=int,default=5)
    record.add_argument("--seconds",type=int,default=5)
    record.add_argument("--url",default="http://127.0.0.1:8765/ws")
    cmds.add_parser("evaluate").add_argument("data",type=Path)
    args = p.parse_args()
    if args.cmd == "evaluate":
        evaluate(args.data)
    else:
        if min(args.count,args.seconds)<1: p.error("count and seconds must be positive")
        asyncio.run(collect(args))


if __name__ == "__main__":
    main()
