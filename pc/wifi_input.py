"""ISM43362 datagrams. Called only from the bridge event loop. The only reply is to a racket asking for the game."""
import asyncio
import re
import time
from collections import defaultdict, deque


def greeting(data):
    """韌體 25 起，球拍連上網路後會問「遊戲在這台電腦嗎」：W?,<uid>,<n>。把 W? 換成 W! 送回去，它就開始送資料。
    回傳 (uid, 回答)；不是招呼就是 None。"""
    match = re.fullmatch(rb"W\?,([0-9A-F]{8}),[0-9]{1,10}\n", data)
    return (match[1].decode(), b"W!" + data[2:]) if match else None


class ArrivalDelay:
    """Estimate excess transit time, not absolute one-way latency.

    Each UID has a different MCU clock. The minimum host-minus-board offset
    over a short window tracks drift without requiring synchronised clocks.
    """
    def __init__(self):
        self.samples = deque(maxlen=256)

    def observe(self, stamp, host_ms):
        if self.samples and stamp < self.samples[-1][0]:
            self.samples.clear()  # reboot or uint32 wrap
        while self.samples and host_ms - self.samples[0][1] > 1500:
            self.samples.popleft()
        offset = host_ms - stamp
        self.samples.append((stamp, host_ms, offset))
        if len(self.samples) < 3:
            return 0
        return max(0, round(offset - min(row[2] for row in self.samples) - 3))

FIELD_COUNTS = {"I": 9, "R": 12, "Q": 8, "H": 11, "G": 11, "L": 11,
                "C": 5, "B": 3, "T": 10}


def decode_packet(data):
    if len(data) > 1024 or not data.endswith(b"\n"):
        raise ValueError("incomplete datagram")
    header, *lines = data.decode("ascii").splitlines()
    magic, uid, sequence, dropped, *extra = header.split(",")
    stamp, copies = None, 0
    if magic == "W2" and len(extra) == 2:
        stamp, copies = map(int, extra)
        if not 0 <= stamp <= 0xffffffff or not 0 <= copies <= 8:
            raise ValueError("bad redundancy header")
    elif magic != "W1" or extra:
        raise ValueError("unsupported version")
    if not re.fullmatch("[0-9A-F]{8}", uid) or not 1 <= len(lines)-copies <= 8:
        raise ValueError("bad header")
    sequence, dropped = int(sequence), int(dropped)
    if not 0 <= sequence <= 0xffffffff or not 0 <= dropped <= 0xffffffff:
        raise ValueError("bad counter")
    for line in lines:
        f = line.split(",")
        if FIELD_COUNTS.get(f[0]) != len(f) and not (f[0] == "I" and len(f) == 10):
            raise ValueError("bad record")
        if f[0] == "I":
            if f[1] != uid:
                raise ValueError("UID mismatch")
        elif not 0 <= int(f[1]) <= 0xffffffff:
            raise ValueError("bad timestamp")
        if any(not -32768 <= int(v) <= 32767 for v in f[2:]):
            raise ValueError("bad sample")
    split = len(lines)-copies
    return uid, sequence, dropped, lines[:split], lines[split:], stamp


def unpack_packet(data):
    """Legacy callers count original records only."""
    return decode_packet(data)[:4]


def recover(previous, seq, current, backup):
    """Return records in time order, raw gaps and repairs, or None for stale packets."""
    step = 1 if previous is None else (seq - previous) & 0xffffffff
    if not 0 < step < 0x80000000:
        return None
    repair = bool(step > 1 and backup)
    return (backup + current if repair else current), step-1, int(repair)


class WifiInput(asyncio.DatagramProtocol):
    """uids：指定收哪幾支、各是玩家幾（start_wifi.bat）。沒指定：有空位就收，座位由 hub 安排（start.bat）。"""
    def __init__(self, hub, uids=()):
        self.hub = hub
        self.fixed = tuple(uids)
        hub.seats.update((u, i) for i, u in enumerate(uids))
        self.links = {}                 # uid -> 這支球拍在 hub 的紀錄，斷線就拿掉
        self.hear = lambda uid, address: None       # 收到球拍的東西就說一聲，見 wifi_reach.py
        self.counts = defaultdict(lambda: {"wifiLost": 0, "wifiRecovered": 0, "wifiPackets": 0})

    def connection_made(self, transport):
        self.transport = transport

    def welcome(self, uid):
        return uid in self.fixed if self.fixed else self.hub.room_for(uid)

    def expire(self):
        now = time.monotonic()
        for uid, link in list(self.links.items()):
            if now - link["seen"] > 3.2:
                del self.links[uid]
                self.hub.leave(link)

    def datagram_received(self, data, addr):
        received_ns = time.perf_counter_ns()
        hello = greeting(data)
        if hello:
            if self.welcome(hello[0]):
                self.transport.sendto(hello[1], addr)
                self.hear(hello[0], addr[0])
            return
        try:
            uid, seq, drops, current, backup, stamp = decode_packet(data)
        except (UnicodeError, ValueError):
            return
        # 插著 USB 的球拍從 USB 收，比較快也不會掉包。招呼照樣回答：線一拔，Wi-Fi 馬上接手
        if not self.welcome(uid):
            return
        self.hear(uid, addr[0])
        if self.hub.on_usb(uid):
            return
        self.expire()
        link = self.links.get(uid)
        new = link is None or not self.hub.seated(link)         # 剛連上，或 USB 接手過又拔掉
        accepted = recover(None if new else link["seq"], seq, current, backup)
        if accepted is None:
            return
        counts = self.counts[uid]
        if new:
            link = {"uid": uid, "port": "Wi-Fi", "ser": None, "ble": None, "delay": ArrivalDelay()}
            if self.hub.sit(link, uid) is None:
                return
            self.links[uid] = link
        idx = self.hub.seats[uid]
        lines, gaps, repaired = accepted
        counts["wifiLost"] += gaps
        counts["wifiRecovered"] += repaired
        counts["wifiPackets"] += 1
        if gaps > repaired:
            self.hub.windows[idx].samples.clear()
        if stamp is not None:
            excess = link["delay"].observe(stamp, received_ns / 1_000_000)
            # Keep G/H sample stamps intact for DTW and orientation matching.
            # Both times come from the MCU clock, including a repaired H.
            timed = []
            for line in lines:
                hit = line.startswith("H,")
                # L with tag 0 follows every H and shares its stamp. Only a fresh one
                # gets lagms: the page then rebuilds the swing if its H never arrived.
                if hit or line.startswith("L,") and line.split(",", 3)[2] == "0":
                    lag = (stamp - int(line.split(",", 2)[1])) & 0xffffffff
                    if lag + excess <= 400:
                        line += f",lagms={lag + excess}"
                    elif hit:
                        continue  # stale queued event must never start a new rally
                elif line.startswith("Q,") and excess > 140:
                    # Do not animate through a burst of stale poses on reconnect.
                    continue
                timed.append(line)
            lines = timed
        with self.hub.lock:
            link.update(counts, boardDrops=drops, seq=seq, seen=time.monotonic())
        control = self.hub.controls.get(uid)
        if control:
            control.heard = link["seen"]          # wifi_pair.py 靠這個發現「板子說在線、卻沒有資料」
        # 剛坐下時，頁面要先收到「誰坐在哪裡」（sit 排進事件迴圈了），再收資料
        send = self.hub.loop.call_soon if new else lambda f, *a: f(*a)
        send(self.hub.broadcast_lines, [f"{idx}|{line}" for line in lines], received_ns)
