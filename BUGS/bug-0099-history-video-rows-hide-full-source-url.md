## 99. History video rows hide the full source URL

**Severity:** Low

**Status:** Open. Reported by the user and supported by source inspection in
VDL `1.0.0`. Browser reproduction was `not_run`.

### Actual behavior

In **History → Download attempts**, a video row shows the source type and
hostname. The full source URL appears inside **Details**, and **Copy source
URL** appears separately in the row actions. A finished row also shows the
file name, size, and quality together in its summary when those values are
available. [History row rendering](../static/app.js#L5985)

The video's **Info** dialog in the Library shows the full **Original URL**
with a trailing copy button that uses the shared copy icon.
[Info dialog URL field](../static/app.js#L5711)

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
