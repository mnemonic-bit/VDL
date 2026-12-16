# Show buffered ranges in the player timeline

**Source:** User request to show how much video has buffered in the bottom timeline  
**Status:** Implemented in VDL `1.4.0`\
**Extends:** [Feature 0047, Custom player controls](feature-0047-add-custom-player-controls.md)

## Goal

Show which parts of the current video the browser has buffered so users can
see how far the buffer extends and where gaps remain after seeking.

## Timeline behavior

- Shade each buffered range on the existing bottom seek track. Position each
  range using its start and end times on the full video timeline. Leave gaps
  visible between ranges. Use theme colors that distinguish the buffered track
  from the unbuffered track in light and dark themes. Keep the focus indicator
  and the revealed seek thumb legible over both states. With a hover-capable
  primary pointer, show the thumb while the pointer is over the Seek control.
  [Bug 0110](../BUGS/bug-0110-seek-thumb-stays-visible-outside-hover.md)
- Read the active video element's `buffered` ranges and `duration`. Refresh the
  shading as media data arrives, including while playback is paused. Reflect
  ranges that grow, shrink, or disappear. An empty buffer or an unavailable,
  zero, or infinite duration shows an unshaded track.
- Follow the same video as the seek thumb and time label. When the source
  changes, clear the previous ranges and show the new video's ranges as soon
  as they are available. During a crossfade, keep the outgoing video's ranges
  until the active video switches. At the switch, show the incoming video's
  ranges, including any data already buffered during preloading. Events from
  standby or retired media must leave the visible track alone.
- Keep `playerSeek` as the interactive control. The shading has no tab stop or
  live announcements and accepts no pointer input. Pointer, touch, and keyboard
  seeking retain their current behavior. A seekable position remains reachable
  even when its part of the track is unshaded.

## Scope and implementation boundaries

Apply the feature wherever VDL shows its custom player controls, including
direct playback, session modes, and fullscreen with the custom controls.
Shuffle Clips and intro/outro skipping continue to use the full video timeline.
The browser owns the timeline in a separate video tab and in native fullscreen
fallback.

Use the existing media events and active-video lifecycle to keep the shading
current. The shading reflects the browser's playback buffer. The feature adds
no media requests, server polling, or playback settings. The existing
**Buffering** spinner continues to indicate when playback is waiting for data.
[Seek control markup](../templates/index.html) · [Player control synchronization](../static/app.js)
· [Buffering feedback](../BUGS/bug-0071-player-buffering-feedback-volume-and-seek-controls.md)

## Acceptance criteria

| ID | Required result | Verification |
| --- | --- | --- |
| AC-01 | The track shows each buffered range at its position on the full timeline, with unshaded gaps. | Use a 100-second video with reported ranges of 0–20 and 60–80 seconds. Verify shading over 0–20% and 60–80% of the seek track, including in Shuffle Clips. |
| AC-02 | The shading reflects the latest ranges during playback and while paused. An empty buffer or unavailable duration leaves the track unshaded. | Deliver additional media data while paused. Then use controlled media state to shrink or clear a range and check zero and non-finite durations. |
| AC-03 | The track follows the active video through source changes and crossfades. The previous video's shading never appears on a new video's timeline. | Give the outgoing and incoming videos different ranges. Verify that preloading leaves the outgoing shading alone and that the handoff updates the shading with the title and time. Dispatch a late event from the retired video, then close and reopen with a source that has no buffered data. |
| AC-04 | The shading is legible in both themes and follows the existing control visibility in the overlay and custom-control fullscreen. | Inspect both themes in the overlay and fullscreen at a narrow viewport. Check the keyboard focus indicator and hover over the Seek control to check thumb contrast. Verify that the shading hides and reappears with the control bar. |
| AC-05 | The timeline retains its existing seek behavior and accessibility. | Seek by mouse, touch, and keyboard. Include a target outside the buffered ranges but inside a seekable range. Verify the existing seek value announcement and tab order. |

Use the [focused test selection guide](../tests/README.md#focused-test-selection)
and the playback and crossfade areas in [tests/areas.json](../tests/areas.json)
when implementing the feature. Use controlled ranges for gap and lifecycle checks
and delayed real media for the paused buffer growth check.
