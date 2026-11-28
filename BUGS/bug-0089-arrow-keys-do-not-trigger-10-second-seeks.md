## 89. Arrow keys do not trigger 10-second seeks in the built-in player

**Severity:** Low

**Status:** Open. User-reported behavior reviewed against commit `67f3c77`
(version `0.69.0`).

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

### Source findings

`handlePlayerShortcut` handles `F` and Space. The seek buttons apply a
relative offset of `-10` or `+10` seconds through `commitPlayerSeek`, which
limits the target to the available seekable ranges. The focused Seek and
Volume sliders already use arrow keys for their native range adjustments.
[Shortcut handler](../static/app.js#L9532) ·
[Seek buttons](../static/app.js#L7086) ·
[Seek limits](../static/app.js#L7031) ·
[Slider keyboard checks](../tests/browser/player-fullscreen-shortcut.spec.cjs#L52)

### Verification

- `passed` — Source review confirmed the missing arrow-key bindings and the
  existing 10-second button actions.
- `not_run` — Browser reproduction and acceptance checks remain pending.
