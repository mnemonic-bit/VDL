## 98. History navigation scrolls out of view

**Severity:** Low

**Status:** Open. Reported by the user and supported by source inspection in
VDL `1.0.0`. Browser reproduction was `not_run`.

### Actual behavior

When a History view is long enough to scroll, the **Back to Library** button
and the tab bar scroll out of view with the content. Users have to scroll back
up to switch tabs or return to the Library. The tab bar shows **Download
attempts**, **Duplicates**, and, for administrators, **Logs**.
[History markup](../templates/index.html#L362)
[History heading styles](../static/styles.css#L2215)
[Tab bar styles](../static/styles.css#L1519)

### Reproduction

1. Sign in as an administrator with enough download attempts to fill more than
   one viewport.
2. Open **History** from the account menu.
3. Scroll down through **Download attempts** until **Back to Library** and the
   three tabs disappear above the viewport.

### Expected behavior and verification

- **AC-1** On desktop and mobile, scroll each History tab with enough content
  to overflow. Verify that **Back to Library** and all tabs available to the
  account stay visible while the active tab's content scrolls.
- **AC-2** From a scrolled position, select another tab and verify that its
  content opens. Scroll again and activate **Back to Library**. Verify that the
  Library opens without first scrolling to the top.
