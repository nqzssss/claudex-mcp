# Verifying Claudex Subagents

## Offline

Run the following command at the repository root with Node.js. The tests use isolated temporary state, synthetic subscriptions and the real MCP stdio interface. They do not require a sign-in or a package install.

```sh
node --test test/smoke.test.mjs
```

The checks cover both MCP handshakes, account-only status, catalog selection, workspace restrictions, concurrent retries, queue order, questions and replies, disconnects, cancellation, stale quota data and malformed responses. They also cover killed workers and servers, leftover provider processes and corrections that arrive too late, the update command, refused actions, settings mistakes and what the debug log leaves out.

Simulated DSH, OpenCode and plain-text workers check registration changes, access arguments, session continuity, incomplete replies and cancellation. The suite also runs the ACP and JSONL entries from the [example registry](../examples/harnesses.json) against an offline CLI. It checks permission refusals, session replay, model selection, streaming progress, malformed frames and cancellation.

Temporary loopback servers exercise [address registrations](harnesses.md#connect-by-ip-and-port) through the same MCP tools. The tests cover HTTP model discovery, history replay, redirect refusal, JSONL framing, ACP session loading, plain text, interrupted turns and cancellation. They need no external network or running model.

To check a local registration without starting the harness, call `status` with `{"provider":"your-cli","offline":true,"include_models":true}`. A model `refresh` can invoke a configured `models_command` or contact a registered HTTP model server.

## With your own subscriptions

Live tests consume provider allowance and leave provider-side conversation history. Use the model IDs returned by `refresh`. You can supply a single route or several. The script starts two read-only turns per route in an empty scratch directory and checks that a follow-up remembers a random identifier after reconnecting.

```sh
node scripts/check-live.mjs claude/haiku/low codex/gpt-6-luna/low agy/helium/low
```

If you restrict `roots`, set `CLAUDEX_TEST_DIR` to an existing allowed directory for the temporary workspace. The script creates its own subdirectory.

To verify live steering, run this separate opt-in check. It generates a new answer only after each provider has confirmed its model, then checks the delivery event, the single turn number and the corrected final text.

```sh
node scripts/check-steering.mjs claude/haiku/low codex/gpt-6-luna/low agy/helium/low
```

For an independent check of the actual chat host, start a new session in an empty trusted directory. Use a unique value for each host and worker pair.

> Use the Claudex Subagents run tool with the current absolute working directory, target agy/helium/low and read access. Ask the worker to reply with exactly CHECK-7631. Call wait if necessary. Return the worker’s exact reply. If you cannot call the MCP, report the error.

Confirm that a new run actually exists with `status` and the run ID. Match its confirmed model, final text and the visible host reply. An echoed string alone cannot prove delegation.

## Observed compatibility

The offline suite runs on every push to `main`, on Linux, macOS and Windows with Node.js 22 and 26. Live checks on macOS with Node.js 26.4.0, Claude Code 2.1.358, Codex CLI 0.180.0 and Antigravity CLI 1.6.4. Each host called the MCP run tool for each worker. The stored receipt and the final text returned by the host were compared for each pair.

| Host ↓ / worker → | Claude Haiku | Codex Luna | Antigravity Helium |
| --- | --- | --- | --- |
| Claude Code | Passed | Passed | Passed |
| Codex CLI | Passed | Passed | Passed |
| Antigravity CLI | Passed | Passed | Passed |

All three workers passed the question, reconnect, follow-up, file read, workspace edit and cancellation checks. Claude and Codex also delivered progress through the restricted worker tool. All three accepted a correction during an active run and returned only the corrected answer in turn one.

These observations apply to the CLI hosts and versions above. Desktop chat interfaces, real CLIs on Windows and Linux, every subscription tier and every catalog entry have not been independently verified. Host permissions can require interactive approval. A server that appears connected with no tools may need a host restart after an update.

## Interfaces to recheck after a CLI update

- [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) and [subscription usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). Model discovery uses a version-sensitive initialization response. A percentage can be missing from a rate-limit event.
- [Codex App Server](https://learn.chatgpt.com/docs/app-server). Check account reads, model pagination, thread resume, turn steering and sandbox confirmation.
- [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/), [permission rules](https://antigravity.google/docs/permissions/?tab=cli) and [model quotas](https://antigravity.google/docs/cli/commands/usage/). The model listing is tab-delimited in the tested version. Quota groups may contain disabled windows.
- [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) and [versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning). The host decides how replies appear to the user.
