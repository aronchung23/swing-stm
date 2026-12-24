"""球拍插上電源就能打：廣播找電腦、誰坐哪個位子、USB 和 Wi-Fi 互相接手。"""
import asyncio
from contextlib import redirect_stdout
import io
import json
from types import SimpleNamespace
import threading
import time
import unittest
from unittest import mock

import bridge
from bridge import Hub, USB_NAME_SECONDS
from wifi_input import WifiInput, greeting

A, B, C = "78396912", "733D681A", "0C0C0C0C"
HOME = ("192.0.2.50", 8767)


def packet(uid, seq, tick=5000, line=None):
    return f"W2,{uid},{seq},0,{tick},0\n{line or f'Q,{tick},10000,0,0,0,0,1000'}\n".encode()


class Table(unittest.IsolatedAsyncioTestCase):
    """一個 hub 加上一個假的 UDP socket。lines：頁面依序收到的東西。"""
    async def asyncSetUp(self):
        quiet = redirect_stdout(io.StringIO())
        quiet.__enter__()
        self.addCleanup(quiet.__exit__, None, None, None)
        self.hub = Hub(asyncio.get_running_loop())
        self.lines = []
        self.hub.broadcast = lambda text, received_ns=None: self.lines.append(text)
        self.wifi = self.listen()
        self.seq = 0

    def listen(self, uids=()):
        wifi = WifiInput(self.hub, uids)
        self.answers = []
        wifi.connection_made(SimpleNamespace(sendto=lambda data, addr: self.answers.append((data, addr))))
        return wifi

    async def settle(self):
        for _ in range(3):
            await asyncio.sleep(0)

    def hello(self, uid, n=1):
        """球拍問「遊戲在這裡嗎」，回傳有沒有得到回答。"""
        self.answers.clear()
        self.wifi.datagram_received(f"W?,{uid},{n}\n".encode(), HOME)
        if self.answers:
            self.assertEqual(self.answers, [(f"W!,{uid},{n}\n".encode(), HOME)])
        return bool(self.answers)

    async def data(self, uid, **kw):
        self.seq += 1
        self.wifi.datagram_received(packet(uid, self.seq, **kw), HOME)
        await self.settle()

    def usb(self, port="COM6"):
        return {"port": port, "ser": mock.Mock(), "uid": None, "ble": None}

    def status(self): return json.loads(self.hub.status_json())
    def who(self): return {b["idx"]: (b["uid"], b["port"]) for b in self.status()["boards"]}


class GreetingTest(Table):
    async def test_only_a_well_formed_question_is_answered(self):
        self.assertTrue(self.hello(A, 4294967295))
        for bad in (b"W?,78396912,1", b"W?,7839691,1\n", b"W?,7839691a,1\n", b"W!,78396912,1\n", b"W?,78396912,\n",
                    b"W?,78396912,1\nQ,1\n", b"xW?,78396912,1\n", b"W?,78396912,12345678901\n", b"", b"\xff\xff"):
            self.assertIsNone(greeting(bad), bad)
            self.answers.clear()
            self.wifi.datagram_received(bad, HOME)
            self.assertEqual(self.answers, [], bad)
        self.assertEqual(self.who(), {})                     # 只打招呼還沒有資料，不占位子

    async def test_first_come_first_seated_and_a_third_racket_is_ignored(self):
        for uid in (A, B):
            self.assertTrue(self.hello(uid))
            await self.data(uid)
        self.assertEqual(self.who(), {0: (A, "Wi-Fi"), 1: (B, "Wi-Fi")})
        self.assertFalse(self.hello(C))
        await self.data(C)
        self.assertEqual(self.who(), {0: (A, "Wi-Fi"), 1: (B, "Wi-Fi")})
        self.assertTrue(self.hello(A) and self.hello(B))     # 打到一半球拍還是會問

    async def test_page_learns_who_sits_where_before_the_first_data(self):
        await self.data(A)
        self.assertEqual([s[0] for s in self.lines], ["{", "0"])
        self.assertEqual(json.loads(self.lines[0])["boards"][0]["uid"], A)

    async def test_rackets_chosen_by_start_wifi_bat_keep_their_order(self):
        self.wifi = self.listen([A, B])
        self.assertFalse(self.hello(C))
        await self.data(C)
        await self.data(B)
        self.assertTrue(self.hello(A))
        self.assertEqual(self.who(), {1: (B, "Wi-Fi")})
        await self.data(A)
        self.assertEqual(self.who(), {0: (A, "Wi-Fi"), 1: (B, "Wi-Fi")})


