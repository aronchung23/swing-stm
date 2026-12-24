import asyncio
import json
import io
import itertools
import ipaddress
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from bridge import Hub
from stroke_model import StrokeWindow, read_model, predict
from wifi_input import WifiInput, unpack_packet, decode_packet, recover
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from wifi_setup import choose_network, config_frame, observe


def motion(label):
    window = StrokeWindow()
    for t in range(0, 201, 5):
        axes = [0, 0, 0, 0, 0, 0]
        axes[(label-1)%3] = t
        axes[3+(label-1)%3] = t if label < 4 else -t
        window.push(["R",t,*axes[:3],0,0,0,*axes[3:],0])
    return window


class LocalTests(unittest.TestCase):
    def test_play_requires_udp_pose_and_heartbeat_but_trial_also_needs_motion(self):
        board = "733D681A"
        pose = b"Q,40,10000,0,0,0,0,1000\n"
        info = b"I,733D681A,14,1,208,0,0,0,0,0\n"
        for data, quick, expected in ((pose, True, False), (info, True, False),
                                      (pose+info, True, True), (pose+info, False, False)):
            ser = Mock(in_waiting=0)
            ser.read.return_value = info+pose
            with patch("wifi_setup.socket.socket") as socket, patch("builtins.print"), \
                 patch("wifi_setup.time.monotonic", side_effect=itertools.count(0, .2)):
                udp = socket.return_value.__enter__.return_value
                udp.recvfrom.side_effect = [(b"W1,733D681A,2,0\n"+data, None)] + [BlockingIOError()] * 30
                self.assertEqual(observe(ser, board, "127.0.0.1", io.StringIO(),
                                         quick=quick, duration=3), expected)

    def test_local_wifi_picker(self):
        ser = Mock()
        ser.readline.side_effect = [b"V,checking\n", b"V,ssid,6162\n", b"V,ssid,6162\n",
                                    b"V,ssid,001b\n", b"V,ssid,6364\n", b"V,end\n"]
        with patch("builtins.input", return_value="2"), patch("builtins.print"):
            self.assertEqual(choose_network(ser,"ready"),"cd")
        ser.write.assert_called_once_with(b"?")

    def test_wifi_config_fits_uart_and_raw_is_opt_in(self):
        ip = ipaddress.IPv4Address("192.0.2.10")
        frame = config_frame(ip, b"a"*32, b"b"*63, False)
        self.assertEqual(frame[:10], b"@c000020a/")
        raw = config_frame(ip, b"a"*32, b"b"*63, True)
        self.assertEqual(raw, frame[:-1]+b"/raw\n")
        self.assertLess(len(raw), 208)
        for ssid, pw in ((b"",b"x"*8),(b"a",b"x"*7),(b"a\n",b"x"*8)):
            with self.assertRaises(ValueError):
                config_frame(ip,ssid,pw,False)

    def test_holdout_cannot_train_and_gap_rejects(self):
        uid = "733D681A"
        feats = {c: motion(c).feature(220, 20) for c in range(1,5)}
        self.assertTrue(all(feats.values()))
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)/"swings.jsonl"
            rows = [dict(uid=uid,split="train",label=c,feature=f) for c,f in feats.items()]
            rows += [dict(uid=uid,split="test",label=1,feature=feats[2])]*5
            data.write_text("\n".join(map(json.dumps,rows)), encoding="utf-8")
            model=read_model(data)[uid]
            self.assertEqual([predict(model,f) for f in feats.values()],[1,2,3,4])
        window = motion(1)
        del window.samples[20]
        self.assertIsNone(window.feature(220,20))
        self.assertIsNone(window.feature(800,0))

    def test_datagram_is_validated_as_a_whole(self):
        self.assertEqual(predict({1:[1], 2:[-1]}, [0]), 0)
        uid, seq, drops, lines = unpack_packet(b"W1,733D681A,10,0\nI,733D681A,12,1,0,0,0,0,0,1\n")
        self.assertEqual((uid,seq,drops,len(lines)), ("733D681A",10,0,1))
        for bad in (b"W1,733D681A,1,0\nG,1,1\n", b"W1,733D681A,1,0\nI,78396912,8,0,208,0,0,0,0\n"):
            with self.assertRaises(ValueError):
                unpack_packet(bad)


