"""Rolling media transfer measurement for one active download worker."""

from collections import deque
from itertools import repeat
import threading
import time


_INTERVAL_SECONDS = 10
_WINDOW_INTERVALS = 30
_SLOW_BYTES_PER_SECOND = 1024


class DownloadSpeedWindow:
    def __init__(self, *, clock=time.monotonic):
        self._clock = clock
        self._lock = threading.Lock()
        self._started_at = clock()
        self._interval = 0
        self._sampled_interval = 0
        self._received = 0
        self._completed = deque(maxlen=_WINDOW_INTERVALS)

    def _deadline(self, interval):
        return self._started_at + interval * _INTERVAL_SECONDS

    def _advance(self, now):
        if now < self._deadline(self._interval + 1):
            return

        interval = int((now - self._started_at) // _INTERVAL_SECONDS)
        # Float subtraction can round across a deadline. Use the same absolute
        # boundaries for byte observations and wakeups.
        if now >= self._deadline(interval + 1):
            interval += 1
        elif now < self._deadline(interval):
            interval -= 1
        elapsed = interval - self._interval

        self._completed.append(self._received)
        # Bound the work when a delayed check spans more than a full window.
        self._completed.extend(repeat(0, min(elapsed - 1, _WINDOW_INTERVALS)))
        self._received = 0
        self._interval = interval

    def record_bytes(self, byte_count):
        """Record bytes as the media transport receives them."""
        with self._lock:
            self._advance(self._clock())
            self._received += byte_count

    def sample(self):
        """Return the bytes per second and warning from completed intervals."""
        with self._lock:
            self._advance(self._clock())
            self._sampled_interval = self._interval
            intervals = len(self._completed)
            if not intervals:
                return None, False

            duration = intervals * _INTERVAL_SECONDS
            received = sum(self._completed)
            slow = intervals == _WINDOW_INTERVALS and received < duration * _SLOW_BYTES_PER_SECOND
            return received / duration, slow

    def seconds_until_check(self):
        """Return the delay until another completed interval needs sampling."""
        with self._lock:
            # A byte observation can advance the intervals before the sampler wakes.
            deadline = self._deadline(self._sampled_interval + 1)
            return max(0.0, deadline - self._clock())
