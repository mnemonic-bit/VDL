## 99. History video rows hide the full source URL

**Severity:** Low

**Status:** Fixed locally in VDL `1.0.5`. The Chromium regression reproduced
the bug on VDL `1.0.4`.

### Actual behavior

In VDL `1.0.4`, **History → Download attempts** shows the source type and
hostname. The full source URL appears inside **Details**, and **Copy source
URL** appears separately in the row actions. A finished row also shows the
file name, size, and quality together in its summary when those values are
available.

The video's **Info** dialog in the Library shows the full **Original URL**
with a trailing copy button that uses the shared copy icon.
[Info dialog URL field](../static/app.js#L5611)

### Reproduction

1. Use an account with a finished video download whose source URL includes a
   path and query parameters.
2. Open **History** from the account menu and select **Download attempts**.
3. Find the video's row. Compare the hostname shown in the row with the full
   URL inside **Details**. Locate **Copy source URL** in the row actions.
4. Select **View in Library** and open the same video's **Info** dialog.
   Compare its **Original URL** field and trailing copy button with the
   History row.

### Expected behavior and verification

- **AC-1** With **Details** collapsed, verify that the video row shows the
  full source URL, including its path and query parameters. Compare the URL
  field and its trailing copy-icon button with the **Original URL** field in
  the video's **Info** dialog.
- **AC-2** Activate the trailing copy button and paste the clipboard contents
  into a text field. Verify that the pasted value exactly matches the full
  source URL and that the row has a single copy control for that URL.
- **AC-3** Expand **Details** on a finished row with all three metadata values.
  Verify that it shows the file name, size, and quality on two or three lines
  and that the full source URL appears only in the main row. Collapse
  **Details** and verify that the file metadata summary is hidden.

### Fix verification

- **AC-1**, **AC-2**, and **AC-3** `passed` in Chromium. The browser regression
  compares the shared URL field with Library Info, pastes the copied URL into
  the History filter, and checks the metadata layout and disclosure.
  [Attempt History browser spec](../tests/browser/attempt-history.spec.cjs#L47)
- The focused run `passed` with 158 Python tests and 165 Chromium tests.
- The Python 3.12 unit coverage gate `passed` with 1,013 tests, 9 skips, and
  93.1% `vdl.py` line coverage. The passing run used `TMPDIR=/dev/shm` after
  the asset-queue test reached its deadline on the default temporary filesystem.
