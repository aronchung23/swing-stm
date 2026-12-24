"""Read USB k results from the RACKET_OS_BENCH image, in microseconds."""
import argparse
import csv
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from statistics import median

import serial
from monitor import BAUD, find_ports


def measure(port, rounds):
    rows = []
    with serial.Serial(port, BAUD, timeout=.15) as ser:
        ser.reset_input_buffer()
        for run in range(1, rounds+1):
            ser.write(b"k")
            deadline = time.monotonic()+3
            while time.monotonic()<deadline:
                fields = ser.readline().strip().split(b",")
                if fields[:1] == [b"K"] and len(fields) == 8:
                    reads, mutex, atomic, frames, one, four, errors = map(int, fields[1:])
                    if (reads,frames,errors) != (4096,2048,0):
                        raise ValueError(f"{port}: unexpected counts or FIR mismatch")
                    rows.append((port,run,reads,mutex,atomic,frames,one,four,errors))
                    break
            else:
                raise RuntimeError(f"{port}: no K response; check the benchmark image")
    return rows


if __name__ == "__main__":
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("output", type=Path)
    ap.add_argument("--rounds", type=int, default=9)
    args=ap.parse_args()
    ports=find_ports()
    if not ports or args.rounds < 1:
        ap.error("attach a board and use a positive number of rounds")
    with ThreadPoolExecutor(len(ports)) as pool:
        runs=[pool.submit(measure,p,args.rounds) for p in ports]
        results=[r.result() for r in runs]
    with args.output.open("w",encoding="utf-8-sig",newline="") as f:
        w=csv.writer(f)
        w.writerow(("port","round","reads","mutex_snapshot_us","atomic_flag_us","six_axis_frames",
                    "cmsis_block1_us","cmsis_block4_us","axis_mismatches"))
        for rows in results:
            w.writerows(rows)
            print(rows[0][0], "median us per read (locked, atomic), per frame (1, 4):",
                  *(round(median(r[k]/r[n] for r in rows),3) for k,n in ((3,2),(4,2),(6,5),(7,5))))
