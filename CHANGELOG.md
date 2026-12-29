# Changelog

Restart your apps after every update.

## Unreleased

- The project is now **Claudex Subagents**. New installations use `bin/claudex-subagents.mjs`. The earlier `bin/claudex-mcp.mjs` and `bin/promptskiff-mcp.mjs` launchers still work. [Update an existing checkout](README.md#update-an-existing-installation) to keep your registrations, settings and history.

- [Connect a worker by IP and port](docs/harnesses.md#connect-by-ip-and-port). Set `address` in `harnesses.json` for an OpenAI-compatible HTTP server, or choose JSONL, ACP or plain text over TCP. Use a trusted network because these connections send plaintext.

- [Add ACP and JSONL workers in `harnesses.json`](docs/harnesses.md). The [example file](examples/harnesses.json) shows how to launch a CLI, read its answers and continue a session. Compatible workers can report progress, list models and select reasoning effort. Existing plain-text entries still work.

- Use installed DSH and OpenCode v2 workers by name with the existing tools and the harness's own login. Follow-ups resume the same session after each turn. The optional `harnesses.json` configures model choices, disables workers and registers other CLIs.

## 1.1.0

**Added**

- `--update` updates the checkout and keeps your settings. It stops if you have local changes.
- `--version` prints the installed version.
- `status` with a run ID returns the provider's session ID and the run folder.
- `"debug": true` in `providers.json` records what each worker sends and receives.

**Changed**

- Claudex tells the host that a plain request for a "subagent" means the app's own subagents.

**Fixed**

- A prompt cut short by a killed server is refused instead of run.
- Crashed runs close, refuse messages and are cleaned up.
- A refused action no longer ends an Antigravity run. The worker continues and explains.
- Codex installed through npm starts under desktop apps that do not have Node on their PATH.
- A mistake in `providers.json` is reported by the tools and no longer stops the server from starting.
- Cancelling during a correction no longer reports it as delivered.
- Cancelling `run` before the worker starts no longer launches it.
- Provider CLIs no longer receive the run token, and `CODEX_API_KEY` is ignored like other API keys.
- A Codex crash reports the CLI's own error.
- Quota notices fire again after a reset without a reset time.
- On Windows, a run no longer fails when two processes use the same state file at once.
- A leftover or lingering provider process no longer blocks the answer or cancellation.
- A correction that arrives as a Codex turn ends runs as the next turn, and the first answer is kept.
- A corrected Antigravity answer no longer contains text from before the correction.
- The requested effort wins over an exported `CLAUDE_CODE_EFFORT_LEVEL`.
- Workers no longer inherit the Claude Code host's session and messaging variables.
- A quota problem no longer refuses a run, fails it or hides its ID.
- A missing folder in `roots` no longer blocks every run.
- Usage above 100% shows as 0% remaining.

## 1.0.0

First version.
