## 104. History Logs can show a preview queue that appears or remains stalled

**Severity:** Medium

**Status:** Fixed locally in VDL `1.2.1`. Originally reproduced on VDL
`1.0.9`, commit `85d1e7b`, with an isolated SQLite database and Python
3.12.14. The trigger in the reported installation remains unconfirmed.

### Reported behavior

History → Logs continued to show “Preview queue has 38 waiting and 0
generating.” The report included no fresh queue response or worker output.
The same line can represent a current server backlog or an earlier browser
snapshot.

### Reproduction A — queued jobs remain after the preview worker exits

1. Use the [isolated Flask fixture](../tests/support/app_case.py). Create 38
   finished video entries and submit each through
   `POST /api/preview/<id>/demand` before starting asset generation.
2. Wrap `AssetQueue._resolve` so the first call from the `vdl-assets` thread
   raises a one-time `RuntimeError`. Give the fixture a deterministic
   generation callback that writes a nonempty output and counts preview
   invocations. Start both workers through `start_asset_generation()`.
3. Join the exited preview thread and verify that the thumbnail thread is
   still alive. Read `GET /api/preview-maintenance`, send another demand for a
   queued entry, and call `start_asset_generation()` again. The endpoint still
   returns `{"waiting":38,"generating":0}` and the callback has run zero times.
4. Stop and start the asset service. Verify that the worker runs all 38
   preview jobs and the endpoint returns `{"waiting":0,"generating":0}`.
   One job is enough to reproduce the failure.

The exception occurs before the job claim. The worker loop catches
`OSError` and `sqlite3.Error` and retries those errors. The injected
`RuntimeError` exits the preview thread. New requests can wake an existing
thread but cannot replace it. The startup guard also returns the dead
preview thread while the thumbnail thread is alive. The counters are
SQLite job counts and include no indication of worker health.
[Claim](../preview_jobs.py#L145) · [Worker loop](../asset_generation.py#L851)
· [Startup guard](../asset_generation.py#L881) · [Counts](../preview_jobs.py#L277)

A separate probe held the preview worker inside source resolution before the
claim. Three consecutive status reads returned one waiting and zero
generating while the thread was alive and the generator had never been
called. Releasing source resolution let the job complete. Retry backoff
also counts as waiting, with 30-second and 300-second delays after the first
and second retryable failures.
[Retry schedule](../asset_generation.py#L25) · [Retry transition](../preview_jobs.py#L207)

### Reproduction B — the displayed count survives a failed Logs refresh

1. In Chromium, use the [Playwright Flask fixture](../tests/browser/fixture_app.py).
   Seed 38 finished videos, submit preview demand, and open History → Logs as
   an administrator before starting the fixture worker. Verify the reported
   queue line.
2. Pause delivery of server-sent events to the tab. Start the fixture worker
   with `POST /__test__/asset-hold/montage` targeting an unused filename.
   Wait for `GET /api/preview-maintenance` to return zero waiting and zero
   generating. Verify that `GET /api/system/logs` contains 38
   `preview_published` outcomes. The fixture replaces video extraction with a
   deterministic callback.
3. Simulate reconnect by returning the `ready` event on the next
   `/api/events` connection. Return HTTP 503 for just the next
   `GET /api/system/logs` in the tab and let the paired
   `GET /api/preview-maintenance` succeed. The UI shows the Logs read error
   and retains “Preview queue has 38 waiting and 0 generating.”
4. Click **Refresh logs**. Both reads succeed and the line changes to zero
   waiting and zero generating. As a control, reconnect without the HTTP
   503 and verify that the scheduled refresh updates the line automatically.

`loadSystemLogs` updates the queue status only after both responses succeed.
The one failed Logs request therefore discards the successful queue
response. Once the queue is empty, the completed jobs generate no further
maintenance hints to trigger another refresh.
[Logs loading](../static/app.js#L6341) · [Reconnect refresh](../static/app.js#L11588)

### Expected behavior

- **AC-1** After the preview worker exits unexpectedly, verify that VDL
  resumes accepted work or reports that preview processing has stopped.
  Exercise the one-time pre-claim exception while the thumbnail worker stays
  alive and check that accepted jobs remain recoverable.
- **AC-2** During a Logs read failure, verify that the status line reflects
  the successful maintenance response or explicitly marks its last count as
  stale. Verify that a clean reconnect still updates the visible Logs tab.

### Resolution

The preview worker retries unexpected iteration failures. If a failure
interrupts an owned job, the worker recovers any recorded publication before
settling the job. After three consecutive unexpected failures, the worker
stops and publishes a maintenance update. The maintenance API reports worker
availability alongside the queue counts, and service startup can replace a
dead preview worker while the thumbnail worker continues running.

History Logs refreshes the queue status and log entries independently. A
failed log read leaves the current queue response visible. A failed queue read
shows an explicit status error, and queued work with no running preview
worker shows a stopped-processing message.

### Fix verification

- `passed` — After a one-time pre-claim exception, all 38 accepted jobs
  published once while both workers stayed alive. The maintenance API reported
  zero waiting and zero generating.
- `passed` — After publishing all 38 jobs while Chromium was disconnected,
  reconnecting updated the status line to zero even when the Logs read
  returned HTTP 503.
- `passed` — The focused `asset-queue` and `preview-maintenance` checks ran
  113 Python tests, 21 Chromium tests, and 10 real-media tests.
- `passed` — `./tests/run-all.sh --unit` ran 1,066 tests with 10 skips on
  Python 3.12.14. Line coverage for `vdl.py` was 92.4%.

### Original investigation and installation evidence

- `failed` — The controlled worker-exit probe left all 38 jobs queued after
  the additional demand and start call. The stop/start control processed all
  38.
- `failed` — The controlled Chromium check retained the old line after the
  HTTP 503 even though all 38 jobs had published. Manual refresh and the
  clean reconnect control both displayed the current counts. The same
  assertion failed on two runs with one job.
- `passed` — The focused `preview-maintenance` Python area ran 55 tests.
  The existing Chromium check for maintenance hints, reconnect, and focus passed.
- `inconclusive` — The workspace database held no preview jobs. To distinguish
  a stale display from a server backlog in the reported installation, capture
  the status line and the response to `GET /api/preview-maintenance` when
  clicking **Refresh logs**. If the fresh response still shows 38 waiting,
  inspect retry deadlines and the `vdl-assets` thread or server traceback
  before restarting, when possible.