class UsbFirstTest(Table):
    async def test_wireless_rackets_wait_until_usb_rackets_are_known(self):
        self.hub.scanned = False                             # 剛啟動，還沒看過有哪些序列埠
        self.assertFalse(self.hello(B))
        await self.data(B)
        self.hub.scanned = True
        self.hub.ports["COM6"] = time.monotonic()            # 剛打開，還沒報上名字
        self.assertFalse(self.hello(B))
        await self.data(B)
        self.assertEqual(self.who(), {})
        self.hub.ports["COM6"] = time.monotonic() - USB_NAME_SECONDS - .1        # 一直沒有報名：不等了
        self.assertTrue(self.hello(B))
        self.hub.ports["COM6"] = None                        # 報名了
        self.assertEqual(self.hub.sit(self.usb(), A), 0)
        await self.data(B)
        self.assertEqual(self.who(), {0: (A, "COM6"), 1: (B, "Wi-Fi")})

    async def test_same_racket_on_usb_and_wifi_is_one_player_and_usb_wins(self):
        entry = self.usb()
        self.hub.sit(entry, A)
        await self.settle()
        self.lines.clear()
        self.assertTrue(self.hello(A))                       # 照樣回答：黃燈不會亂閃，拔線馬上接手
        await self.data(A)
        self.assertEqual((self.who(), self.lines), ({0: (A, "COM6")}, []))
        self.hub.leave(entry)                                # 拔掉 USB
        await self.data(A)
        self.assertEqual(self.who(), {0: (A, "Wi-Fi")})
        self.assertTrue(self.lines[-1].startswith("0|Q,"))
        self.assertEqual(self.status()["boards"][0]["wifiLost"], 0)              # USB 的時候沒收的不算掉包

    async def test_plugging_in_usb_keeps_the_player_number(self):
        for uid in (A, B):
            await self.data(uid)
        entry = self.usb()
        self.assertEqual(self.hub.sit(entry, B), 1)          # 兩個位子都滿了，它還是坐得回自己的
        await self.data(B)
        self.assertEqual(self.who(), {0: (A, "Wi-Fi"), 1: (B, "COM6")})
        self.wifi.links[B]["seen"] = 0
        self.wifi.expire()                                   # 舊的 Wi-Fi 紀錄過期，不能把 USB 趕走
        self.assertEqual(self.who()[1], (B, "COM6"))
        self.hub.leave(entry)
        await self.data(B)
        self.assertEqual(self.who()[1], (B, "Wi-Fi"))

    async def test_usb_board_without_a_name_moves_to_its_own_seat_later(self):
        await self.data(B)
        entry = self.usb()
        self.assertEqual(self.hub.sit(entry), 1)             # 沒有心跳，先給位子，畫面才看得出有問題
        self.assertEqual(self.who(), {0: (B, "Wi-Fi"), 1: (None, "COM6")})
        self.assertEqual(self.hub.sit(entry, B), 0)          # 原來就是 Wi-Fi 上的那一支
        self.assertEqual(self.who(), {0: (B, "COM6")})
        other = self.usb("COM5")
        self.assertEqual((self.hub.sit(other), self.hub.sit(other, A)), (1, 1))   # 不是的話位子照舊

    async def test_bluetooth_link_is_closed_when_usb_takes_over(self):
        client = mock.Mock(disconnect=mock.AsyncMock())
        self.hub.sit({"port": "BLE", "ser": None, "uid": A, "ble": client}, A)
        self.hub.sit(self.usb(), A)
        await self.settle()
        client.disconnect.assert_awaited_once()


