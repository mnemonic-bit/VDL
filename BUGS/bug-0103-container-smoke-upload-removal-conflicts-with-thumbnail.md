## 103. Container smoke upload removal can conflict with thumbnail publication

**Severity:** Medium — the conflict can stop image validation before the
restart and persistence checks and prevent the workflow from publishing the images.

**Status:** Fixed locally in version `1.0.9`. Hosted verification is pending.
The removal conflict reproduced locally on commit
`9d2f265` (VDL `1.0.7`) on 2026-11-29. The reporter identified the
hosted failure as arm64 under QEMU. The run URL, commit, and HTTP response
body are unavailable.

### Reported behavior

The **Validate linux/arm64 image under QEMU** step in the **Publish tested
image** job ran `./tests/container/smoke.sh`. The step printed
`recommended Python extras: ok`, then exited with code 1 after
`urllib.error.HTTPError: HTTP Error 409: CONFLICT`.

Line 135 of the second embedded Python program maps to
[`opener.open(remove, timeout=3).close()`](../tests/container/smoke.sh#L297).
The program sends an empty `POST /api/remove/<upload_id>` after verifying
that the generated MP4 appears as `finished` in the Library and that the
startup ingest fixture is present. The smoke check expects HTTP 200 and
lets `urllib` raise on the 409 before the script reaches its restart checks.
The [Main workflow](../.github/workflows/main.yml#L195) builds and loads the
release candidate into Docker on the runner. The smoke script starts the
selected image with fresh volumes and sends HTTP requests to the running
VDL application. Both platform validations run before the registry push.

### Reproduced cause

The [upload handler](../vdl.py#L9359) queues a thumbnail before returning
the successful transfer response. A `finished` Library row can therefore
have a thumbnail waiting to publish. The [removal handler](../vdl.py#L3022)
collects and hashes existing artifacts, then rechecks the inventory under
the asset publication lock. If the [thumbnail worker](../asset_generation.py#L496)
publishes the JPEG between those checks, the recheck sees an additional
file. Removal returns HTTP 409 with `Files changed during removal; review
the current state` before it journals or removes the upload.

Commit `a7d742d` introduced the inventory recheck when it moved filesystem
work outside the publication lock to let other entries serve and publish
assets during removal. The recheck also protects against unrelated file
replacement. [Entry removal ownership and recovery](../ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#entry-removal-ownership-and-recovery)

The reproduced response identifies thumbnail publication as one cause of
the reported symptom. The GitHub Actions excerpt identifies the request
and status alone, so the exact hosted rejection reason remains unconfirmed.

### Local reproduction

Build and run the complete smoke check with Podman on amd64.

```bash
CONTAINER_ENGINE=podman VDL_IMAGE=vdl:bug-0103-repro ./tests/container/smoke.sh --build
```

**Unmodified smoke check — passed.** The current image used Python 3.15.2.
The build-and-smoke run and three additional smoke runs completed with exit
code 0.

**Controlled HTTP reproduction — failed at removal on both runs.** A
temporary harness ran the shipping application's Flask server and thumbnail
worker in the same amd64 image. It used the real upload and removal routes
and the smoke test's 16×16, 0.2-second FFmpeg fixture.

1. Hold the thumbnail worker at its `generate` callback for the fixture.
2. Upload the fixture through `POST /api/upload` and `PUT /api/upload/<id>`.
   Verify that `GET /api/library` lists the row as `finished`.
3. Send an empty `POST /api/remove/<id>`. At `_removal_identity` for the
   uploaded MP4, verify that the initial inventory has already skipped the
   absent thumbnail. Release the worker and wait for `AssetQueue._finish`
   to publish the thumbnail before resuming the removal request.
4. Verify that removal returns 409 with the file-inventory conflict and
   that the row and MP4 still exist. Send a fresh removal request after
   publication and verify that it returns HTTP 200 with `Removed`.

The companion request and startup ingest fixture were unnecessary for
the controlled conflict. With the timing controls inactive, all 100
upload-and-remove attempts in the same harness returned HTTP 200.
The local arm64 execution preflight returned
`Exec format error` on the amd64 host, so the QEMU smoke run was `not_run`.

### Acceptance criteria

- **AC-1** Verify that the running application can remove a finished upload
  and its owned files when its own thumbnail worker publishes during removal.
  Exercise that overlap through the HTTP API and verify the removal response,
  the database row, and the filesystem.
- **AC-2** Preserve conflict handling for an actual source-file replacement.
  Run the existing
  [file-replacement regression](../tests/test_entry_removal.py) and
  verify that diagnostics for an unexpected smoke failure identify the
  request, status, and response error.
- **AC-3** Verify that both image-validation steps complete in GitHub
  Actions and record the run URL and commit.

### Fix and verification

Removal refreshes the inventory once when the pending thumbnail job publishes
a new JPEG during initial capture. Removal hashes that JPEG outside the asset
publication lock and rechecks the full inventory before journaling. An
inventoried worker temporary can disappear when its inode moves to the thumbnail
path. A changed media identity still returns HTTP 409. The smoke check reports
the request method, path, HTTP status, and response error.

- `passed` — The upload-removal regression reproduced HTTP 409 on the
  original code. The regression and the worker-temporary and media-replacement
  cases passed with the fix. A loopback HTTP run with the smoke check's FFmpeg
  fixture returned HTTP 200 after forced thumbnail publication and verified
  that the SQLite row, MP4, and JPEG were removed.
- `passed` — The existing file-replacement regression returned HTTP 409 and
  preserved the replacement. A loopback HTTP 409 probe verified that the smoke
  diagnostic included the request, status, and response error.
- `passed` — The focused selections reported 180 Python tests, 47 Node
  tests, and 10 media tests. The amd64 Podman build and shipping-container
  smoke check exited with code 0.
- `failed` — The focused Chromium run reported 110 passes and one timeout
  opening Current Downloads in the Clear History case. The timed-out case
  and the preceding Delete Library media case passed on a focused rerun and
  on the unmodified baseline commit `fab539d`.
- `passed` — `./tests/run-all.sh --unit` exited with code 0 on Python
  3.12.14 with `TMPDIR=/dev/shm`. The gate reported 1,033 tests, 10 skips,
  and 92.6% line coverage for `vdl.py`.
- `not_run` — Hosted image validation requires a published revision. The
  GitHub Actions run URL and tested commit are pending.
