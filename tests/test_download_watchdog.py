import math
import unittest

from download_watchdog import DownloadSpeedWindow


class DownloadSpeedWindowTest(unittest.TestCase):
    def setUp(self):
        self.started_at = 6.417044672332176
        self.now = self.started_at
        self.speed = DownloadSpeedWindow(clock=lambda: self.now)

    def at(self, elapsed):
        self.now = self.started_at + elapsed

    def test_silent_transfer_reports_zero_and_warns_after_five_minutes(self):
        self.at(9.999)
        self.assertEqual(self.speed.sample(), (None, False))
        self.at(10)
        self.assertEqual(self.speed.sample(), (0, False))
        self.at(299.999)
        self.assertEqual(self.speed.sample(), (0, False))
        self.at(300)
        self.assertEqual(self.speed.sample(), (0, True))

    def test_window_drops_oldest_interval_and_compares_unrounded_speed(self):
        for index in range(30):
            self.at(index * 10 + 1)
            self.speed.record_bytes({0: 1200, 4: 2400, 29: 3600}.get(index, 0))
            self.at((index + 1) * 10)
            sample = self.speed.sample()
        self.assertEqual(sample, (24, True))

        self.at(301)
        self.speed.record_bytes(301199)
        self.at(310)
        self.assertEqual(self.speed.sample(), (307199 / 300, True))

        self.at(311)
        self.speed.record_bytes(1)
        self.at(320)
        self.assertEqual(self.speed.sample(), (1024, False))

    def test_bytes_at_boundary_belong_to_next_interval(self):
        self.at(10)
        first_deadline = self.now
        self.now = math.nextafter(first_deadline, -math.inf)
        self.speed.record_bytes(100)
        self.assertGreater(self.speed.seconds_until_check(), 0)
        self.assertEqual(self.speed.sample(), (None, False))

        self.now = first_deadline
        self.speed.record_bytes(300)
        self.assertEqual(self.speed.seconds_until_check(), 0)
        self.assertEqual(self.speed.sample(), (10, False))
        self.at(20)
        self.assertEqual(self.speed.sample(), (20, False))

    def test_delayed_sample_preserves_observation_intervals_and_expires_bytes(self):
        self.at(8)
        self.speed.record_bytes(2000)
        self.at(25)
        self.speed.record_bytes(6000)
        self.at(27)
        self.assertEqual(self.speed.sample(), (100, False))
        self.assertAlmostEqual(self.speed.seconds_until_check(), 3)
        self.at(35)
        self.assertEqual(self.speed.sample(), (8000 / 30, False))
        self.at(60 * 60 * 24)
        self.assertEqual(self.speed.sample(), (0, True))

    def test_fresh_window_and_other_workers_have_independent_measurements(self):
        self.at(5)
        second = DownloadSpeedWindow(clock=lambda: self.now)
        self.speed.record_bytes(20000)
        second.record_bytes(1200)
        self.at(10)
        self.assertEqual(self.speed.sample(), (2000, False))
        self.assertEqual(second.sample(), (None, False))
        self.at(15)
        self.assertEqual(second.sample(), (120, False))

        self.at(300)
        self.assertEqual(self.speed.sample(), (20000 / 300, True))
        restarted = DownloadSpeedWindow(clock=lambda: self.now)
        self.assertEqual(restarted.sample(), (None, False))
        self.at(310)
        self.assertEqual(restarted.sample(), (0, False))
