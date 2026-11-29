## 97. History Back to Library button differs from Settings

**Severity:** Low

**Status:** Open. Confirmed by source inspection in VDL `1.0.0`.
Browser reproduction was `not_run`.

### Actual behavior

The History header shows a rectangular **Back to Library** text button.
The Settings header uses a circular icon button with a left-pointing chevron.
[History button markup](../templates/index.html#L364)
[History button styles](../static/styles.css#L2217)
[Settings button markup](../templates/index.html#L433)
[Settings button styles](../static/styles.css#L387)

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
