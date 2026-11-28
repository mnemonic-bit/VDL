## 92. Repeat current video reveals hidden playback controls

**Severity:** Low

**Status:** Open. User report reviewed against commit `9836f0a` (version
`0.70.1`).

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
playback. The media event handlers clear playback progress on a seek and
call `showPlayerControls()` when forward progress resumes. That function
makes the controls visible and schedules a fresh three-second auto-hide
timer. This path can account for the reported visibility change and can
restart a pending timer. [Repeat path](../static/app.js#L7665)
[Media progress handler](../static/app.js#L9470)
[Seek handler](../static/app.js#L9540)
[Auto-hide timer](../static/app.js#L8346)

### Verification

- `not_run` — Browser reproduction and timing measurements remain pending.
