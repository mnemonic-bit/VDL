## 95. Library preview can open the player with a media error

**Severity:** Medium

**Status:** Fixed locally in VDL `1.0.1`. The controlled cases were reproduced
on VDL `0.72.1` (commit `d165712`) with headless Chromium `153.0.8010.12` and
Firefox `155.0` on Debian 12. The browser, file format, and cause of the
reporter's intermittent failures remain unconfirmed.

### Actual behavior

Clicking a Library preview can open the built-in player and show
“This video is missing or uses an unsupported format.” The MPEG-4 Part 2 MP4
fixture showed a decoded thumbnail and played its generated hover montage
in both browsers. The full video failed on three consecutive opens per browser.
The H.264 MP4 control played on all three opens per browser.

An H.264 MOV also failed on all three opens in Chromium and played on all
three opens in Firefox. Chromium rejected the player's `video/quicktime`
source hint before requesting the stored video. Playing a missing file
produced the same banner after an HTTP 404 in both browsers.

### Reproduction

1. Generate these test files with FFmpeg. The 18-second duration allows VDL
   to generate a hover montage.

   ```sh
   ffmpeg -v error -f lavfi -i 'testsrc2=size=160x90:rate=12:duration=18' \
       -an -c:v mpeg4 -threads 1 -movflags +faststart codec-failure.mp4
   ffmpeg -v error -f lavfi -i 'testsrc2=size=160x90:rate=12:duration=18' \
       -an -c:v libx264 -threads 1 -pix_fmt yuv420p -movflags +faststart type-hint.mov
   ffmpeg -v error -f lavfi -i 'testsrc2=size=160x90:rate=12:duration=18' \
       -an -c:v libx264 -threads 1 -pix_fmt yuv420p -movflags +faststart control.mp4
   ```

2. Import the files into a local VDL instance with the built-in overlay
   player selected. Wait for the Library thumbnails to appear.
3. Hover over `codec-failure.mp4` until its montage plays. Click the preview.
   Observe that the player opens and shows the banner even though the
   first native media request to `/api/file/<download_id>` succeeds with
   HTTP 206 and `Content-Type: video/mp4`.
4. In Chromium, clear the Network panel and click `type-hint.mov`. Observe
   the same banner and the absence of a request to `/api/file/<download_id>`.
   The player's `<source>` has `type="video/quicktime"`. Repeat in Firefox
   and observe that the file plays.
5. Click `control.mp4` in both browsers. Verify that playback time advances.

### Diagnosis

- **MPEG-4 Part 2 MP4.** The real upload path accepted the file after
  `ffprobe` found a video stream. FFmpeg decoded the original, and the
  download response matched the imported bytes. VDL generates the hover
  montage as a separate H.264 MP4. The click requests the original media.
  Both MP4 fixtures had the same extension, source hint, and HTTP content
  type. Firefox logged that the MPEG-4 Part 2 media resource could not be
  decoded. [Upload validation](../vdl.py#L7556)
  [Hover montage encoding](../vdl.py#L8237)
  [Preview click](../static/app.js#L4537)
- **H.264 MOV.** `loadPlaybackItem()` sets the source type from the filename
  extension. Chromium returned an empty string for
  `canPlayType('video/quicktime')`. In a controlled Chromium test, VDL
  imported the MOV through the drop handler. The first click showed the
  error and issued no media request. The second click used a browser-only
  override that omitted the source hint. Playback advanced past 0.1 seconds
  on the same URL and original bytes with HTTP 206 and
  `Content-Type: video/quicktime`. The HTML Standard permits browsers to
  skip a resource based on this hint.
  [Source setup](../static/app.js#L8815)
  [File response](../vdl.py#L11175)
  [HTML Standard](https://html.spec.whatwg.org/multipage/media.html#mime-types)
- **Missing-file control.** Moving an imported MP4 out of its stored path
  after its thumbnail appeared produced HTTP 404 and the same banner in
  three opens per browser. This control shows why the error text alone
  cannot identify the cause. [File response](../vdl.py#L11175)
  [Player error handler](../static/app.js#L8789)

The format-related failures followed the file and browser in the controlled
runs. Whether the reporter can reopen the *same* video successfully, and
whether its first media request returns HTTP 206, fails, or never starts,
remain open questions.

### Expected behavior and verification

- **AC-1** In Chromium, clicking the H.264 MOV preview should advance
  playback when the browser can decode the stored video. The baseline
  check `failed` on all three opens.
- **AC-2** When the browser cannot decode the original MPEG-4 Part 2 MP4,
  the player should explain the playback limitation and offer access to the
  original through the existing Download action. The baseline check
  `failed`. The banner conflates missing and unsupported media and offers
  only Close. [Single-video failure handling](../static/app.js#L8647)
- **AC-3** The H.264 MP4 should continue playing in both browsers, and a
  missing file should still return HTTP 404. Both baseline checks `passed`.
  The existing `python -m unittest tests.test_playback -q` suite also
  `passed` all 10 tests.

### Fix verification

- **AC-1** `passed`. The shared player MIME hint table omits MOV so the
  browser can fetch and inspect the stored file. The H.264 MOV played in
  Chromium and Firefox after clicking the Library preview.
- **AC-2** `passed`. The single-video error panel describes browser format
  limitations and file availability. Its Download action uses the same
  attachment route as the Library menu. Chromium and Firefox downloaded the
  unsupported MP4 with its original filename and bytes after playback failed.
- **AC-3** `passed`. The H.264 MP4 control played in both browsers after
  closing the error panel. The existing
  `test_non_finished_and_missing_files_are_not_playable` check returned
  HTTP 404 after removal of a stored file.

`python3 tests/browser/run.py playback-format.spec.cjs player-buffering-actions.spec.cjs`
passed all 26 checks with the default Chromium configuration and all 26
checks with `VDL_TEST_BROWSER=firefox`. The focused Python selection passed
199 tests, including the missing-file check.

The Python 3.12 unit gate (`./tests/run-all.sh --unit`) passed with 93.1%
`vdl.py` line coverage. The gate ran 1,013 tests and skipped nine media tests,
which passed in the separate media run.

[Browser regressions](../tests/browser/playback-format.spec.cjs)
[Playback route checks](../tests/test_playback.py)
