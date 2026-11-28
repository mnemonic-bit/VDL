## 89. Arrow keys do not trigger 10-second seeks in the built-in player

**Severity:** Low

**Status:** Fixed locally in version `0.69.7`. The original report reviewed
the user-reported behavior against commit `67f3c77` (version `0.69.0`).

### Actual behavior

The built-in player has **Rewind 10 seconds** and **Forward 10 seconds**
buttons. With focus on the player itself, Left Arrow and Right Arrow do not
trigger those actions during playback.

### Reproduction

1. Open a seekable video in the built-in player and start playback at a
   position with more than 10 seconds available in both directions.
2. With focus on the player itself, press Left Arrow once and watch the
   playback position. Press Right Arrow once and watch the position again.
3. At a comparable position, click **Rewind 10 seconds** and then
   **Forward 10 seconds**. Compare the jumps with the arrow-key behavior.

### Expected behavior and acceptance criteria

- **AC-1** In the overlay and in fullscreen, press Left Arrow or Right Arrow
  once while a seekable video is playing. Verify that Left Arrow rewinds
  10 seconds and Right Arrow advances 10 seconds from the position at the
  time of the keypress. Verify that the same video keeps playing.
- **AC-2** Compare each key with its matching button near the start and end
  of the video and when seeking is unavailable. Verify that the key uses the
  same seek limits as the button and performs no seek when the button is
  disabled.
- **AC-3** With focus on the Seek or Volume slider, press Left Arrow and
  Right Arrow. Verify that each key still adjusts the focused slider using
  its existing step and triggers no separate 10-second seek.

### Baseline source findings

`handlePlayerShortcut` handles `F` and Space. The seek buttons apply a
relative offset of `-10` or `+10` seconds through `commitPlayerSeek`, which
limits the target to the available seekable ranges. The focused Seek and
Volume sliders already use arrow keys for their native range adjustments.
[Shortcut handler](../static/app.js#L9589) ·
[Seek buttons](../static/app.js#L7128) ·
[Seek limits](../static/app.js#L7073)

### Implementation

The player shortcut handler activates the matching seek button for Left Arrow
and Right Arrow. The button applies the existing seek limits and skips the
action while disabled. Focused controls retain their native arrow-key behavior.

### Verification

- `failed` on the baseline — Chromium recorded zero seek updates for the
  arrow keys in the overlay and fullscreen. The slider checks passed.
- `passed` — Four targeted regressions covered AC-1 through AC-3 in Chromium
  and Firefox. [Player seek regressions](../tests/browser/player-buffering-actions.spec.cjs#L424)
- `passed` — `python3 tests/run-area.py playback --layer browser` ran 157
  Chromium cases.
- `passed` — `python3 tests/run-area.py --check` validated the test-area map.
- `passed` — `./tests/run-all.sh --unit` ran 991 cases with nine skips and
  93.2% `vdl.py` line coverage on Python 3.12.
