## 98. History navigation scrolls out of view

**Severity:** Low

**Status:** Fixed locally in VDL `1.0.4`. The Chromium regression reproduced
the bug at desktop and mobile widths on VDL `1.0.3`.

### Actual behavior

In VDL `1.0.3`, the **Back to Library** button and tab bar scroll out of view
with the content. Users have to scroll back up to switch tabs or return to the
Library. The tab bar shows **Download attempts**, **Duplicates**, and, for
administrators, **Logs**.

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

### Fix verification

- **AC-1** and **AC-2** `passed` in Chromium and Firefox at 1280 × 800 and
  375 × 667. The browser regression scrolls all three tabs, checks that the
  navigation stays fully visible below the app header, and clicks the tabs and
  **Back to Library** from scrolled positions.
  [Attempt History browser spec](../tests/browser/attempt-history.spec.cjs#L48)
