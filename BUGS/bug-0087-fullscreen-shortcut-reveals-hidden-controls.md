## 87. The F shortcut reveals hidden controls on fullscreen entry

**Severity:** Low

**Status:** Fixed locally in version `0.69.5`. The original report reviewed
the user-reported behavior against commit `67f3c77` (version `0.69.0`).

### Actual behavior

During playback in the built-in player overlay, the controls hide after the
normal idle delay. Pressing `F` then enters fullscreen and briefly brings the
controls back into view, covering part of the video until the next idle timeout.

### Reproduction

1. Open a video in the built-in player overlay and let it play with at least
   ten seconds remaining.
2. Move the pointer to the center of the video and leave it still until the
   controls are fully hidden.
3. With the pointer still, press `F` and watch the controls as the player
   enters fullscreen.

### Expected behavior and acceptance criteria

- **AC-1** With the controls hidden, press `F` while the video is playing in
  the overlay. Verify that playback continues in fullscreen and the controls
  stay hidden throughout entry and while the pointer remains still. Move the
  pointer over the video and verify that the controls appear normally.
- **AC-2** During a separate overlay playback session, move the pointer over
  the center of the video to show the controls. Wait about two seconds, then
  press `F` while the controls are still visible. Keep the pointer still and
  verify that the controls stay visible through fullscreen entry and start
  hiding after a fresh three-second idle interval, as if the pointer had
  moved at fullscreen entry.

### Baseline source findings

The player container's `keydown` listener revealed the controls before the
document listener processed `F`. The custom controls' `fullscreenchange`
listener also revealed the controls unconditionally during entry.

### Implementation

The player container processes `F` before treating a key press as control
activity. Fullscreen entry synchronizes the controls and refreshes the
three-second idle timer if the controls are visible. Pointer movement reveals
hidden controls after entry.

### Verification

- `failed` on the baseline — Chromium entered fullscreen and revealed the
  controls with the pointer stationary.
- `passed` — The two targeted regressions covered AC-1 and AC-2 in Chromium
  and Firefox. [Player interaction regressions](../tests/browser/player-interactions.spec.cjs)
- `passed` — `python3 tests/run-area.py playback crossfade --layer browser`
  ran 184 Chromium cases.
- `passed` — `python3 tests/run-area.py --check` validated the test-area map.
- `passed` — `./tests/run-all.sh --unit` ran 991 cases with nine skips and
  93.2% `vdl.py` line coverage on Python 3.12. The retry used a memory-backed
  temporary directory after the first run stalled in the asset-queue test.
