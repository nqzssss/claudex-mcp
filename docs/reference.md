# Reference

Details for harness authors and anyone calling the tools directly. For setup, see the [README](../README.md).

## Start a task

Example arguments for `run`:

```json
{
  "target": "claude/opus5-6/xhigh",
  "cwd": "/absolute/path/to/project",
  "prompt": "Read the release notes and identify any missing migration steps.",
  "access": "read",
  "flags": { "max_turns": 8 },
  "wait_seconds": 15,
  "idempotency_key": "release-review-042"
}
```

- **`target`** is `provider/model[/effort]`. An alias such as `claude/opus/high` follows the provider's current model. A versioned route such as `claude/opus5-6/xhigh` selects that version. Full native IDs also work. Ambiguous selections return an error.
- **`access`** is `read` by default. `workspace` allows edits. Controls differ by provider, see [the access table](../SECURITY.md#worker-access).
- **`wait_seconds`** limits how long the call stays open, from 0 to 30. It does not limit the worker. Each worker turn can take up to one hour.
- **`idempotency_key`** makes a retry return the same run. Use a new key for a new job.

| Worker | Flag | Input while busy |
| --- | --- | --- |
| Claude Code | `max_turns` from 1 to 100 | Live input with message replay |
| Codex | `web_search` as `disabled`, `cached` or `live` | `turn/steer` |
| Antigravity | `timeout_seconds` from 1 to 3600 | ACP `session/prompt` |

Antigravity workers can read files by name but cannot list or search folders. Put the file paths they need in the prompt.

## Follow a run

1. Save the returned `run_id` and `cursor`.
2. While the status is `running`, call `wait` with `run_id` and `after` set to the last cursor. For up to 32 parallel runs, use `run_ids` and a `cursors` object keyed by run ID. Remove finished runs from the batch.
3. On `question`, call `message` with `run_id`, `text` and the returned `reply_to` number. Then keep waiting.
4. If a run stops with the status `message`, the worker needs a reply that is not a direct question. Answer with `message` without `reply_to`, then keep waiting.
5. On `done`, relay the first text block verbatim. Receipts and quota notices are separate blocks.

Cancelling the `run` call before it returns stops a run that has not started yet. After that, use `cancel`.

After a disconnect, `status` with the run ID returns the stored result. A run whose worker was killed reports an error and accepts no more messages.

## Correct a running worker

Call `message` without `reply_to`:

```json
{
  "run_id": "94ee63468b454250936ef19e6b23cef1",
  "message_id": "narrow-review-1",
  "text": "Focus on the migration only. Skip the rest of the review."
}
```

The receipt says `queued` during startup or `steering` while the worker is active. A `delivered` event confirms that message ID. Reuse a `message_id` only to retry the same message.

The provider can finish a tool call first, and a correction cannot undo completed work. If the turn ends before the correction arrives, PromptSkiff continues the same session with it as a new turn.

## Hosts that ignore MCP instructions

PromptSkiff tells the host how to relay answers, but the host decides what appears in the chat. If yours ignores that, add this to its own instructions:

> For PromptSkiff tasks, wait on the same run ID until completion. Resolve worker questions in this chat. Relay the final text once, verbatim, and show quota notices separately.

## Quotas

`status` reads Codex account metadata and runs `agy usage --json` for Antigravity. Neither creates a conversation. Claude Code reports rate limits only during work and can omit the percentage. PromptSkiff shows the last reported value or **unknown**, and never estimates from token counts.

- `{"offline":true}` reads only local data. If there is no Codex reading yet, it can show older values from recent local session logs, marked unverified.
- `{"provider":"codex"}` checks one account. `"include_models":true` adds model details.
- Readings older than five minutes are marked stale. An expired window is unknown until the provider reports again.
- Each notice level fires once per quota window. A jump past several levels shows only the most urgent one.
- To record Claude's percentages, pipe your [status line](https://code.claude.com/docs/en/statusline) JSON to `node /absolute/path/to/promptskiff-mcp/bin/promptskiff-mcp.mjs --statusline`. It prints nothing on success, so keep your existing formatter.

## Configuration

PromptSkiff creates `~/.claudex/providers.json` on first use. Set an absolute `CLAUDEX_HOME` in the host to use another folder. Every field is optional:

```json
{
  "providers": {
    "claude": { "aliases": { "review": "claude-opus-5-6" } },
    "codex": { "thresholds": [30, 10] },
    "agy": { "path": "/absolute/path/to/agy", "enabled": true }
  },
  "roots": ["/absolute/path/to/trusted-projects"],
  "thresholds": [50, 25],
  "model_ttl_seconds": 21600,
  "retention_days": 14,
  "debug": false
}
```

- **`aliases`** pin a name to a model, here `claude/review/high`.
- **`path`** sets a CLI that is not on the host's PATH. It is trusted code, so keep this file out of project folders.
- **`enabled: false`** turns a provider off.
- **`roots`** limits the folders workers can start in. A root that does not exist permits nothing.
- **`thresholds`** sets the notice levels. An empty array turns notices off.
- **`debug: true`** records each run in detail. See [debugging](#debugging).

The model list refreshes on first use, after a CLI update, on expiry and for an unknown model. A failed refresh keeps the last good list. Follow-ups keep the original folder, model, effort and access.

## Debugging

Nothing runs in the background. Each app starts its own server when it connects and ends it when it closes. Each run is a separate process that ends with its answer.

Start with `status` and the run ID. It returns the state, the error, the confirmed model, the events, `session_id` and `folder`. The folder is `~/.claudex/runs/<run_id>` and holds:

| File | Contents |
| --- | --- |
| `manifest.json` | State, model, provider session, error |
| `events.jsonl` | Timeline of messages, questions and answers |
| `turn-N.json` | The answer of each turn |
| `debug.log` | Only with `debug` on, see below |

**What the worker read and ran** is in the provider's own transcript. Search for the session ID in:

| Worker | Folder |
| --- | --- |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions` |
| Antigravity | `~/.gemini/antigravity-cli/conversations` |

**To see the full exchange,** set `"debug": true` in `~/.claudex/providers.json`. It applies to the next run or follow-up, without a restart. `debug.log` then records the CLI command, every message sent and received including tool calls, error output and the exit code. Follow it live with `tail -f`.

The log contains your prompts and any file content the worker read. Run tokens, account details and your Codex configuration are left out. It stops at 20 MB and is deleted with the run. Turn it off when you are done, and check it before sharing it.

**If the server does not connect,** run its command from your MCP configuration in a terminal with `--version` added. It should print the version. Then run it without `--version`: it should wait silently, and any startup error appears there. Stop it with Ctrl+C. To test it without your app, run `node --test test/smoke.test.mjs` in the cloned folder.

**If every tool call reports `Cannot read providers.json`,** the file has a JSON mistake, such as a missing comma.
