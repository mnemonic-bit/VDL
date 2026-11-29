## 96. History status tags lack outcome colors

**Severity:** Low

**Status:** Open. Confirmed by source inspection in VDL `1.0.0`.
Browser reproduction was `not_run`.

### Actual behavior

In **History → Download attempts**, successful and failed attempts use the
same status tag styling, so readers have to read each label to distinguish
the outcomes. The interface displays **Finished** for `finished` and
**Failed** for `error`. Both use the same bordered `attempt-status` class.
[History row rendering](../static/app.js#L5985)
[Status tag styling](../static/styles.css#L2233)

### Reproduction

1. Use a VDL account with a successful download attempt and a failed download
   attempt in its history.
2. Open **History** from the account menu and select **Download attempts**.
3. Compare the **Finished** and **Failed** status tags. Both use the same
   border and background styling.

### Expected behavior and verification

- **AC-1** In History, a successful attempt shows a **Finished** tag with a
  green background.
- **AC-2** In History, a failed attempt shows a **Failed** tag with a red
  background.
- **AC-3** Repeat the comparison in Light and Dark themes. Both tags retain
  readable text labels so their meaning is available independently of color.
