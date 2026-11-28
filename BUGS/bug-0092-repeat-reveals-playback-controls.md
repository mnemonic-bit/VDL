## 92. Repeat current video reveals hidden playback controls

**Severity:** Low

**Status:** Fixed locally in version `0.70.2`. The original report reviewed
commit `9836f0a` (version `0.70.1`).

### Actual behavior

With **Repeat current video** enabled in the built-in player, the same video
starts again automatically. The user reports that the playback controls
reappear at the start of each replay, even when they were hidden at the end
of the previous pass.

### Reproduction

1. Open a seekable video longer than ten seconds in the built-in player and
   enable **Repeat current video** using the infinity button.
2. Move the pointer to the center of the video and keep it still. Let the
   playback controls hide before the video ends.
3. Watch the transition from the end of the video to the start of the next
   pass. Check whether the playback controls briefly reappear.
4. On another pass, move the pointer over the center of the video about one
   second before the end to reveal the controls. Keep the pointer still and
   measure the time from that movement until the controls start hiding.

### Expected behavior and acceptance criteria

- **AC-1** Let the video repeat while the playback controls are hidden. Verify
  that the same video resumes from its start and the controls stay hidden
  throughout the transition. Move the pointer over the video afterward and
  verify that the controls appear.
- **AC-2** Let the video repeat while the playback controls are visible and
  their auto-hide timer is running. Verify that the controls stay visible
  through the transition and begin hiding three seconds after the last
  pointer movement. For a replay one second after that movement, the
  controls should start hiding about two seconds into the next pass.

### Baseline source findings

`completePlayerItem()` pauses, seeks, and resumes the video for repeat
playback. The media event handlers reveal the controls during the restart
and again when forward progress resumes. Each reveal schedules a fresh
three-second auto-hide timer.

### Implementation

The player tracks the repeat restart through the first forward progress.
Automatic media events preserve control visibility and the pending auto-hide
deadline during that transition. Pointer movement can still reveal the
controls. Buffering and playback errors retain their status feedback.

### Verification

- `failed` on the baseline. Chromium recorded a control reveal at replay
  and found the controls still visible at the original idle deadline.
- `passed` in Chromium and Firefox. Two browser regressions verify hidden
  controls through replay, pointer reveal after replay, and the original
  three-second idle deadline.
  [Player interaction regressions](../tests/browser/player-interactions.spec.cjs)
- `passed` — The focused browser union ran 320 Chromium cases across
  playback, crossfade, skip-video-edges, shuffle-clips, playlists, and
  startup-version.
- `passed` — `python3 tests/run-area.py --check` validated the test-area map.
- `passed` — `./tests/run-all.sh --unit` ran 1,005 cases with nine skips and
  93.1% `vdl.py` line coverage on Python 3.12.
