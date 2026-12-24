import unittest
from wifi_input import ArrivalDelay


class ArrivalTest(unittest.TestCase):
    def test_transit_offsets_are_relative_to_each_board(self):
        delay = ArrivalDelay()
        self.assertEqual([delay.observe(t, 22000+t) for t in range(0, 200, 20)], [0]*10)
        self.assertEqual(delay.observe(200, 22283), 80)
        self.assertEqual(delay.observe(300, 22301), 0)
        self.assertEqual(delay.observe(320, 22800), 477)
        self.assertEqual(delay.observe(5, 22801), 0)
        self.assertEqual(delay.observe(32, 22830), 0)
        self.assertEqual(delay.observe(2010, 25000), 0)