class UdpTests(unittest.IsolatedAsyncioTestCase):
    async def test_recover_one_lost_hit_without_duplicate_or_stale_serve(self):
        uid = "733D681A"
        hub = Hub(asyncio.get_running_loop())
        hub.broadcast_lines = Mock()
        wifi = WifiInput(hub, [uid])
        backup = "G,101,1,4,12,4,12,-1,-1,85,40\nH,101,990,990,0,0,10000,0,0,0,3200\n"
        def send(seq, tick):
            wire = f"W2,{uid},{seq},0,{tick},2\nQ,{tick},10000,0,0,0,0,1000\n"+backup
            wifi.datagram_received(wire.encode(), ("192.0.2.5", 8767))
        send(0xffffffff, 80)
        await asyncio.sleep(0)
        send(1, 120)
        lines = hub.broadcast_lines.call_args.args[0]
        self.assertEqual([line[2] for line in lines], ["G","H","Q"])
        self.assertTrue(lines[1].endswith(",lagms=19"))
        send(0, 101)
        send(1, 120)
        self.assertEqual(hub.broadcast_lines.call_count, 2)
        self.assertEqual((wifi.counts[uid]["wifiLost"], wifi.counts[uid]["wifiRecovered"]), (1,1))
        send(4, 900)
        self.assertFalse(any("|H," in s for s in hub.broadcast_lines.call_args.args[0]))
        self.assertEqual(recover(3,6,["a"],["b"]), (["b","a"],2,1))
        for extra in ("100,1", "100,-1", "4294967296,0"):
            with self.assertRaises(ValueError):
                decode_packet(f"W2,{uid},5,0,{extra}\nB,90,1\n".encode())

    async def test_swing_timing_carries_lag_when_the_hit_and_its_backup_are_lost(self):
        uid = "733D681A"
        hub = Hub(asyncio.get_running_loop())
        hub.broadcast_lines = Mock()
        wifi = WifiInput(hub, [uid])
        def send(seq, tick, *backup):
            wire = "\n".join((f"W2,{uid},{seq},0,{tick},{len(backup)}", f"Q,{tick},10000,0,0,0,0,1000", *backup, ""))
            wifi.datagram_received(wire.encode(), ("192.0.2.5", 8767))
            return hub.broadcast_lines.call_args and hub.broadcast_lines.call_args.args[0]
        timing = "0,0,0,0,0,0,0,0"
        send(1, 100)
        await asyncio.sleep(0)
        # 2 (G+H) and 3 (L, with G+H as its backup) are lost. 4 still brings L.
        lines = send(4, 120, f"L,101,0,{timing}")
        self.assertEqual([line[2] for line in lines], ["L","Q"])
        self.assertTrue(lines[0].endswith(",lagms=19"))
        self.assertNotIn("lagms", send(6, 140, f"L,121,34,{timing}")[0])   # probe reply
        self.assertNotIn("lagms", send(8, 900, f"L,141,0,{timing}")[0])    # too old to play

    async def test_reordered_packets_duplicates_and_expiry(self):
        hub = Hub(asyncio.get_running_loop())
        hub.broadcast_lines = Mock()
        uid = "733D681A"
        wifi = WifiInput(hub, [uid])
        def send(n, who=uid):
            wifi.datagram_received(f"W1,{who},{n},3\nB,500,1\n".encode(), ("127.0.0.1",40000))
        send(5)
        await asyncio.sleep(0)
        send(7); send(6); send(7); send(8,"ABCDEF12")
        self.assertEqual(hub.broadcast_lines.call_count,2)
        self.assertEqual(json.loads(hub.status_json())["boards"][0]["wifiLost"],1)
        wifi.links[uid]["seen"]=0
        wifi.expire()
        self.assertFalse(hub.boards)
        send(0)
        await asyncio.sleep(0)
        self.assertEqual(hub.broadcast_lines.call_count,3)
