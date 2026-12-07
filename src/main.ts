#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";

import { T3AcpAgent } from "./agent.js";
import { info, describeError } from "./log.js";

const VERSION = "0.1.0";

interface Args {
  provider?: string;
  model?: string;
  serverUrl?: string;
  cliPath?: string;
  keepEditorChoices: boolean;
  noUpdateCheck: boolean;
  noDevinSetup: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): Args {
  const args: Args = { keepEditorChoices: false, noUpdateCheck: false, noDevinSetup: false, help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = (): string | undefined => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      index += 1;
      return next;
    };
    switch (name) {
      case "--provider":
        args.provider = value();
        break;
      case "--model":
        args.model = value();
        break;
      case "--server":
        args.serverUrl = value();
        break;
      case "--cli":
        args.cliPath = value();
        break;
      case "--keep-editor-choices":
        args.keepEditorChoices = true;
        break;
      case "--no-update-check":
        args.noUpdateCheck = true;
        break;
      case "--no-devin-setup":
        args.noDevinSetup = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--version":
      case "-v":
        args.version = true;
        break;
      default:
        if (arg.startsWith("-")) process.stderr.write(`[t3-acp-adapter] ignoring unknown argument ${arg}\n`);
    }
  }
  return args;
}

function usage(): string {
  return `t3-acp-adapter ${VERSION}

An ACP agent that drives T3 Code threads. Editors such as Zed start it over stdio.

Usage: t3-acp-adapter [options]

Options:
  --provider <instanceId>  T3 provider instance for new threads (with --model)
  --model <id>             Model for new threads (with --provider)
  --server <url>           T3 server URL (default http://127.0.0.1:3773)
  --cli <path>             Path to the t3 CLI
  --keep-editor-choices    Apply the model, approval and reasoning choices the editor
                           remembers for new sessions (default: start on T3's project defaults)
  --no-update-check        Don't check GitHub at launch for a newer adapter
  --no-devin-setup         Don't set the adapter up in Devin Desktop at launch (or
                           remove that setup once Devin is uninstalled)
  -h, --help               Show this help
  -v, --version            Show the version

Environment:
  T3_ACP_ADAPTER_SERVER_URL        Same as --server
  T3_ACP_ADAPTER_CLI               Same as --cli
  T3_ACP_ADAPTER_NO_UPDATE_CHECK=1 Same as --no-update-check
  T3_ACP_ADAPTER_NO_DEVIN_SETUP=1  Same as --no-devin-setup
  T3_ACP_ADAPTER_DEBUG=1           Verbose logs on stderr
`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const noUpdateCheck = args.noUpdateCheck || process.env.T3_ACP_ADAPTER_NO_UPDATE_CHECK === "1";
  const agent = new T3AcpAgent({
    ...(args.provider === undefined ? {} : { provider: args.provider }),
    ...(args.model === undefined ? {} : { model: args.model }),
    ...(args.serverUrl === undefined ? {} : { serverUrl: args.serverUrl }),
    ...(args.cliPath === undefined ? {} : { cliPath: args.cliPath }),
    ...(args.keepEditorChoices ? { ignoreReplayedChoicesMs: 0 } : {}),
    ...(noUpdateCheck ? { updateCheck: { disabled: true } } : {}),
    ...(args.noDevinSetup || process.env.T3_ACP_ADAPTER_NO_DEVIN_SETUP === "1" ? {} : { devinSetup: {} }),
  });

  const stream = acp.ndJsonStream(
    new WritableStream<Uint8Array>({
      write(chunk) {
        process.stdout.write(chunk);
      },
    }),
    new ReadableStream<Uint8Array>({
      start(controller) {
        process.stdin.on("data", (data: Buffer) => controller.enqueue(new Uint8Array(data)));
        process.stdin.on("end", () => controller.close());
        process.stdin.on("error", (error) => controller.error(error));
      },
    }),
  );

  const connection = agent.app().connect(stream);
  const shutdown = () => {
    agent.close();
    connection.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("uncaughtException", (error) => {
    info(`uncaught exception: ${describeError(error)}`);
    process.exit(1);
  });
  process.on("unhandledRejection", (error) => {
    info(`unhandled rejection: ${describeError(error)}`);
  });

  info(`t3-acp-adapter ${VERSION} ready`);
  await connection.closed;
  // The editor closed stdin; the open T3 socket would otherwise keep the process alive.
  agent.close();
}

void main().then(() => process.exit(0), (error: unknown) => {
  process.stderr.write(`[t3-acp-adapter] fatal: ${describeError(error)}\n`);
  process.exit(1);
});
