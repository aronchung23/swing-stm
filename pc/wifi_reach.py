"""手機熱點上，讓球拍找得到這台電腦。

哪裡有問題：球拍連上熱點了，電腦卻等不到它（12/23 實測，重開 10 次，一次都沒收到資料）。
為什麼：球拍找電腦有兩步靠廣播：喊「遊戲在哪」，和問「這個位址是哪張網卡」（ARP）。
    同一時間另一支球拍收得到這些廣播，這台電腦的無線網卡收不到，所以沒有人回答。
怎麼解決：反過來，電腦先開口。電腦送出去的，球拍都收得到。
    1. 球拍安靜超過 1.5 秒：對它可能在的位址發 ARP 請求。球拍回答時會順便記住電腦的網卡，之後就能直接送過來
    2. 安靜超過 3 秒：再廣播「我在這裡」（W!）。電腦換了位址，球拍也找得到
資料一進來就停。球拍連上以後很少讀信箱，一直喊會塞住它（實測每秒 55 包掉到 11 包）。
"""
import ctypes
import ipaddress
import json
import socket
import sys
import threading
import time
from pathlib import Path

SILENT_SECONDS = 1.5        # 連上的球拍平常每秒送 52 筆，待機也有一筆
SHOUT_AFTER = 3.0
SHOUT_EVERY = 2.5
LOOK_EVERY = .5             # 球拍用過的位址，一直問
SWEEP_EVERY = 2.0           # 熱點上其他的位址也輪流問：換了位址也找得到
SMALL_NETWORK = 32          # iPhone 熱點只有 16 個位址，問得完。家裡和實驗室有 256 個，只問球拍用過的
REST_AFTER = 20.0           # 找了這麼久還沒有，多半是沒開機：其他位址改成偶爾問，頻道留給正在打的那支
REST_EVERY = 10.0
PLACES = 4                  # 每支球拍記幾個用過的位址，跟球拍記得的網路一樣多
FILE = Path(__file__).parent / "logs" / "rackets.json"
NEVER = float("-inf")


def adapters():
    """這台電腦每張網卡的位址和網段。"""
    if sys.platform != "win32":
        return []
    read, size = ctypes.windll.iphlpapi.GetIpAddrTable, ctypes.c_ulong()
    read(None, ctypes.byref(size), 0)
    table = ctypes.create_string_buffer(size.value)
    if read(table, ctypes.byref(size), 0):
        return []
    rows = [table.raw[4 + 24 * k:28 + 24 * k] for k in range(int.from_bytes(table.raw[:4], "little"))]
    cards = [ipaddress.IPv4Interface((r[:4], str(ipaddress.IPv4Address(r[8:12])))) for r in rows if any(r[:4])]
    return [c for c in cards if not c.ip.is_loopback and not c.ip.is_link_local]


def send_arp(target, source):
    """問一次「target 是哪張網卡」。沒有人回答要等兩三秒。不需要系統管理員權限。"""
    mac, size = (ctypes.c_ubyte * 8)(), ctypes.c_ulong(8)
    ctypes.windll.iphlpapi.SendARP(int.from_bytes(target.packed, "little"), int.from_bytes(source.packed, "little"),
                                   mac, ctypes.byref(size))


class Reach(threading.Thread):
    """met()：這次開遊戲見過的球拍（包括插 USB 的）。welcome(uid)：它現在進得來嗎，位子還有沒有空。"""
    def __init__(self, port, met, welcome, file=FILE, cards=adapters, arp=send_arp):
        super().__init__(daemon=True)
        self.port, self.met, self.welcome, self.file, self.cards, self.arp = port, met, welcome, file, cards, arp
        self.heard = {}                 # uid -> 最近一次從 Wi-Fi 聽到它
        self.quiet = {}                 # uid -> 從什麼時候開始沒聲音
        self.swept = self.shouted = NEVER
        self.asking = set()             # 還在等回答的位址，不重複問
        self.sockets = {}
        try:
            self.places = {uid: [str(ipaddress.IPv4Address(a)) for a in used][:PLACES]
                           for uid, used in json.loads(file.read_text(encoding="utf-8")).items()}
        except (OSError, ValueError, AttributeError, TypeError):
            self.places = {}

    def hear(self, uid, address):
        """從 Wi-Fi 收到這支球拍的東西。只在事件迴圈裡呼叫。"""
        self.heard[uid] = time.monotonic()
        used = self.places.get(uid, [])
        if used[:1] != [address]:
            self.places = {**self.places, uid: [address, *(a for a in used if a != address)][:PLACES]}
            try:
                self.file.parent.mkdir(exist_ok=True)
                self.file.write_text(json.dumps(self.places), encoding="utf-8")
            except OSError:
                pass

    def run(self):
        while True:
            self.look(time.monotonic())
            time.sleep(LOOK_EVERY)

    def look(self, now):
        everyone = {*self.places, *self.met()} or {None}                # None：這台電腦還沒見過任何球拍
        silent = [u for u in everyone if not u or now - self.heard.get(u, NEVER) > SILENT_SECONDS and self.welcome(u)]
        self.quiet = {u: self.quiet.get(u, now) for u in silent}
        if not silent:
            return
        sweep = now - self.swept >= (SWEEP_EVERY if now - max(self.quiet.values()) < REST_AFTER else REST_EVERY)
        if sweep:
            self.swept = now
        late = [u for u, since in self.quiet.items() if u and now - since > SHOUT_AFTER]
        if now - self.shouted < SHOUT_EVERY:
            late = []
        elif late:
            self.shouted = now
        used = {ipaddress.IPv4Address(a) for u in silent for a in self.places.get(u, [])}
        for card in self.cards():
            for uid in late:
                self.shout(card.ip, uid)
            hosts = {a for a in used if a in card.network}
            if sweep and card.network.num_addresses <= SMALL_NETWORK:
                hosts.update(card.network.hosts())
            for host in hosts - self.asking - {card.ip}:
                self.asking.add(host)
                threading.Thread(target=self.ask, args=(host, card.ip), daemon=True).start()

    def ask(self, host, source):
        try:
            self.arp(host, source)
        finally:
            self.asking.discard(host)

    def shout(self, source, uid):
        """每張網卡各用一個 socket：不指定的話，Windows 會把廣播送去別張網卡（例如 VirtualBox 的）。"""
        try:
            if source not in self.sockets:
                self.sockets[source] = s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                s.bind((str(source), 0))
            self.sockets[source].sendto(f"W!,{uid},0\n".encode(), ("255.255.255.255", self.port))
        except OSError:                     # 剛換網路，這張網卡沒了：下次重開一個
            self.sockets.pop(source).close()
