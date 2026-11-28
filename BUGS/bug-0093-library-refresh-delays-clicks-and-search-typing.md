## 93. Library refresh delays clicks and Search typing

**Severity:** High

**Status:** Fixed locally in version `0.70.3`. Reproduced in Chromium
against commit `9836f0a` (version `0.70.1`).

### Actual behavior

The user reports intermittent 5–10 second freezes during which clicks and
keystrokes appear to queue. The **Close current downloads** button can leave
the drawer open for several seconds after a click. Characters typed into
Library Search can appear several seconds after entry. The controls process
the queued input when the UI becomes responsive again.

Library Search also performs a synchronous collection render on every
`input` event and starts unfiltered Library and Current Downloads reads.
The separate History filter sends its current text to `/api/history` on
input. Both key handlers currently handle Escape. Enter does not submit
either search. [Library input handler](../static/app.js#L2395)
[Library key handler](../static/app.js#L2580)
[History request](../static/app.js#L5910)
[History input and key handlers](../static/app.js#L5994)

### Controlled browser reproduction

1. Open the authenticated Flask browser fixture in Chromium. Seed one
   downloading item. Intercept `GET /api/library?include_order=true` and
   initially return 20 valid finished-video summaries with rotation disabled.
2. For the measured Library refresh, return 2,000 distinct finished-video
   summaries. Include a string of 45 format descriptors per row using the
   stored `formats` representation. The measured response was about 27.5 MB.
3. Open Current Downloads before releasing the large response. Dispatch a
   native pointer click at **Close current downloads** when the browser starts
   merging the snapshot. Record when the drawer closes and the duration of
   the browser's long task.
4. Repeat the large refresh with the drawer closed and Library Search focused.
   Dispatch one native text input as the merge starts. Measure from input
   dispatch through the next paint opportunity and verify the field value.
5. For comparison, hold the Library response pending while trying both
   interactions. After the large snapshot is loaded, deliver a change event
   for the known downloading item and repeat the close click while the
   Current Downloads response is applied.

| Probe | Result | Observation |
| --- | --- | --- |
| Close Current Downloads during the Library merge | `failed` | The click took effect after 9.7–10.1 seconds across three baseline runs. |
| Type during the Library merge | `failed` | The character appeared after about 10.2 seconds. |
| Use the controls while the Library HTTP response is held | `passed` | The drawer closed in 93 ms and the character appeared in 41 ms while the response remained pending. |
| Close Current Downloads during a Current-only progress refresh | `failed` | One progress update delayed closure by 229 ms. A diagnostic render scoped to Current Downloads reduced the delay to 19 ms. |

These timings came from local synthetic responses. The production Library
size, refresh trigger, and server request timings during the reported freeze
remain inconclusive.

### Architectural cause

Refresh coordination bounds outstanding requests. Applying a response still
does synchronous work in the same browser thread that dispatches input and
paints the page. With rotation disabled, `fetchDownloadCollection()` merges
each Library row twice because `allLibraryEntries` and `data` reference the
same collection. Each merge synchronously notifies the store subscriber.
The subscriber refreshes page-wide command and visibility controls for each
notification. Those refreshes select and copy full records, including format
metadata. The 2,000-row probe recorded about 4,000 visibility refreshes.
They accounted for about 8.5 seconds of the roughly 10-second stall. Batching
notifications in the diagnostic probe reduced the close delay to 0.59 seconds.
Omitting format metadata in a separate probe reduced it to 2.35 seconds.
[Collection merge](../static/app.js#L6585)
[Store notifications](../static/client-state.js#L68)
[Presentation subscriber](../static/app.js#L2150)
[Visibility refresh](../static/app.js#L3694)
[Full-record projection](../static/client-state.js#L257)

The server-sent event (SSE) handler can fetch only Current Downloads for
known progress updates. Applying that response still calls
`renderDownloadCollections()`, which projects the Library and reconciles
Current Downloads, Library cards, and Playlists. Opening or closing the
drawer is a local dialog operation, so the main-thread stall can delay the
close even when the server responds normally. Bug 0054 covers the earlier
overlapping-request problem. Bug 0091 documents a pointer race and separate
server-side Library costs. [SSE routing](../static/app.js#L11315)
[Shared renderer](../static/app.js#L6641)
[Drawer close](../static/app.js#L9767)
[Bug 0054](bug-0054-live-refresh-overload-stalls-download-ui.md)
[Bug 0091](bug-0091-library-rotation-info-click-and-storage-latency.md)

### Expected behavior and acceptance criteria

- **AC-1** During a large Library refresh and a burst of Current Downloads
  progress events, dispatch a native click on **Close current downloads**
  and, in a separate run, type into the focused Search field. Verify the
  drawer closes and the field displays each character while refresh work
  continues. Measure input-to-close and input-to-paint latency against the
  pending-response control. Use 100 ms as the proposed local fixture
  regression budget for each interaction.
- **AC-2** Type into Library Search and the History filter while recording
  input handler work and requests. Verify that each keystroke leaves text
  entry to the native input and only updates the draft and idle timer. The
  keystroke handler must not filter, render, refresh a collection, submit a
  request, or process results.
- **AC-3** Type several characters less than two seconds apart in each
  Search field. Verify that the server receives exactly one query with the
  final text after 2–3 seconds of inactivity. Repeat and press Enter before
  the timer expires. Verify that Enter schedules one asynchronous submission
  without waiting for the timer, and that the canceled timer sends no
  duplicate request.
- **AC-4** Hold a search response, enter a newer draft, and deliver an SSE
  refresh. Verify that the draft and caret are preserved and that the SSE
  refresh uses the submitted query. Submit the newer draft, then deliver
  the older response. Verify that only the latest submitted query can
  update results.
- **AC-5** Apply a large Library snapshot and instrument presentation
  notifications. Verify that the merge batches presentation work instead
  of scanning page controls for each row. Apply a progress update that keeps
  a download in Current Downloads. Verify that the progress row updates
  without projecting or rendering Library and Playlists. Verify that a
  download completing still updates the affected collections.

### Implementation

Library and History Search submit after 2.5 seconds of inactivity or
asynchronously on Enter. An SSE refresh uses the submitted query. The input
retains its draft and caret while results arrive, and a newer submission
supersedes an older response.

Library refresh applies large snapshots in batches and yields to browser
input between batches. The client state store reuses immutable format
strings and confirmed records across projections. Progress refreshes for
existing Current Downloads update the drawer, header, and favicon.
Completion still refreshes Library and Playlists.

### Verification status

- `failed` — The baseline browser probes reproduced delayed input during
  snapshot processing. Request tracing also confirmed that typing and Enter
  do not follow the required submission behavior.
- `passed` — Six permanent regression cases in Chromium and Firefox cover
  idle and Enter submission, stale-response ordering, responsive input,
  batched presentation, and completion. With 2,000 Library rows, drawer
  closure took 24 ms in Chromium and 63 ms in Firefox. Search typing reached
  the next paint in 55 ms and 40 ms, respectively.
  [Browser regression cases](../tests/browser/library-refresh-input.spec.cjs)
- `passed` — The focused Python and Node test-area union passed 745 and 353
  tests, respectively. The test-area map check passed.
- `passed` — The Chromium test-area union exercised 756 cases across four
  shards. Cases affected by missing media fixtures or timing limits passed
  after their fixtures were restored and they were rerun in isolation.
- `passed` — `./tests/run-all.sh --unit` ran 1,006 cases with nine skips and
  93.1% `vdl.py` line coverage on Python 3.12 in the isolated run.
