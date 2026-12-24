"""手機熱點上，電腦主動找球拍：什麼時候問、問哪些位址、什麼時候停。"""
import ipaddress
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest

import wifi_reach
from wifi_reach import Reach

A, B = "78396912", "733D681A"
PHONE = ipaddress.IPv4Interface("172.20.10.3/28")
HOME = ipaddress.IPv4Interface("192.168.0.245/24")


class ReachTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = Path(folder.name) / "logs" / "rackets.json"
        self.asked, self.shouts, self.cards, self.seats, self.full = [], [], [PHONE], [], set()
        self.now = 1000.0

    def start(self):
        reach = Reach(8767, lambda: self.seats, lambda uid: uid not in self.full, self.file, lambda: self.cards,
                      lambda host, source: self.asked.append((str(host), str(source))))
        reach.shout = lambda source, uid: self.shouts.append((round(self.now - 1000, 1), str(source), uid))
        self.addCleanup(setattr, wifi_reach.time, "monotonic", wifi_reach.time.monotonic)
        wifi_reach.time.monotonic = lambda: self.now
        return reach

    def look(self, reach, seconds=0.0):
        """過 seconds 秒，每半秒看一次。回傳這段時間問過哪些位址。"""
        self.asked.clear()
        for _ in range(int(seconds / .5) or 1):
            before = set(threading.enumerate())
            reach.look(self.now)
            for t in set(threading.enumerate()) - before:
                t.join()
            self.now += .5
        return [host for host, _ in self.asked]

    def test_asks_only_while_the_racket_is_silent(self):
        reach = self.start()
        reach.hear(A, "172.20.10.4")
        self.assertEqual(self.look(reach, 1.5), [])
        self.assertIn("172.20.10.4", self.look(reach, 1))
        reach.hear(A, "172.20.10.4")
        self.assertEqual(self.look(reach, 1.5), [])
        self.assertEqual(self.shouts, [])

    def test_known_address_every_time_and_the_whole_phone_network_now_and_then(self):
        reach = self.start()
        reach.hear(A, "172.20.10.4")
        self.now += 2
        asked = self.look(reach, 4)
        self.assertEqual(asked.count("172.20.10.4"), 8)
        self.assertEqual(set(asked), {f"172.20.10.{k}" for k in range(1, 15) if k != 3})     # 不問自己
        self.assertEqual(asked.count("172.20.10.9"), 2)
        self.look(reach, 20)
        self.assertEqual(self.look(reach, 20).count("172.20.10.9"), 2)                       # 很久沒開機：少問一點
        self.assertEqual({source for _, source in self.asked}, {"172.20.10.3"})

    def test_big_network_only_asks_addresses_the_racket_used(self):
        self.cards = [HOME]
        reach = self.start()
        reach.hear(A, "172.20.10.4")
        reach.hear(A, "192.168.0.225")
        self.now += 2
        self.assertEqual(set(self.look(reach, 3)), {"192.168.0.225"})

    def test_shouts_late_and_rarely(self):
        reach = self.start()
        reach.hear(A, "172.20.10.4")
        self.now += 2
        self.look(reach, 11)
        self.assertEqual([t for t, _, _ in self.shouts], [5.5, 8.0, 10.5])                   # 3 秒後才喊，之後每 2.5 秒
        self.assertEqual(self.shouts[0][1:], ("172.20.10.3", A))

    def test_a_racket_without_a_seat_is_left_alone(self):
        reach = self.start()
        reach.hear(A, "172.20.10.4")
        self.full = {A}
        self.now += 60
        self.assertEqual((self.look(reach, 5), self.shouts), ([], []))

    def test_first_time_on_this_computer(self):
        reach = self.start()                                 # 沒見過任何球拍：把熱點問一遍，但不知道要喊誰
        self.assertEqual(len(self.look(reach, 5)) // 13, 3)
        self.assertEqual(self.shouts, [])
        self.seats = [B]                                     # 插過 USB，知道名字了
        self.look(reach, 5)
        self.assertEqual({uid for _, _, uid in self.shouts}, {B})

    def test_remembers_addresses_for_the_next_run(self):
        reach = self.start()
        for k in range(6):
            reach.hear(A, f"192.0.2.{k + 1}")
        reach.hear(A, "192.0.2.4")
        reach.hear(B, "172.20.10.2")
        self.assertEqual(json.loads(self.file.read_text()), {A: [f"192.0.2.{k}" for k in (4, 6, 5, 3)], B: ["172.20.10.2"]})
        again = self.start()
        self.assertEqual(again.places, reach.places)
        self.assertIn("172.20.10.2", self.look(again))       # 重開遊戲，馬上從上次的位址找起
        for broken in ("", "[]", '{"x": 3}', '{"x": ["nonsense"]}', "null"):
            self.file.write_text(broken)
            self.assertEqual(self.start().places, {}, broken)

    def test_does_not_pile_up_when_nobody_answers(self):
        reach, wait = self.start(), threading.Event()
        reach.arp = lambda host, source: (self.asked.append(str(host)), wait.wait(5))
        for _ in range(10):
            reach.look(self.now)
            self.now += .5
        self.assertEqual(len(self.asked), 13)                # 每個位址同時最多一個在等
        wait.set()

    def test_reads_this_computers_adapters(self):
        for card in wifi_reach.adapters():
            self.assertFalse(card.ip.is_loopback or card.ip.is_link_local)
            self.assertIn(card.ip, card.network)


if __name__ == "__main__":
    unittest.main()