class LostTest(Table):
    async def test_silent_racket_frees_the_seat_and_returns_to_it(self):
        for uid in (A, B):
            await self.data(uid)
        self.assertEqual(self.status()["lost"], [])
        self.wifi.links[A]["seen"] -= 3
        self.wifi.expire()
        self.assertEqual(self.who()[0][0], A)
        self.wifi.links[A]["seen"] -= .3
        self.wifi.expire()
        self.assertEqual(self.who(), {1: (B, "Wi-Fi")})
        self.assertEqual([(l["idx"], l["uid"], l["wireless"]) for l in self.status()["lost"]], [(0, A, True)])
        self.assertTrue(self.hello(A))
        await self.data(A)
        self.assertEqual((self.who()[0], self.status()["lost"]), ((A, "Wi-Fi"), []))

    async def test_lost_racket_that_comes_back_on_usb_is_no_longer_missing(self):
        await self.data(A)
        self.wifi.links[A]["seen"] = 0
        self.wifi.expire()
        self.assertEqual(self.hub.sit(self.usb(), A), 0)
        self.assertEqual(self.status()["lost"], [])

    async def test_seat_taken_by_another_racket_is_not_reported_missing(self):
        await self.data(A)
        self.wifi.links[A]["seen"] = 0
        self.wifi.expire()
        await self.data(B)
        self.assertEqual((self.who(), self.status()["lost"]), ({0: (B, "Wi-Fi")}, []))


class Port:
    """假的序列埠：依時間吐出資料，時間到了就拔線。script：[(第幾秒, 內容), …]"""
    in_waiting = 0
    def __init__(self, script, life): self.script, self.end, self.start = list(script), life, time.monotonic()
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def reset_input_buffer(self): pass
    def write(self, data): pass

    def read(self, _):
        now = time.monotonic() - self.start
        if now > self.end:
            raise bridge.serial.SerialException("拔掉了")
        if self.script and self.script[0][0] <= now:
            return self.script.pop(0)[1]
        time.sleep(.005)
        return b""


class SerialTest(Table):
    async def read(self, **ports):
        """同時打開幾個序列埠，讀到拔線為止。回傳過程中出現過的座位安排。"""
        seen = []
        real = {name: Port(script, .5) for name, script in ports.items()}
        with mock.patch.object(bridge.serial, "Serial", lambda name, *_, **__: real[name]), \
             mock.patch.object(bridge, "USB_NAME_SECONDS", .15):
            for name in ports:
                self.hub.ports[name] = time.monotonic()
            threads = [threading.Thread(target=self.hub.read_port, args=(name,)) for name in ports]
            for t in threads:
                t.start()
            while any(t.is_alive() for t in threads):
                now = {i: v[0] for i, v in self.who().items()}
                if not seen or seen[-1] != now:
                    seen.append(now)
                await asyncio.sleep(.005)
        await self.settle()
        self.assertEqual((self.who(), self.hub.ports), ({}, {}))
        return seen

    async def test_port_order_decides_the_player_even_if_the_second_speaks_first(self):
        seen = await self.read(COM5=[(.10, f"x\nI,{A},25,1\n".encode())], COM6=[(.02, f"x\nI,{B},22,1\n".encode()), (.12, b"Q,1\n")])
        self.assertIn({0: A, 1: B}, seen)
        self.assertNotIn(B, [s.get(0) for s in seen])
        self.assertIn("1|Q,1", self.lines)

    async def test_board_without_heartbeat_is_shown_anyway(self):
        seen = await self.read(COM6=[(.01, b"x\nE,IMU\n"), (.25, b"E,IMU\n"), (.35, f"I,{A},22,1\n".encode())])
        self.assertEqual(seen, [{}, {0: None}, {0: A}, {}] if seen[-1] == {} else [{}, {0: None}, {0: A}])
        self.assertIn("0|E,IMU", self.lines)

    async def test_settings_replies_never_reach_the_page(self):
        await self.read(COM6=[(.01, f"x\nI,{A},25,1\n".encode()), (.05, b"V,ssid,414243\nQ,2\n")])
        self.assertIn("0|Q,2", self.lines)
        self.assertFalse([s for s in self.lines if "V," in s])


if __name__ == "__main__":
    unittest.main()
