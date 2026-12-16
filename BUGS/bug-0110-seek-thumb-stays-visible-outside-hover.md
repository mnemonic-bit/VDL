## 110. [Resolved] The seek thumb stays visible outside the Seek control during playback

**Severity:** Low

**Status:** Reproduced in Chromium and fixed locally in version `1.6.1`.

### Reported behavior

While a video is playing and the player controls are visible, the Seek control
shows a circular thumb at the current playback position even when the mouse is
elsewhere in the player.

### Steps to reproduce

1. Open a seekable video in the built-in player and start playback.
2. Reveal the player controls and move the mouse over the Seek control at the
   bottom of the player.
3. Move the mouse from the Seek control to another visible player control.
   Observe whether the circular thumb remains visible while playback continues.

### Expected behavior and acceptance criteria

- **AC-1** While the video is playing and the player controls are visible,
  verify that the seek thumb is hidden when the mouse is outside the Seek control.
- **AC-2** Move the mouse onto any part of the Seek control, including a point
  away from the current playback position. Verify that the seek thumb appears
  immediately at the current playback position, without a click.
- **AC-3** Move the mouse off the Seek control while the rest of the player
  controls are still visible. Verify that the seek thumb hides immediately
  and that the timeline continues to update during playback.

Run the checks in the overlay and in fullscreen with VDL's custom player
controls. [Player timeline behavior](../FEATURES/feature-0077-show-buffered-ranges-in-the-player-timeline.md#timeline-behavior)

### Cause and fix

The custom range-thumb styles drew the thumb regardless of pointer position.
On devices with a hover-capable primary pointer, the styles now hide the thumb
outside the Seek control. The existing thumb dimensions keep the position and
drag target steady when its opacity changes. The track and playback clock
continue to update.

### Verification

- `failed` on the baseline in Chromium. Both modes drew the thumb while the
  pointer was over Play/Pause.
- `passed` in Chromium and Firefox after the fix. Both modes hid the thumb
  outside Seek, revealed it at the playback position on hover near the edge
  of the control, and kept advancing the timeline after the pointer left.
  [Custom controls browser regressions](../tests/browser/custom-controls.spec.cjs)
- `passed` in Chromium. `python3 tests/run-area.py playback --layer browser`
  ran 167 playback tests.
- `passed`. `python3 tests/run-area.py --check` validated the test-area map.
- `passed`. `./tests/run-all.sh --unit` ran 1,087 tests with 11 skips
  and 92.4% `vdl.py` line coverage on Python 3.12.
