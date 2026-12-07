# T3 Code for Devin

Shows the file edits T3 Code makes (through [t3-acp-adapter](https://github.com/rosebled/t3-acp-adapter)) right in the editor, with **Keep** and **Reject** on each one, and shows the adapter's warnings as pop-ups when a Devin update breaks one of the Devin features it uses.

The adapter drops a small JSON entry per edit into `~/.config/t3-acp-adapter/edit-review` (or `$XDG_CONFIG_HOME/t3-acp-adapter/edit-review`) whenever that folder exists; this extension creates the folder and watches it.

## What you get

- **Decorations and CodeLens** on each pending change: `$(check) Keep` and `$(discard) Reject` above the changed lines, with the text T3 replaced in the hover.
- **T3 Changes** view in the Explorer, grouped by file, with Keep/Reject per edit and Keep All/Reject All per file or for everything.
- **Status bar** count of the changes still waiting for a decision.
- **Warnings** from the adapter as pop-ups: it drops one JSON file per notice into `~/.config/t3-acp-adapter/notices`, which this extension creates and watches; each is shown once, in one window, then deleted.

Rejecting puts back exactly what the edit replaced; for a file T3 created it deletes the file. Edits that no longer apply (the file changed since, or is gone) are shown as stale and are left alone unless you dismiss them.

## Requirements

- A VS Code-based editor 1.90 or newer (built for Devin Desktop).
- t3-acp-adapter running in that editor's session, so it can hand over the edits.

## Install

```sh
devin-desktop --install-extension t3-code-devin.vsix
```

Or run **Extensions: Install from VSIX…** from the command palette and pick `t3-code-devin.vsix`.

Build the VSIX from this folder with `npm install && npm run build && npm run package`.

## Notes

Entries older than 14 days are deleted on startup. Edits are only shown for files inside the open workspace folders. Unsaved editor text counts, so rejecting works on what you see.
