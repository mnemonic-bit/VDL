## 100. New download thumbnails and hover preview replay can stall

**Severity:** Medium

**Status:** Fixed in version `1.0.6` for the removal contention reproduced in
Chromium. The trigger in the reported deployment remains unconfirmed.

### Reported behavior

After a new video finishes downloading, its Library card shows the title and
the working **More actions** menu, but the static thumbnail remains a
placeholder. Reloading the Library leaves the placeholder visible. The
reporter also hovered over the card for about 20 seconds without seeing the
thumbnail or a preview sequence.

A preview sequence can take 10–20 seconds to start on a later hover even
after the same sequence has played, the pointer has left, and the pointer has
returned. Other cards start within about a second. The repeat hover makes a
first-time encode an unlikely explanation if both hovers selected the same
published asset. The report includes no request or server timings that
identify where the wait occurred.

### Controlled reproduction

1. Use the [Playwright Flask fixture](../tests/browser/fixture_app.py#L34)
   with two finished videos. Give video A a decodable thumbnail and a current,
   registered fast-start H.264 MP4 preview sequence. The probe used a
   four-second, 160 × 90 MP4 and updated the fixture's delivery record with
   that file's identity. Arm the fixture's `montage` hold for an unused
   filename to start both workers with the deterministic JPEG callback.
2. Disable Chromium's cache for the replay tab so each hover exercises the
   server media endpoint. Hover over video A until the sequence plays. Move
   away and hover again as an idle control. Record the server-issued asset URL
   and wait for playback. Move the pointer away again.
3. Open a second Library tab. Arm the fixture's removal hold for video B and
   choose **Delete** on B in the replay tab. Wait for the fixture to pause at
   `anchor_created`. The
   [thumbnail contention test](../tests/browser/library-thumbnails.spec.cjs#L27)
   uses the same checkpoint.
4. While removal is paused, mark a new video C as finished through
   `POST /__test__/row`. This uses the production finished-status update
   and invokes thumbnail registration. The fixture's JPEG callback isolates
   queue and publication behavior from extraction time. Verify
   that C's card and menu appear in the second tab with **Preparing preview**.
   Reload that tab and verify the image still has no `src` and no JPEG
   sidecar exists.
5. Return to the replay tab and hover over A again. Verify that the browser
   requests the same asset URL and leaves the static thumbnail visible.
   Hold removal for another 10 seconds while the media request is pending.
   Release the hold and check for HTTP 206, playback on A, and a decoded
   thumbnail on C.

With the fixture idle, the first hover and the repeat hover started playback
in about 0.9 seconds each. During the hold, Chromium issued the same media
request in the same tab and received no response for the 10-second
observation window. Playback started about 11.8 seconds after pointer entry
and the server returned HTTP 206 after release. C had no JPEG before release
and displayed a decoded thumbnail afterward.
The hold deliberately isolates one server-side cause. Its duration describes
the test input.

### Cause confirmed in the fixture

- **Thumbnail registration can wait after the card is visible.**
  `db_update_download` commits the finished record and emits a change event
  before `_register_media_assets` runs. The Library can read the finished
  row while `_register_thumbnail` waits for `AssetQueue.publication_lock`.
  Thumbnail claim and publication also take that lock. The paused removal
  holds it for an unrelated video.
  [Finish update](../vdl.py#L1447)
  [Thumbnail registration](../asset_generation.py#L197)
  [Claim and publication](../asset_generation.py#L447)
  [Removal](../vdl.py#L2885)
- **Reload requests readiness and visible-card priority.** The Library returns
  thumbnail readiness and the browser gives its image a `src` once readiness
  is `ready`. A reload also sends bounded viewport demand through
  `POST /api/assets/demand`, which reconciles registration through the same
  queue. Hover submits a separate, higher-priority preview sequence request.
  Visible thumbnail jobs still use the visible-card ordering and any
  applicable retry deadline. These requests cannot bypass the held
  publication lock.
  [Image and viewport demand](../static/app.js#L236)
  [Demand endpoint](../vdl.py#L11320)
  [Thumbnail ordering](../asset_generation.py#L369)
  [Preview sequence admission](../preview_jobs.py#L87)
- **A cached preview sequence can wait before sending bytes.**
  When the pointer leaves, the browser clears the media source. On re-entry,
  it assigns the ready, identity-pinned URL after the 250 ms hover delay.
  If replay reaches Flask, the preview endpoint takes the publication lock
  before registering the asset, validating the delivery, and acquiring the
  reader lease. The response permits private caching with revalidation.
  The probe reproduced the wait with an already published MP4 using the
  same asset identity on each hover.
  [Hover lifecycle](../static/app.js#L4372)
  [Cached delivery](../vdl.py#L11454)
  [Reader lease](../preview_maintenance.py#L168)
  [Bug 0094](bug-0094-library-hover-previews-stall-before-playback.md)

### Evidence needed from the reported deployment

| Observation | Evidence to collect |
| --- | --- |
| Card stays at **Preparing preview** with no image request | Record the final file type, thumbnail state, attempt count, retry deadline, and JPEG sidecar presence. Trace time from finished commit to thumbnail registration, claim, and publication. Compare the asset demand response and the asset readiness event with the displayed state. |
| Card shows **Preview unavailable** or has an image request | Check thumbnail eligibility, the generator outcome, and the image response status. If the response succeeded, check whether the browser decoded the JPEG. Extraction failures can leave retries scheduled 30 seconds and then 300 seconds later. [Eligibility](../vdl.py#L11223) [Retry schedule](../asset_generation.py#L24) |
| Repeat hover issues an MP4 request with a long wait for response headers | Compare the selected asset identity, Flask request arrival, lock acquisition, lease completion, and response start. Identify the lock holder and compare server timing with browser timing. |
| Repeat hover assigns no MP4 URL or receives bytes promptly | Check preview sequence readiness and hover timing if no URL is assigned. If bytes arrive promptly, compare byte-range completion, `loadeddata`, and `playing`. |

### Expected behavior and acceptance criteria

- **AC-1** Finish a download with a supported video in a local fixture. Verify
  that its visible Library card displays a decoded thumbnail within 3 seconds
  of the card appearing, without hover or reload. Repeat with an unrelated
  removal held for 10 seconds and verify the thumbnail appears before the hold
  is released. Verify that reloading during the hold also displays the
  thumbnail once it is ready.
- **AC-2** Play a published preview sequence, leave the card, and hover again
  in the same tab. With the browser cache disabled and unrelated removal held
  for 10 seconds, verify that the same asset starts within 3 seconds of
  pointer entry while the hold is still active. Verify HTTP range delivery and
  that replay did not enqueue another encode.
- **AC-3** Exercise removal and access revocation for the requested video
  itself. Verify that removed or unauthorized bytes cannot be newly opened
  and that an in-flight generation task cannot republish a removed asset.
  Verify that an authorized active hover retains its selected identity when
  a replacement is published.

The 3-second limits are proposed local fixture budgets.

### Fix

Removal captures file identities before taking the asset publication lock.
Under the lock, the server checks the inventory again and commits the removal
journal and asset invalidation together. Unrelated thumbnails and preview
sequences can publish and serve while removal anchors, retires, and cleans up
files. The invalidation revokes the removal target's generation ownership and
blocks new asset delivery. If removal loses authorization before retirement,
recovery releases the provisional fence and preserves cached identities for
authorized readers. Cached delivery rechecks authorization before opening the
file.

### Verification status

- `passed` — `python3 tests/browser/run.py library-thumbnails.spec.cjs preview-handoff-media.spec.cjs`
  ran five Chromium tests. The new thumbnail decoded before and after reload
  during the 10-second hold. The same preview identity replayed through an
  HTTP 206 response within 3 seconds during the hold, with no additional
  encode queued. The native hover also retained its selected identity through
  a replacement publication.
- `passed` — The removal and asset API regressions denied new range requests
  and lease renewals for the removal target, rejected revoked access before
  opening a preview, and prevented in-flight generation from republishing.
- `passed` — `./tests/run-all.sh --unit` exited with code 0 on Python 3.12
  with 92.8% line coverage for `vdl.py`. The run reported 1,017 tests and
  nine skips.
- `failed` on the baseline — The temporary Chromium probe run through
  `python3 tests/browser/run.py bug-0100-probe.spec.cjs` exceeded the proposed
  budgets during the controlled hold. The probe used a fixture JPEG callback
  and native playback of a real cached H.264 MP4 on loopback.
- `passed` — Idle repeat hover met the local playback budget.
- `passed` — `python3 tests/run-area.py thumbnails hover-previews --layer python`
  ran 61 tests and exited with code 0.
- `inconclusive` — The original source video, asset state, request timings,
  and server lock activity were unavailable. The cause of the reported
  deployment's missing thumbnail and slow replay remains open.

[Bug 0090](bug-0090-library-thumbnails-lag-after-pagination-and-delete.md)
covers earlier pagination and cached-thumbnail delivery delays.
