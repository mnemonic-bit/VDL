## 87. The F shortcut reveals hidden controls on fullscreen entry

**Severity:** Low

**Status:** Open. User-reported behavior reviewed against commit `67f3c77`
(version `0.69.0`).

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

### Source findings

`handlePlayerShortcut` calls `requestPlayerFullscreen` for `F`. The custom
controls' `fullscreenchange` listener calls `showPlayerControls`
unconditionally. `showPlayerControls` makes the controls visible and restarts
the idle timer. [Shortcut handler](../static/app.js#L9532) ·
[Fullscreen listener](../static/app.js#L7234) ·
[Visibility and timer](../static/app.js#L8266)

### Verification

- `passed` — Source review confirmed the unconditional reveal and timer reset.
- `not_run` — The browser reproduction and acceptance checks remain pending.
