## 97. History Back to Library button differs from Settings

**Severity:** Low

**Status:** Fixed locally in VDL `1.0.3`. The Chromium regression reproduced
the size and shape mismatch in Light and Dark themes on VDL `1.0.2`.

### Actual behavior

In VDL `1.0.2`, the History header shows a rectangular **Back to Library** text
button. The Settings header uses a circular icon button with a left-pointing
chevron.

### Reproduction

1. Sign in and select **History** from the account menu.
2. Note the **Back to Library** button beside the **History** heading.
3. Select **Settings** from the account menu and compare its back button with
   the History button.

### Expected behavior and verification

- **AC-1** Compare the back buttons in History and Settings in Light and Dark
  themes. Both show the same circular icon button with a left-pointing chevron,
  including matching hover and keyboard focus styles.
- **AC-2** In History, verify that the button has the accessible name
  **Back to Library**. Activate it by mouse and keyboard and verify that each
  activation returns to the Library.

### Fix verification

- **AC-1** and **AC-2** `passed` in Chromium and Firefox. The browser
  regression compares the chevrons and the default, hover, and keyboard focus
  styles in Light and Dark themes. It locates the History button by its
  accessible name and verifies both mouse and keyboard activation.
  [Attempt History browser spec](../tests/browser/attempt-history.spec.cjs#L47)
