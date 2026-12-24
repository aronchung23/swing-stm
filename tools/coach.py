"""Supervised single-class capture or validation over the USB control port."""
import argparse
import time
from pathlib import Path
import serial


def train(s, args, log):
    def send(c):
        s.write(c.encode("ascii"))

    end = time.monotonic() + args.timeout
    counts, expected, last_g = None, None, None
    armed = samples = 0
    still = None
    earliest = time.monotonic()
    next_poll = earliest + 2
    send("Ft")
    while time.monotonic() < end:
        now = time.monotonic()
        if now > next_poll and not (args.test and armed):
            send("t")
            next_poll = now + 2
        line = s.readline().decode("ascii", "ignore").strip()
        if not line:
            continue
        f = line.split(",")
        if f[0] in {"G", "H", "T", "Q", "I"}:
            print(args.stroke, line, file=log, flush=True)
        if f[0] == "T":
            armed = int(f[2])
            counts = list(map(int, f[3:7]))
            if expected is None:
                expected = counts[args.stroke-1]
                if armed:
                    raise RuntimeError("A training request is pending. Cancel it before proceeding.")
                if not args.test and expected + args.n > 5:
                    raise RuntimeError("Not enough empty template slots")
                print("counts", counts, flush=True)
            if not args.test and counts[args.stroke-1] > expected:
                samples += 1
                expected = counts[args.stroke-1]
                earliest = now + .95
                still = None
                print("recorded", samples, counts, flush=True)
        elif f[0] == "Q" and counts is not None and samples < args.n:
            if int(f[6]) < 140 and abs(int(f[7])-1000) < 310:
                if still is None:
                    still = now
            else:
                still = None
            if still is not None and now-still > .14 and now > earliest and not armed:
                if args.test:
                    armed = -1
                else:
                    send(str(args.stroke))
                    armed = args.stroke
                print("READY", samples+1, flush=True)
                next_poll = now+10
        elif f[0] == "G":
            last_g = f
        elif f[0] == "H":
            print(line, last_g if last_g and last_g[1] == f[1] else "", flush=True)
            if args.test and armed and now > earliest:
                samples += 1
                earliest = now + .95
                still = None
                armed = 0
            if samples >= args.n:
                return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port")
    ap.add_argument("uid")
    ap.add_argument("stroke", type=int, choices=range(1, 5))
    ap.add_argument("-n", type=int, choices=range(1, 6), default=3)
    ap.add_argument("--test", action="store_true")
    ap.add_argument("--timeout", type=int, default=100)
    args = ap.parse_args()
    dest = Path(__file__).resolve().parents[1]/"pc"/"logs"
    dest.mkdir(exist_ok=True)
    with serial.Serial(args.port, 460800, timeout=.1, write_timeout=.5) as s:
        s.reset_input_buffer()
        s.write(b"~")
        deadline = time.monotonic()+3
        while time.monotonic() < deadline:
            if s.readline().startswith(f"V,{args.uid},".encode("ascii")):
                break
        else:
            raise RuntimeError("Check Wi-Fi board UID and port")
        with (dest/f"coach-{args.uid}-{time.time_ns()}.txt").open("x") as log:
            try:
                if not train(s, args, log):
                    raise SystemExit("Timed out, inspect counts")
            finally:
                s.write(b"0f")


if __name__ == "__main__":
    main()
