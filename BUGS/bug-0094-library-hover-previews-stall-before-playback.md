## 94. Library hover previews can stall before playback

**Severity:** Medium

**Status:** Fixed in version `1.0.6` for the reproduced Delete contention.
The original fixture reproduced the stall in Chromium and Firefox at commit
`d165712` (version `0.72.1`). The trigger in the reported deployment remains
unconfirmed.

### Actual behavior

The reporter keeps the pointer over a Library video's static thumbnail. On
slow attempts, the pointer shows a progress cursor and the thumbnail stays
visible for 10 seconds or longer before the montage starts. Some attempts
appear to start immediately. The reporter expects to see the sequence of
two-second excerpts within a few seconds.

### Controlled reproduction

1. Implement the steps in a temporary Playwright spec in `tests/browser/`.
   Run the spec with `python3 tests/browser/run.py <spec-file>`.
2. Use the browser fixture helpers to seed two finished videos. Give the first
   a decodable thumbnail and place a valid fast-start H.264 MP4 at its
   version-6 preview sidecar path. A four-second, 160 × 90 test video encoded
   at 12 fps is enough. [Browser fixture helpers](../tests/browser/support.cjs)
   [Preview sidecar path](../vdl.py#L8469)
3. Open the Library. Verify the first thumbnail has decoded and
   `montageDelivery(id).available` is true. Record the pointer entry,
   `preview-loading`, the native media request's response start,
   `loadeddata`, and `playing`. Use a fresh play attempt for each probe.
4. Measure one hover with both videos idle. For the encoder control, arm the
   fixture's `montage` hold for the second video's source and repeat while
   the hold is active. The fixture pauses the generation callback before
   publication.
5. Arm the fixture's `removal` hold for the second video and choose **Delete**
   on that card. Wait for the fixture to report the hold active at
   `anchor_created`. Hover over the first video's thumbnail. Leave the hold
   in place for 10 seconds after `preview-loading` appears, then release it.
   Repeat with a fresh fixture. The existing thumbnail test illustrates how
   to arm, check, and release the same hold.
   [Fixture checkpoints](../tests/browser/fixture_app.py#L53)
   [Cached-thumbnail reproduction](../tests/browser/library-thumbnails.spec.cjs#L30)

| Scenario | Result against a 3 s local budget | Hover to `playing` | Request to response start |
| --- | --- | --- | --- |
| Idle, Chromium and Firefox | `passed` | 309–348 ms | 45–63 ms |
| Another video's encoding paused, Chromium and Firefox | `passed` | 302–344 ms | 36–67 ms |
| Another video's Delete paused, Chromium, two runs | `failed` | 10.61–10.72 s | 10.32–10.44 s |
| Another video's Delete paused, Firefox, one run | `failed` | 10.70 s | 10.40 s |

The progress cursor appeared about 250 ms after pointer entry and stayed
visible through the removal hold. Every preview response was HTTP 206.
`loadeddata` and `playing` occurred within the same millisecond at the
measurement resolution. The fixture deliberately imposed the 10-second hold
to test whether a lock held by an unrelated operation can stall delivery.
That duration does not establish how long Delete normally holds the lock.

### Confirmed cause before the fix

After the 250 ms hover delay, `startHoverPreview()` reads the montage's
delivery metadata, sets `preview-loading`, assigns the identity-pinned MP4
URL, and requests native playback. CSS maps `preview-loading` to the progress
cursor. The thumbnail remains visible until the video's `playing` handler
adds `preview-playing`. The hover code has no deadline for a request that
stays pending before playback starts. Pointer exit and media failure can
clear the loading state. [Hover lifecycle](../static/app.js#L4477)
[Cursor and thumbnail styles](../static/styles.css#L757)

`GET /api/preview/<download_id>` takes the process-wide
`AssetQueue.publication_lock` before serving any montage bytes. The request
registers the asset and validates and leases the selected delivery before
constructing the range response. The paused Delete holds the same lock at
`anchor_created`, after creating a recovery hard link and synchronizing the
source directory. The first video's cached MP4 therefore waits for a
filesystem operation on the second video. The cached-thumbnail path has
a contention fallback covered by Bug 0090. Montage reads always acquire
the lock. [Cached delivery](../vdl.py#L11875)
[Lease acquisition](../preview_maintenance.py#L168)
[Removal checkpoint](../vdl.py#L2928)
[Bug 0090](bug-0090-library-thumbnails-lag-after-pagination-and-delete.md)

The MP4 response uses `Cache-Control: private, no-cache`. A browser can store
the bytes but has to revalidate before reusing a stored response. A repeat
hover can therefore reach the same locked path, including for a byte-range
request. [Montage response headers](../vdl.py#L11942)

Other holders of the same lock can delay a cached request. Montage
publication holds the lock across file synchronization, replacement, database
updates, and cleanup. Asset registration also uses the lock and can inspect
legacy sidecars. The paused-encoder control leaves generation outside the
lock. That control isolates the encoding callback from those publication and
registration steps. [Asset registration](../asset_generation.py#L248)
[Montage publication](../asset_generation.py#L560)
[Generation before publication](../asset_generation.py#L764)

### Fix

Bug 0100's fix in `a7d742d` checks the artifact inventory and commits the
removal journal and target invalidation under the publication lock. Delete
creates recovery hard links, retires files, and cleans them up outside the
publication lock. Cached montages for other videos can acquire reader
leases and serve byte ranges during those operations. The removal target's
invalidation blocks new reads and lease renewals, and cached delivery checks
current authorization again before opening the file.
[Bug 0100](bug-0100-new-download-thumbnails-and-hover-replay-stall.md#fix)
[Entry removal ownership and recovery](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#entry-removal-ownership-and-recovery)

### How to identify the trigger in the reported deployment

Capture a fast hover and a slow hover, preferably on the same card. Record
whether an MP4 URL was assigned, when the request started and first received
a response, and when `playing` fired. Correlate slow requests with server-side
lock acquisition time and the operation holding the lock. Use download IDs
and timestamps in the trace and redact authentication headers and cookies.

| Timing in the slow hover | What to measure next |
| --- | --- |
| The MP4 request starts after roughly 250 ms and waits for response headers | Time spent acquiring `publication_lock`, followed by registration and lease acquisition. Compare timings at the application server and browser to detect proxy or network delay. |
| The thumbnail stays visible and the browser assigns no MP4 URL | Check the montage's delivery metadata, queue claim and publication times, and when the client receives readiness via asset demand or server-sent events. `startHoverPreview()` returns before setting the progress cursor when no delivery is available. A hovered montage can move up the queue for the next dispatch, where it still waits for current generation. The browser allows one asset-demand request in flight per tab. |
| The MP4 response starts promptly but `playing` arrives late | Compare byte-range completion, `loadeddata`, and `playing` for transfer, buffering, or decoding delays. |
| The pointer-entry-to-loading interval substantially exceeds 250 ms on a ready card | Compare the hover timer with browser main-thread long tasks and card reconciliation. |

For an uncached video, the recipe keeps one additional two-second excerpt
for each 30 seconds of source duration, plus one base excerpt when the source
is long enough. The generator opens a separate input for each excerpt and
publishes after writing and validating the complete MP4. Source duration,
codec, and storage can affect that stage. Ready delivery metadata is the
browser signal that separates this stage from the observed progress cursor.

[Demand and readiness](../static/app.js#L282)
[Asset events](../static/app.js#L11625)
[Queue dispatch](../asset_generation.py#L726)
[Montage generation](../vdl.py#L8589)
[Bug 0093](bug-0093-library-refresh-delays-clicks-and-search-typing.md)

### Expected behavior and acceptance criteria

- **AC-1** With a verified cached montage, keep its thumbnail hovered while
  the fixture holds another video's Delete for 10 seconds. The montage should
  start within 3 seconds while the hold is still active. Use the 3-second
  budget as a proposed fixture threshold for the reporter's expectation.
- **AC-2** Hold generation of an uncached montage, then publish it while the
  pointer remains over its thumbnail. The thumbnail should remain visible
  while the montage is unavailable, and the montage should start within
  3 seconds of publication in the local fixture. Leave before publication in
  a second run and verify no playback starts after the pointer leaves.
- **AC-3** Exercise authenticated byte-range requests, a replacement during
  playback, and access after removal or authorization loss. Verify the
  selected montage stays pinned for an authorized hover, that range
  responses remain valid, and that removed or unauthorized media cannot
  be opened.

### Verification status

- `passed` — On `8cbf269` (`1.0.9`), the first hover played the cached MP4
  through HTTP 206 in 681 ms in Chromium and 516 ms in Firefox. The unrelated
  Delete stayed paused for the full ten-second observation window. The same
  probe timed out waiting for the range response at three seconds on `d165712`.
  The permanent replay test exercises the same range endpoint during Delete.
  [Replay regression](../tests/browser/preview-handoff-media.spec.cjs#L90)
- `passed` — A native playback probe on `8cbf269` kept the thumbnail visible
  while generation was held. After release, playback advanced within 1.6
  seconds in both Chromium and Firefox. Leaving before release produced no
  MP4 request after the montage became available.
- `passed` — `python3 tests/run-area.py hover-previews entry-removal --layer python`
  passed 109 tests on Python 3.12. The suite covered range responses, identity
  pinning across replacement, and access checks after removal or visibility
  loss.
- `passed` — The `hover-previews` and `entry-removal` browser areas passed
  76 tests in Chromium. `asset-demand.spec.cjs` and
  `preview-handoff-media.spec.cjs` passed seven tests in Firefox on rerun.
- `passed` — `./tests/run-all.sh --unit` exited with code 0 on Python 3.12.
  The run reported 1,033 tests, ten skips, and 92.6% `vdl.py` line coverage.
- `failed` on the original baseline — The local Playwright probe exceeded the
  proposed 3-second budget with an unrelated removal held open in Chromium
  and Firefox.
- `passed` — The idle and paused-encoder controls met the same budget.
- `passed` — `python3 tests/run-area.py hover-previews --layer python`
  passed 41 tests. Two existing Chromium cases also passed, covering
  readiness during hover and native MP4 delivery across cache replacement.
  [Readiness case](../tests/browser/asset-demand.spec.cjs#L139)
  [Native MP4 case](../tests/browser/preview-handoff-media.spec.cjs#L15)
- `inconclusive` — Production request timing and the operation responsible
  for the reported intermittent delay were unavailable.
