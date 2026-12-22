# t3-acp-adapter

Use [T3 Code](https://github.com/pingdotgg/t3code) threads from [Zed](https://zed.dev) and [Lathe](https://github.com/paterschris/lathe), through the [Agent Client Protocol](https://agentclientprotocol.com) (ACP).

> **Disclaimer:** this is an independent community project. It is not affiliated with, endorsed by or sponsored by T3 Code, T3 Tools Inc. or Ping.gg.

`t3-acp-adapter` is a small adapter that the editor starts as an ACP agent. It forwards prompts, replies, tool calls and permission prompts between the editor's agent panel and your local T3 server, so the same thread stays live in T3's web and mobile apps.

> **Status:** early. Works for chatting with T3 threads from the editor: streaming replies, thinking, tool calls, file edits as diffs, approval prompts, questions from the agent (as forms in editors that support them), proposed plans, cancel, @-mentions of files, symbols, selections and other context, model, approval and reasoning menus, reopening T3 threads from the editor's history, and subagents.

## Requirements

- [T3 Code](https://github.com/pingdotgg/t3code), running on the same machine. The adapter connects to its local server at `http://127.0.0.1:3773`.
- The `t3` CLI at `~/.t3/bin/t3`, where T3 installs it. The adapter uses it to pair with the server.
- Node.js 22 or newer.
- Zed or Lathe.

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

At launch the adapter also checks GitHub for a newer commit on `main` and tells you once per new version, in a short notice at the start of your next message. The check is one request to the public GitHub API (the repository, your local commit and `main`), at most once a day, with no token and nothing identifying you. Pass `--no-update-check` (or set `T3_ACP_ADAPTER_NO_UPDATE_CHECK=1`) to turn it off.

The adapter also watches for T3 changes it can't follow. T3 changes quickly, and the adapter skips anything it doesn't recognize rather than failing, so a T3 update could otherwise turn a feature off without a word. Instead it tells you once, the same way as the update notice, when T3 sends an item or run status the adapter doesn't know, refuses one of the adapter's requests because T3 no longer has it or no longer accepts its shape, or moves to an orchestration protocol other than 2 (read from T3's `/.well-known/t3/environment`, which also turns a failed connection into a clear message). Notices name T3's version, and T3 event types the adapter doesn't know get a milder one-time note, since most are harmless. The names T3 used when the adapter was last checked are in [`src/t3/health.ts`](src/t3/health.ts). To see what changed since, run `npm run check-t3` (with a T3 checkout at `~/Projects/t3code`, or pass `-- --t3 <folder>`): it fetches T3's `main` without touching the checkout and lists new or removed item types, run statuses and event types, and any method, command, endpoint or field the adapter uses that T3 no longer declares.

## Options

Add these to `args` after the path to `main.js`:

| Option | Environment variable | Effect |
| --- | --- | --- |
| `--provider <instanceId> --model <id>` | | Model for new threads, instead of the project's default in T3 |
| `--server <url>` | `T3_ACP_ADAPTER_SERVER_URL` | T3 server URL (default `http://127.0.0.1:3773`) |
| `--cli <path>` | `T3_ACP_ADAPTER_CLI` | Path to the `t3` CLI |
| `--keep-editor-choices` | | Apply the menu choices the editor remembers (see below) |
| `--no-update-check` | `T3_ACP_ADAPTER_NO_UPDATE_CHECK=1` | Don't check GitHub at launch for a newer adapter |
| | `T3_ACP_ADAPTER_DEBUG=1` | Verbose logs on stderr |

Put environment variables in the agent's `"env"` object in the editor settings.

## Usage

A new editor session creates a T3 thread in the project whose folder contains the editor's workspace, then streams replies, thinking, tool calls, file edits and approval prompts from T3 into the editor. The editor's toolbar offers T3's models (grouped by account), approval mode and reasoning level; a choice made before the first prompt sets up the thread, and later choices change it. Changes made to the thread in T3 show up in the editor too. Without a choice, a session follows the project's defaults in T3. Editors like Lathe and Zed remember every pick and replay it when a panel opens; the adapter ignores those replayed choices so new sessions start on T3's defaults (pass `--keep-editor-choices` to apply them instead).

Each editor session is a T3 thread with the same id. The editor's history lists the project's T3 threads, newest first, including ones started in T3's web or mobile app, and reopening one replays its messages, tool calls and edits; a run still going there keeps streaming. Subagent threads, side chats, archived and deleted threads are left out of the list. Title changes T3 makes show up in the editor, and renaming a session in the editor renames its T3 thread (T3 then stops generating titles for it). The editor sends renames only if it supports ACP's unstable `session/set_title`; Lathe and Zed send it only with their `acp-beta` feature flag on. Runs started in T3 itself (from the phone, or a background task finishing) stream into an open session too, and their approval prompts can be answered in either place; whichever answers first wins, and the other prompt goes away.

Questions the agent asks (such as Claude's AskUserQuestion) appear on a card and, in editors that show ACP forms (Zed and Lathe), as a form you can answer right there; the answer goes back to the T3 thread. T3 doesn't let a live question be skipped, so declining the form leaves it open in T3: answer it there or stop the turn. Proposed plans show as a card, and requests only T3 can handle (secrets, linking another machine, feedback reports) show as cards that point you to T3.

Images pasted or @-mentioned in the editor go to T3 as message attachments (PNG, JPEG, GIF and WebP, up to 10 MB each, as in T3's own app), and images attached in T3 show in the editor's copy of the message, including when a thread is reopened.

The editor's `/` menu lists what T3's composer offers for the session's model in that project: the provider's slash commands (such as `/compact`) and the skills you can invoke. It follows the model menu when you switch providers. Commands go to T3 as typed; a skill picked from the menu is sent as T3's `$skill` mention.

The menu also has the adapter's own `/undo-edits`, which T3 never sees: it takes back the file edits of T3's last turn that made any, only the lines the agent changed, and says in the chat what it undid. Run it again to undo the turn before. Your next message tells T3 which edits it undid, the same way as Reject in Lathe's edit review. It leaves changes made by commands, and files edited since, as they are.

Editors that support ACP's unstable session cursors can rewind and fork. The adapter marks a cursor at the start of the thread and at the end of each T3 run, live and on replay. Rewinding to one rolls the T3 thread back to that point, stopping any run still going first, and any subagent the removed messages left working. If no subagent of the messages that stay is working, or T3 can't stop one on its own, that is T3's Stop for the whole thread. It doesn't restore files, as ACP's rewind spec says, so use `/undo-edits` or T3's own restore for those. A rewind made in T3 shows up in the editor too, also when the adapter was disconnected from T3 at the time. Forking copies the thread up to a cursor (or all of it) into a new T3 thread, titled "(fork)", that opens in the editor right away. Lathe and Zed don't send these yet: their rewind is still local-only.

Subagents and delegated tasks show as ACP subagents in editors that support them (Zed and Lathe): a card in the parent thread that opens the subagent's own T3 thread, streaming live, with its approval prompts and a Stop button for Claude subagents and T3 delegated tasks. Reopening a thread replays its subagents too. A finished subagent's thread stops being watched until it runs again. Editors without subagent support, and tasks running on another machine, get a plain card with the task's result.

## Development

```sh
npm test        # builds, then runs the unit tests against a fake T3 server
npm run smoke   # end-to-end check against your real local T3 server; archives the thread it creates
```

## Why

T3 is an ACP client for many agents, but it can't act as an ACP agent itself, and adding that to T3 isn't planned ([pingdotgg/t3code#39555](https://github.com/pingdotgg/t3code/issues/39555)).

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details
