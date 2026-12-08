# t3-acp-adapter

Use [T3 Code](https://github.com/pingdotgg/t3code) threads from [Zed](https://zed.dev), [Lathe](https://github.com/paterschris/lathe) and Devin Desktop, through the [Agent Client Protocol](https://agentclientprotocol.com) (ACP).

> **Disclaimer:** this is an independent community project. It is not affiliated with, endorsed by or sponsored by T3 Code, T3 Tools Inc. or Ping.gg.

`t3-acp-adapter` is a small adapter that the editor starts as an ACP agent. It forwards prompts, replies, tool calls and permission prompts between the editor's agent panel and your local T3 server, so the same thread stays live in T3's web and mobile apps.

> **Status:** early. Works for chatting with T3 threads from the editor: streaming replies, thinking, tool calls, file edits as diffs, approval prompts, questions from the agent (as forms in editors that support them), proposed plans, cancel, @-mentions of files, symbols, selections and other context, model, approval and reasoning menus, reopening T3 threads from the editor's history, and subagents.

## Requirements

- [T3 Code](https://github.com/pingdotgg/t3code), running on the same machine. The adapter connects to its local server at `http://127.0.0.1:3773`.
- The `t3` CLI at `~/.t3/bin/t3`, where T3 installs it. The adapter uses it to pair with the server.
- Node.js 22 or newer.
- Zed, Lathe or Devin Desktop.

## Install

The adapter isn't on npm yet. Clone and build it:

```sh
git clone https://github.com/rosebled/t3-acp-adapter
cd t3-acp-adapter
npm install
npm run build
```

Then add it to your editor's settings (in Zed, `~/.config/zed/settings.json`):

```json
"agent_servers": {
  "T3 Code": {
    "type": "custom",
    "command": "/absolute/path/to/node",
    "args": ["/absolute/path/to/t3-acp-adapter/dist/src/main.js"]
  }
}
```

Use absolute paths. Editors opened from the Dock or a launcher often don't get your shell's `PATH`, so `"command": "node"` can fail, especially with nvm or other version managers. Run `which node` to get the path.

Open the agent panel, pick **T3 Code** from the new-thread menu, and send a prompt. You don't need to sign in. On first use the adapter runs `t3 auth pairing create` with least-privilege scopes and saves the credential in `~/.config/t3-acp-adapter/credentials.json` (mode 0600). If the server later rejects that credential, the adapter pairs again.

To update, run `git pull && npm run build`, then restart the agent (in Zed or Lathe, use **Reload Agent** in the panel's ⋯ menu, or restart the editor).

At launch the adapter also checks GitHub for a newer commit on `main` and tells you once per new version. In Devin Desktop, with the T3 Code for Devin extension installed, the notice is a pop-up with **Update** and **Later**; elsewhere it is a short notice at the start of your next message. **Update** runs `git pull --ff-only` and `npm run build` for you and, when the extension's own code changed, rebuilds and reinstalls it too, then offers to reload; nothing is installed without that click. The check is one request to the public GitHub API (the repository, your local commit and `main`), at most once a day, with no token and nothing identifying you. Pass `--no-update-check` (or set `T3_ACP_ADAPTER_NO_UPDATE_CHECK=1`) to turn it off.

The adapter also watches for T3 changes it can't follow. T3 changes quickly, and the adapter skips anything it doesn't recognize rather than failing, so a T3 update could otherwise turn a feature off without a word. Instead it tells you once, the same way as the update notice, when T3 sends an item or run status the adapter doesn't know, refuses one of the adapter's requests because T3 no longer has it or no longer accepts its shape, or moves to an orchestration protocol other than 2 (read from T3's `/.well-known/t3/environment`, which also turns a failed connection into a clear message). Notices name T3's version, and T3 event types the adapter doesn't know get a milder one-time note, since most are harmless. The names T3 used when the adapter was last checked are in [`src/t3/health.ts`](src/t3/health.ts). To see what changed since, run `npm run check-t3` (with a T3 checkout at `~/Projects/t3code`, or pass `-- --t3 <folder>`): it fetches T3's `main` without touching the checkout and lists new or removed item types, run statuses and event types, and any method, command, endpoint or field the adapter uses that T3 no longer declares.

### Devin Desktop

If Devin Desktop is installed, `npm run build` sets the adapter up in it for you: it adds T3 Code to Devin's agent registry (`~/.windsurf/acp/registry.json`), turns it on in Devin's settings (`"devin.acp.enabledAgents": { "t3-code": true }`), and builds and installs the [T3 Code for Devin extension](#the-t3-code-for-devin-extension-keep--reject-on-t3s-edits). The adapter checks again each time it starts, in any editor, so installing Devin later is picked up the next time you use T3 Code in Zed or Lathe, or when you run `npm run devin-setup`. It also fixes the registry entry if Node or the checkout moves.

Each piece is added once per Devin install: if you remove one yourself while Devin is still installed, it stays removed. Once Devin is uninstalled, the adapter takes all of it back out (the registry entry, the settings and the extension). Devin's own updates swap the app out for a moment, so removal waits until Devin has been missing for two checks at least ten minutes apart; `npm run devin-setup` removes it at once. This works on macOS. On Windows it sets up when Devin is in its usual folder or on `PATH`, but never removes anything, since Windows has no reliable way to tell that Devin is gone; run `npm run devin-setup -- --remove` there after uninstalling (it removes only when it can't find Devin). On Linux, or to turn it off, set `T3_ACP_ADAPTER_NO_DEVIN_SETUP=1` (or pass `--no-devin-setup`) and set it up by hand as below.

Then run **Devin: Reload ACP Connections** from the command palette, open the agent panel, and pick **T3 Code** in the agent chip under the prompt box. Run **Devin: Reload ACP Connections** again after each `npm run build`.

<details>
<summary>Setting it up by hand</summary>

Add an entry for the adapter to `~/.windsurf/acp/registry.json` (the command palette's **Devin: Open Local ACP Agent Registry** opens it):

```json
{
  "version": "1.0.0",
  "agents": [
    {
      "id": "t3-code",
      "name": "T3 Code",
      "version": "0.1.0",
      "description": "T3 Code threads via t3-acp-adapter",
      "distribution": {
        "binary": {
          "darwin-aarch64": {
            "archive": "",
            "cmd": "/absolute/path/to/node",
            "args": ["/absolute/path/to/t3-acp-adapter/dist/src/main.js"]
          }
        }
      }
    }
  ]
}
```

With `"archive": ""`, Devin runs `cmd` as given. The key is your platform: `darwin`, `linux` or `windows`, followed by `-aarch64` or `-x86_64`. Use absolute paths, as above. Then add `"devin.acp.enabledAgents": { "t3-code": true }` to Devin's user settings (on macOS, `~/Library/Application Support/Devin/User/settings.json`).

</details>

T3 subagents and delegated tasks show as Devin's own subagent blocks in the chat: the subagent's messages, tool cards and approvals stream inside the block, and its **Stop** button stops the T3 task. Renaming a session from Devin's session list renames its T3 thread.

In Devin, a message's toolbar also has **Revert** and **Fork**:

- **Revert** rewinds the T3 thread to just before that message, the same as T3's own rewind, and puts the message back in the prompt box. If the turns after it changed files, Devin lists them; leave **Apply these reverts** ticked to restore them too, or untick it to rewind only the conversation. T3 restores the whole folder only when the thread has its own worktree that no other thread works in. Elsewhere the adapter takes back the agent's own edits instead, only the lines it changed: changes made by commands it ran stay, and a file you've edited since is left as it is (Devin's dialog says which).
- **Fork** copies the thread up to that message into a new T3 thread and opens it.

Reopened threads show each message's original time.

These Devin features rely on private, undocumented parts of Devin's own files. If a Devin update renames or removes one of them, the matching feature would otherwise just stop working silently: instead, the adapter tells you once. When the T3 Code for Devin extension below is installed the warning is a pop-up; without it, it is a short notice at the start of your next message in the chat. The adapter remembers what it has reported, so each change is mentioned only once.

### The T3 Code for Devin extension: Keep / Reject on T3's edits

Devin's own edit review only covers its built-in agent. For T3's edits, the T3 Code for Devin extension in [`extension/`](extension/) adds a review (it also shows the adapter's warnings above as pop-ups). The Devin setup above installs it; to install it by hand:

```sh
cd extension && npm install && npm run build && npm run package
/Applications/Devin.app/Contents/Resources/app/bin/devin-desktop --install-extension t3-code-devin.vsix
```

Then run **Developer: Reload Window**. From then on, each edit T3 finishes in a Devin session shows in the file with its changed lines highlighted and **Keep** / **Reject** above it (**Delete** for a file T3 created). The Explorer's **T3 Changes** list has every pending edit, with Keep All / Reject All, and the status bar counts them. Reject puts back only the lines T3 changed and saves the file; if you've changed those lines since, it leaves them and says why. T3 hears about a rejected change with your next message in that thread: the adapter attaches it as a review comment (the file, the line and the agent's diff), so the agent doesn't build on code that's gone. Edits taken back with Revert or `/undo-edits` drop out of the list.

## Options

Add these to `args` after the path to `main.js`:

| Option | Environment variable | Effect |
| --- | --- | --- |
| `--provider <instanceId> --model <id>` | | Model for new threads, instead of the project's default in T3 |
| `--server <url>` | `T3_ACP_ADAPTER_SERVER_URL` | T3 server URL (default `http://127.0.0.1:3773`) |
| `--cli <path>` | `T3_ACP_ADAPTER_CLI` | Path to the `t3` CLI |
| `--keep-editor-choices` | | Apply the menu choices the editor remembers (see below) |
| `--no-update-check` | `T3_ACP_ADAPTER_NO_UPDATE_CHECK=1` | Don't check GitHub at launch for a newer adapter |
| `--no-devin-setup` | `T3_ACP_ADAPTER_NO_DEVIN_SETUP=1` | Don't set the adapter up in Devin Desktop, or remove that setup (the variable also skips it in `npm run build`) |
| | `T3_ACP_ADAPTER_DEBUG=1` | Verbose logs on stderr |

Put environment variables in the agent's `"env"` object in the editor settings.

## Usage

A new editor session creates a T3 thread in the project whose folder contains the editor's workspace, then streams replies, thinking, tool calls, file edits and approval prompts from T3 into the editor. The editor's toolbar offers T3's models (grouped by account), approval mode and reasoning level; a choice made before the first prompt sets up the thread, and later choices change it. Changes made to the thread in T3 show up in the editor too. Without a choice, a session follows the project's defaults in T3. Editors like Lathe and Zed remember every pick and replay it when a panel opens; the adapter ignores those replayed choices so new sessions start on T3's defaults (pass `--keep-editor-choices` to apply them instead).

Each editor session is a T3 thread with the same id. The editor's history lists the project's T3 threads, newest first, including ones started in T3's web or mobile app, and reopening one replays its messages, tool calls and edits; a run still going there keeps streaming. Subagent threads, side chats, archived and deleted threads are left out of the list. Title changes T3 makes show up in the editor, and renaming a session in the editor renames its T3 thread (T3 then stops generating titles for it). The editor sends renames only if it supports ACP's unstable `session/set_title`; Lathe and Zed send it only with their `acp-beta` feature flag on. Runs started in T3 itself (from the phone, or a background task finishing) stream into an open session too, and their approval prompts can be answered in either place; whichever answers first wins, and the other prompt goes away.

Questions the agent asks (such as Claude's AskUserQuestion) appear on a card and, in editors that show ACP forms (Zed and Lathe), as a form you can answer right there; the answer goes back to the T3 thread. T3 doesn't let a live question be skipped, so declining the form leaves it open in T3: answer it there or stop the turn. Proposed plans show as a card, and requests only T3 can handle (secrets, linking another machine, feedback reports) show as cards that point you to T3.

Images pasted or @-mentioned in the editor go to T3 as message attachments (PNG, JPEG, GIF and WebP, up to 10 MB each, as in T3's own app), and images attached in T3 show in the editor's copy of the message, including when a thread is reopened.

The editor's `/` menu lists what T3's composer offers for the session's model in that project: the provider's slash commands (such as `/compact`) and the skills you can invoke. It follows the model menu when you switch providers. Commands go to T3 as typed; a skill picked from the menu is sent as T3's `$skill` mention.

The menu also has the adapter's own `/undo-edits`, which T3 never sees: it takes back the file edits of T3's last turn that made any, only the lines the agent changed, and says in the chat what it undid. Run it again to undo the turn before. Your next message tells T3 which edits it undid, the same way as Reject. Like Revert's fallback, it leaves changes made by commands, and files edited since, as they are.

Subagents and delegated tasks show as ACP subagents in editors that support them (Zed and Lathe): a card in the parent thread that opens the subagent's own T3 thread, streaming live, with its approval prompts and a Stop button for Claude subagents and T3 delegated tasks. Reopening a thread replays its subagents too. A finished subagent's thread stops being watched until it runs again. Editors without subagent support, and tasks running on another machine, get a plain card with the task's result.

## Development

```sh
npm test        # builds, then runs the unit tests against a fake T3 server
npm run smoke   # end-to-end check against your real local T3 server; archives the thread it creates
```

Everything specific to Devin Desktop lives in [`src/devin/`](src/devin/) (its private `cognition.ai/*` extensions, the health check, the edit hand-off to the extension, and the automatic setup run by `scripts/devin-setup.ts`) and [`extension/`](extension/). The rest of the adapter reaches it only through `DevinSupport`, which does nothing for other editors, so keep new Devin-only features inside that folder.

## Not done yet

- Rewinding to an earlier message from Lathe and Zed (their rewind is local-only; Devin's Revert does it).

## Why

T3 is an ACP client for many agents, but it can't act as an ACP agent itself, and adding that to T3 isn't planned ([pingdotgg/t3code#39555](https://github.com/pingdotgg/t3code/issues/39555)).

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details
