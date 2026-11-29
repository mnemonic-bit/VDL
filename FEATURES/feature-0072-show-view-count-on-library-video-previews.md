# Show view counts on Library video previews

**Source:** User request to show view counts on video preview images\
**Status:** Implemented\
**Baseline:** Commit `9836f0a`, application version `0.70.1`\
**Extends:** [Feature 0025, Track video views and show preview quality](feature-0025-track-video-views-and-preview-quality.md)

## Goal

Show how many views a video has in its Library preview so users can see the
count without opening Info. Use the existing persisted `view_count` for each
video. A view is an increment recorded under the current playback rules.

## Preview states

| Persisted `view_count` | Upper-left corner | Lower-left corner |
| --- | --- | --- |
| `0` | Existing `new` label | Empty |
| `1` or more | Empty | Eye icon followed by the full numeric view count |

- Use the ordinary Quality tag's translucent background, padding, corner
  radius, and foreground color for the view count badge. Align its bottom
  edge with the Quality tag and mirror the tag's horizontal inset. Apply the
  same badge style when the video has `4k` quality or no Quality tag.
- Use a stylized eye from the shared SVG icon library. Keep the icon and count
  on one line. Make the count available to assistive technology as `1 view`
  or `<count> views`. Treat the icon as decorative and the badge as part of the
  existing preview control, with no separate tab stop.
- Show the badge above the static thumbnail, hover preview, or preview
  placeholder for a playable video. Keep the Star button and the lower-right
  Quality tag or hover duration available in their existing positions. Keep
  the overlays legible and separate at the narrowest supported card width.

## View updates

Use the confirmed Library data that drives the existing `new` label and Info
count. When the first view is recorded, the existing SSE reconciliation must
replace `new` with the eye and `1` in the open Library, with no page reload.
Later confirmed views must update the number in place. Loading the Library
again must show the persisted count. [Library card rendering](../static/app.js#L5430) · [View persistence and SSE notification](../vdl.py#L1569)

Keep the existing playback triggers and view recording rules. Hover preview
playback leaves the count and `new` label as they were. If a recording attempt
leaves the persisted count at zero, the `new` label remains visible.

## Acceptance criteria

| ID | Required result | Verification |
| --- | --- | --- |
| AC-01 | A Library video with zero views shows `new` in the upper-left corner. The lower-left corner has no view count badge. | Open the Library with a zero-view video. Inspect the card before and during hover playback and verify that its persisted count is still zero. |
| AC-02 | The first confirmed view removes `new` and shows an eye followed by `1` in the lower-left corner. | Activate the preview of a zero-view video, close the player, and verify both overlay states after the Library receives the view update. Observe the change without reloading. |
| AC-03 | Later recorded views update the number, and the preview and Info show the same persisted count after reload. | Open a video with an existing count, record another view, then check the badge and Info before and after reloading the page. |
| AC-04 | The count badge matches the ordinary Quality tag's background and shape. The Star button, Quality tag, and hover duration retain their positions and behavior. | Inspect standard-quality, `4k`, and missing-quality cards in both themes. Check a multi-digit count at the narrowest supported card width, including during hover playback. |
| AC-05 | The badge has no separate tab stop, exposes the count as views to assistive technology, and keeps the existing preview activation behavior. | Inspect the accessibility tree for singular and plural counts. Tab to the preview and activate it with the keyboard. Click the badge area and verify that the existing preview action opens playback. |
| AC-06 | A view recording attempt that leaves the persisted count at zero keeps `new` visible. | Reject the recording request for a zero-view video before persistence, close the player, and verify the `new` label and absence of a count badge. |
