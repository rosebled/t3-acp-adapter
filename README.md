# t3-acp-adapter

Use [T3 Code](https://github.com/pingdotgg/t3code) threads from any editor that supports the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), such as Zed or [Lathe](https://github.com/paterschris/lathe).

> **Disclaimer:** this is an independent community project. It is not affiliated with, endorsed by or sponsored by T3 Code, T3 Tools Inc. or Ping.gg.

`t3-acp-adapter` is a small adapter that the editor starts as an ACP agent. It forwards prompts, replies, tool calls and permission prompts between the editor's agent panel and your local T3 server, so the same thread stays live in T3's web and mobile apps.

> **Status:** early. Works for chatting with T3 threads from the editor: streaming replies, thinking, tool calls, file edits as diffs, approval prompts, cancel, @-mentions of files, symbols, selections and other context, model, approval and reasoning menus, reopening T3 threads from the editor's history, and subagents.

## Usage

Build it, then point an editor that speaks ACP at the built entry point (or at the `t3-acp-adapter` bin once installed):

```sh
npm install
npm run build
npm test
```

```json
"agent_servers": {
  "T3": {
    "type": "custom",
    "command": "node",
    "args": ["/path/to/t3-acp-adapter/dist/src/main.js"]
  }
}
```

A new editor session creates a T3 thread in the project whose folder contains the editor's workspace, then streams replies, thinking, tool calls, file edits and approval prompts from T3 into the editor. The editor's toolbar offers T3's models (grouped by account), approval mode and reasoning level; a choice made before the first prompt sets up the thread, and later choices change it. Changes made to the thread in T3 show up in the editor too. Without a choice, a session follows the project's defaults in T3. Editors like Lathe and Zed remember every pick and replay it when a panel opens; the adapter ignores those replayed choices so new sessions start on T3's defaults (pass `--keep-editor-choices` to apply them instead). Pass `--provider <instanceId> --model <id>` to override the project's default model. The adapter pairs with the local T3 server (`http://127.0.0.1:3773`) using least-privilege scopes, saves the credential in `~/.config/t3-acp-adapter/credentials.json` (mode 0600) and re-pairs when the server rejects it; set `T3_ACP_ADAPTER_SERVER_URL` or `T3_ACP_ADAPTER_CLI` to use another server or CLI. `npm run smoke` runs an end-to-end check against a real local server and archives the thread it creates.

Each editor session is a T3 thread with the same id. The editor's history lists the project's T3 threads, newest first, including ones started in T3's web or mobile app, and reopening one replays its messages, tool calls and edits; a run still going there keeps streaming. Subagent threads, side chats, archived and deleted threads are left out of the list. Title changes T3 makes show up in the editor. Runs started in T3 itself (from the phone, or a background task finishing) stream into an open session too, and their approval prompts can be answered in either place; whichever answers first wins, and the other prompt goes away.

Subagents and delegated tasks show as ACP subagents in editors that support them (Zed and Lathe): a card in the parent thread that opens the subagent's own T3 thread, streaming live, with its approval prompts and a Stop button for Claude subagents and T3 delegated tasks. Reopening a thread replays its subagents too. A finished subagent's thread stops being watched until it runs again. Editors without subagent support, and tasks running on another machine, get a plain card with the task's result.

## Not done yet

- Slash commands.
- Rewinding to an earlier message mapped to T3's checkpoint rollback.

## Why

T3 is an ACP client for many agents, but it can't act as an ACP agent itself, and adding that to T3 isn't planned ([pingdotgg/t3code#39555](https://github.com/pingdotgg/t3code/issues/39555)).

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details
