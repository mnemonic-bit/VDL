# VDL agent guide

Before starting any task, read [AGENT-LANG.md](AGENT-LANG.md) completely and
follow its instructions alongside this file. If the file is missing or
unreadable, report that before making changes.

VDL uses Flask and yt-dlp for downloads, SQLite for persistent state, and
Server-Sent Events (SSE) for live updates. The frontend uses browser scripts
without a framework or build step.

## Navigation

Before investigating VDL source code, check the repository index with
`codebase-memory-mcp`. If the index is missing or stale, index the repository
before relying on graph results. Start with graph search for symbols and trace
call paths through the graph. Use `rg` for literal text and index coverage gaps.
If the MCP server is unavailable, report the failure and continue with local
search.

| Task | Start here |
|---|---|
| Find or write a bug report | [Bug index](BUGS/BUG-INDEX.md) and [CI evidence for bug reports](BUGS/BUG-INDEX.md#ci-evidence-for-bug-reports) |
| HTTP routes | Search for the route path in [vdl.py](vdl.py). |
| Current Downloads layout, disclosure, or temporary submissions | Read [Feature 0071](FEATURES/feature-0071-collapsible-current-downloads.md). Find `renderCurrentDownloadRows`, `renderCurrentDownloadRow`, `renderDownloadSubmissionRow`, and `finishDownloadSubmission` in [static/app.js](static/app.js). |
| Pending feedback, mutation responses, or collection reconciliation | Read the affected adapter and shared contracts in the [immediate-feedback architecture](ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md) and [Feature 0051](FEATURES/feature-0051-immediate-feedback-for-server-backed-interactions.md). For download rows, start with [Download command acceptance and worker ownership](ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#download-command-acceptance-and-worker-ownership) or [New-download acceptance](ARCHITECTURE/immediate-feedback-for-server-backed-interactions.md#new-download-acceptance), then follow the sections for upload or removal if affected. |
| Download scheduling, lifecycle, or progress | Find `enqueue_download`, `background_download`, `progress_hook`, and `request_cancel` in [vdl.py](vdl.py). Read [Feature 0038](FEATURES/feature-0038-limit-concurrent-downloads-per-server.md) for queue admission. |
| SSE delivery | Follow `EventBus` and `events` in [vdl.py](vdl.py) to `connectEventStream` in [static/app.js](static/app.js). |
| SQLite schema and startup recovery | Find `init_db` in [vdl.py](vdl.py). |
| Playback file access | Find `stream_file` in [vdl.py](vdl.py). |
| Inline rename | Find `renameDrafts` in [static/app.js](static/app.js) and `rename_download` in [vdl.py](vdl.py). |
| Theme or icons | Find the inline theme bootstrap and `i-*` SVG symbols in [templates/index.html](templates/index.html), `applyTheme` in [static/app.js](static/app.js), and theme variables in [static/styles.css](static/styles.css). |
| Native setup or deployment | Follow [Native development](README.md#native-development), [Docker Compose](README.md#run-with-docker-compose), or [PODMAN.md](PODMAN.md) for Podman. The image uses the hashed [container dependency lock](requirements-container.txt). |

## Implementation constraints

- Use four-space indentation in Python and JavaScript. Write comments that
  explain the reason for a decision.
- Load frontend scripts directly in the browser. Reuse SVG symbols with
  `<use href="#i-name"/>`. Use theme custom properties for colors outside the
  theme definitions, except where existing action buttons have fixed colors.
- Let the inline theme bootstrap fall back to the default light theme if
  `localStorage` is unavailable.
- Keep `threaded=True` in `app.run` so SSE connections can stay open while
  serving other requests. Use per-call SQLite connections and serialize
  writes with `_db_lock`. Add columns through migrations in `init_db` so
  existing databases receive the same schema.
- When adding or renaming a download status, update the applicable status sets in
  `vdl.py` and `static/app.js` together. Mark a worker paused on entry to the wait
  loop. Let cancellation clear the pause flag so the worker can exit.
- Preserve the command distinction. `/api/resume` starts a new worker for a
  cancelled or interrupted download and reuses partial data. `/api/unpause`
  clears the pause flag on an existing worker.
- Restrict `_is_format_unavailable_error` fallback to the literal message
  `Requested format is not available`.
- Accept a bare basename and preserve the original extension on rename.
  Reject `/`, `\`, `\x00`, `.`, and `..` in rename payloads. Resolve playback
  from the stored filename so older downloads survive preference changes.

## Verification and versioning

- Before code changes, follow [Focused test selection](tests/README.md#focused-test-selection)
  and consult [tests/areas.json](tests/areas.json).
- Before completing a feature or fix, run the [unit coverage gate](tests/README.md#local-completion-gate).
- Bump `VERSION` once per distinct requested code change, including mixed
  code and documentation changes. Use the highest applicable impact. Breaking
  API changes increment major and reset minor and patch, including while
  major is zero. Features increment minor and reset patch. Fixes and other
  code changes increment patch. Documentation-only changes keep the current
  version. Apply a new bump if the working tree already has a version change
  from earlier work.
- Use lowercase imperative commit subjects with `fix:`, `feature:`, or
  `refactor:` prefixes.
