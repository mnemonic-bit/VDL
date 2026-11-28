## 86. Fullscreen controls time out during hover and stay visible when paused

**Severity:** Medium

**Status:** Fixed locally in version `0.69.4`. The original report reviewed
the user-reported symptoms against commit `67f3c77` (version `0.69.0`).

### Actual behavior

During fullscreen playback, the controls can disappear while the mouse is
stationary over a playback button or the timeline slider. The user can lose
the target before clicking or seeking. When playback is paused, the controls
stay visible after the mouse moves away and becomes idle.

The **Repeat current video** button uses two bent arrows. The requested icon
is a horizontal figure eight (`∞`) to represent indefinite repeat.

### Reproduction

1. Open a video with at least ten seconds remaining and enter fullscreen.
2. Move the mouse onto **Pause** without clicking. Hold it there for four
   seconds and observe whether the controls disappear.
3. Reveal the controls. Repeat the stationary hover over the timeline slider.
4. Reveal the controls and click **Pause**. Move the mouse to the middle of
   the video and leave it stationary for four seconds. Observe that the
   controls stay visible.
5. Inspect the **Repeat current video** button while the controls are visible.

### Baseline source findings

`showPlayerControls` starts a three-second timer. `hidePlayerControls`
checks for active slider interaction and keyboard focus, and returns early
for paused or ended media. Its idle check has no condition for a stationary
mouse over a button or the timeline slider. [Timer and hide conditions](../static/app.js#L8221)

`#playerRepeat` references `#i-repeat`, which draws the two arrows. The button
already exposes the name **Repeat current video** and an `aria-pressed` state.
[Icon definition](../templates/index.html#L113) · [Repeat button](../templates/index.html#L1014)

### Acceptance criteria

- **AC-1** In fullscreen, park the mouse over a visible player button for
  longer than three seconds. Verify that the controls remain visible and
  the button responds on the first click. Repeat over the timeline slider
  and verify that the first seek succeeds. Exercise both playing and paused
  video.
- **AC-2** Move the mouse from a button or the timeline slider to the center
  of the video. Verify that the controls start hiding after about three
  seconds of inactivity while the video is playing or paused. Apply the
  same rule when playback reaches the end and the fullscreen player stays
  open. Move the mouse again and verify that the controls reappear and can
  be used.
- **AC-3** Verify that the controls remain visible during a timeline drag
  and while a player control has keyboard focus. During ordinary playback,
  verify that moving to the fullscreen bottom edge outside a control's hit
  area still starts hiding immediately. [Bug 0076](bug-0076-fullscreen-controls-bottom-edge-hide-size-and-volume-layout.md)
- **AC-4** Verify that **Repeat current video** displays a recognizable
  horizontal figure eight at toolbar size and has distinguishable on and
  off states. Toggle it in both directions and verify that its accessible
  name, pressed state, and current-video repeat behavior are preserved.
  [Bug 0070](bug-0070-player-controls-stay-visible-and-lack-direct-playback-actions.md)

### Implementation

Fullscreen idle hiding checks whether the mouse is over an interactive
control. Moving from a control back onto the video starts a fresh three-second
idle interval, including when the video is paused or ended. The fullscreen
bottom edge still hides the controls immediately during ordinary playback.
Dragging a slider, focusing a control with the keyboard, or opening the speed
picker keeps the controls visible. Buffering and recovery retain their existing
visibility guards.

The Repeat current video button uses a horizontal figure eight. Its accessible
name, pressed state, and current-video repeat behavior are preserved.

### Verification

- `failed` on the baseline — Chromium hid the controls during stationary
  mouse hover and kept them visible after the idle deadline when paused or
  ended. The repeat button referenced the old icon.
- `passed` — Five targeted Chromium regressions covered hover and first-click
  use while playing and paused, idle hiding after playback ends, fullscreen
  drag and keyboard focus, and the repeat button's icon and behavior.
  [Player interaction regressions](../tests/browser/player-interactions.spec.cjs)
- `passed` — The focused Chromium selection for `playback`, `shuffle-clips`,
  and `crossfade` ran 208 browser cases.
- `passed` — Firefox ran the player interaction spec in groups with 24 cases
  passed and one Chromium-only case skipped.
- `passed` — The repeat icon was visually reviewed at toolbar size in
  Chromium in both themes. The off and on states use distinct colors.
- `passed` — `python3 tests/run-area.py --check` validated the area map.
- `passed` — `./tests/run-all.sh --unit` ran 991 cases with nine skips and
  93.2% `vdl.py` line coverage on Python 3.12.
