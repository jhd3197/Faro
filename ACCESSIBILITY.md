# Accessibility

Faro should be usable by everyone who manages files and servers, including people who use a keyboard instead of a mouse, a screen reader, magnification, or other assistive technology.

## Our commitment

- We treat accessibility barriers as bugs, not feature requests.
- New UI should work with the keyboard alone, have accessible names on its controls, and keep text readable in every theme.
- We aim for [WCAG 2.2](https://www.w3.org/TR/WCAG22/) level AA where it applies to a desktop app.

## What Faro supports today

- **Keyboard.** The file panes, dialogs and Settings can be used from the keyboard, and shortcuts can be changed or turned off in Settings › Keyboard. In a file pane, Shift+F10 or the menu key opens the menu of the selected items (the folder's menu when nothing is selected), and Esc returns to the list.
- **Reduced motion.** Faro follows your operating system's "reduce motion" setting and turns off its animations.
- **Themes.** Light and dark themes, or follow the operating system.
- **Zoom.** Zoom In and Zoom Out scale the whole interface (text, icons and layout together).
- **Languages.** The interface is available in English and Simplified Chinese.

## Supported environments

Faro is a Tauri app, so its interface runs in the operating system's web view:

| Platform | Web view | Screen readers we expect to work |
|---|---|---|
| Windows 10/11 | WebView2 (Edge) | NVDA, JAWS, Narrator |
| macOS | WKWebView (Safari) | VoiceOver |
| Linux | WebKitGTK | Orca (support varies by distribution) |

## Known limitations

- **The terminal** is drawn by xterm.js. Screen-reader support for terminal output is limited.
- **Not every view has been tested** with a screen reader yet. Some icon-only buttons and custom lists may be missing labels or announcements.
- **Windows high-contrast mode** is not fully supported; some custom colors may not adapt.
- **Drag and drop** between panes has keyboard alternatives (copy, cut and paste, and the context menu), but not every drag target has one yet.

## Report a barrier

If something in Faro is hard or impossible for you to use, please tell us:

- Open an [accessibility issue](https://github.com/jhd3197/Faro/issues/new?template=accessibility.yml), or
- Tell us on the [Faro Discord](https://discord.gg/ZKk6tkCQfG).

Include what you were trying to do, the assistive technology you use, and your Faro version and OS. We aim to respond within a week, and we prioritize barriers that block a task entirely.
