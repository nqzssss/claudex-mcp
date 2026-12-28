# Claudex MCP

Delegate work to **Claude Code, Codex or Google Antigravity** from any coding harness that supports local stdio MCP. Choose a model and reasoning effort, steer the worker, and get its answer back in the conversation where you started.

Claudex uses the coding CLIs and subscriptions you already have. It runs locally on Node.js with no package installation, build step, proxy or always-on daemon.

```text
Your coding harness
        │ stdio MCP
     Claudex
        ├── Claude Code     claude/opus5-6/xhigh
        ├── Codex           codex/gpt-6-luna/low
        └── Antigravity     agy/helium/low
```

These are example routes. Available models and effort levels depend on your account and CLI versions.

## Let your coding agent set it up

Paste this into an agent that can run local commands. It sets up every installed, supported CLI and checks existing subscription sign-ins without sending a task to a model.

```text
Set up Claudex MCP from https://github.com/nqzssss/claudex-mcp on this machine.
Reuse an existing checkout of that repo or clone it into a stable location.
Read its README and SECURITY.md. Check for Node.js 22+ and find every installed
Claude Code (claude), Codex (codex) and Antigravity (agy) CLI. Use my existing
subscription logins. Never copy credentials, add API keys or change billing.

For each installed CLI, inspect its current MCP registration and use the README
commands to register claudex at user scope over stdio with absolute paths to
Node and bin/claudex-mcp.mjs. Skip an identical entry. Preserve unrelated
settings and ask before replacing a conflicting entry. Keep my provider pins,
disabled providers, workspace limits and permissions. If a host cannot find
a CLI on PATH, set only its executable path in my Claudex providers.json.

Verify each registration. Connect to the server, list its six tools and call
refresh with scope "all", then status. If the current chat has not reloaded
the tools yet, use the local check below. Do not start a worker or use a
model prompt for verification. Report each host and subscription separately,
with model counts, any missing sign-ins and which hosts need a restart.
Mark unknown quota values as unknown. Leave working providers usable even
if another is missing or signed out.
```

From the checkout, this check uses the same stdio protocol as the host. It checks the server independently of host registration.

```sh
node --input-type=module -e '
  import { connect } from "./test/client.mjs";
  const client = await connect();
  try {
    console.log((await client.rpc("tools/list", {})).tools.map(t => t.name));
    await client.tool("refresh", { scope: "all" });
    console.log((await client.call("status")).content[0].text);
  } finally { await client.close(); }
'
```

## Get started

Use Node.js 22 or newer and at least one signed-in provider CLI on your PATH. Start the provider normally to sign in with its subscription. For Codex use ChatGPT sign-in. You can install the others later.

```sh
git clone https://github.com/nqzssss/claudex-mcp.git
cd claudex-mcp
node bin/claudex-mcp.mjs --help
```

Run the line for each **host** you want to use from the checkout. The examples below use a POSIX shell.

```sh
claude mcp add --scope user --transport stdio claudex -- "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
codex mcp add claudex -- "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
agy mcp add claudex "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
```

For another host, add a stdio entry to its MCP configuration. Replace both example paths with absolute paths on your machine. The Node path matters for GUI hosts that have a different PATH.

```json
{
  "mcpServers": {
    "claudex": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/claudex-mcp/bin/claudex-mcp.mjs"]
    }
  }
}
```

Restart or reconnect the host. Try these prompts in order.

> Use Claudex refresh to list the providers and models I can use.

> Use Claudex status to show the remaining quotas and their reset times.

> Ask Claudex to delegate a read-only review of the current diff to Claude Opus at high effort. Wait for the worker and relay its answer verbatim.

The first two operations request metadata. Delegation uses your provider allowance. The agent runs with your local privileges and can send project context to its provider. Read [Security and privacy](SECURITY.md) before granting access to a workspace.

## The six tools

| Tool | Purpose |
| --- | --- |
| `run` | Start a task. Choose `target`, absolute `cwd`, `prompt` and optional flags. |
| `wait` | Receive events or the answer from one run or a batch of up to 32. |
| `message` | Send a correction, answer a question or resume a completed conversation. |
| `status` | Show subscriptions, quotas and active runs. Pass `run_id` for one stored result. |
| `refresh` | Rediscover models or refresh account metadata for one or all providers. |
| `cancel` | Interrupt a run. Repeating the request is safe. |

### Send a task

Example arguments for `run` in a trusted checkout.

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

Use `provider/model[/effort]`. A moving alias such as `claude/opus/high` follows the provider. A versioned route such as `claude/opus5-6/xhigh` selects that version. Full native IDs also work. Choose an effort for families that expose several model variants. Ambiguous selections and unsupported flags return an error.

| Worker | Additional flags | Input while busy |
| --- | --- | --- |
| Claude Code | `max_turns` from 1 to 100 | Live input with Claude message replay |
| Codex | `web_search` set to `disabled`, `cached` or `live` | Live input via `turn/steer` |
| Antigravity | `timeout_seconds` from 1 to 3600 | Live input via ACP `session/prompt` |

`access` defaults to `read`. Request `workspace` explicitly to allow edits. Provider controls differ. See [the access table](SECURITY.md#worker-access). Each worker turn has a one-hour time limit. `wait_seconds` only controls how long the MCP call stays open, from zero to 30 seconds.

### Steer a running worker

Start with `wait_seconds` set to zero to get a run ID immediately. Send a correction with `message` while the worker is running. The same call works for every provider.

```json
{
  "run_id": "94ee63468b454250936ef19e6b23cef1",
  "message_id": "narrow-review-1",
  "text": "Focus on the migration only. Skip the rest of the review."
}
```

Replace the example ID with the one from `run`. The initial receipt says `queued` during startup or `steering` while the worker is active. Call `wait` from the receipt's cursor. A `delivered` event identifies the message by ID. Keep waiting for the answer.

The provider can finish a tool call before applying a correction. Steering cannot undo work already performed. If completion wins the race, Claudex continues the saved session and labels the follow-up as a new turn.

### Handle replies

1. Save the returned `run_id` and `cursor`. Retry a lost start with the same unique `idempotency_key` and arguments. Use a new key for a new job.
2. While the status is `running`, call `wait` with `run_id` and `after` set to the last cursor. For parallel runs use `run_ids` and a `cursors` object keyed by run ID. Remove finished runs from the batch.
3. For `question`, call `message` with `run_id`, `text`, and the returned `reply_to` number. For a regular message or follow-up omit `reply_to`. Supply a unique `message_id` for retry protection. Continue waiting from the returned cursor.
4. On `done`, relay the first text block verbatim. Keep the receipt and quota notices separate. A disconnected host can reconnect and fetch the result using `status` with the run ID. Use `cancel` to stop the job explicitly.

The host controls how tool results become visible chat replies. Claudex returns the answer as text and structured data and supplies relay instructions. It cannot wake every idle chat. For hosts that ignore MCP server instructions, add this line to the host's own instructions.

> For Claudex tasks, wait on the same run ID until completion. Resolve worker questions in this chat. Relay the final text once, verbatim, and show quota notices separately.

## Quotas without a model prompt

`status` reads Codex account metadata and runs `agy usage --json` for Antigravity. Neither operation creates a conversation. Claude Code reports rate-limit events during work and can omit the percentage. Claudex shows the last observed value or **unknown**. It never uses token counts to guess your subscription balance.

- Use `{"offline":true}` for a local snapshot with no provider launches. If the Codex cache is empty, the offline reader can show historical windows from recent local rollout tails, marked unverified.
- Use `{"provider":"codex"}` to query just one account. Include `"include_models":true` for model details. Run `refresh` with `scope` set to `models`, `quota` or `all` to refresh explicitly.
- Readings older than five minutes are marked stale. Expired windows show an unknown balance until the provider reports again.
- Alerts default to **50% and 25% remaining**. Each window emits a notice once per threshold on a relevant result. A jump across both thresholds emits only the more urgent notice. Notices are separate text blocks and structured `notices`.
- Optionally feed your existing [Claude status line](https://code.claude.com/docs/en/statusline) JSON to `node /absolute/path/to/claudex-mcp/bin/claudex-mcp.mjs --statusline` on stdin. The command records rate-limit fields and prints nothing. Keep your existing formatter for display.

## Configuration

Claudex creates `~/.claudex/providers.json` on first use. Set an absolute `CLAUDEX_HOME` in the host to isolate state. All fields below are optional. Replace the example paths before using them.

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
  "retention_days": 14
}
```

Use `claude/review/high` for that pin. Set `enabled` to false to disable a provider, or `thresholds` to an empty array to silence its notices. A configured executable is trusted code. Keep configuration out of project files.

The model catalog refreshes on first use, executable change, expiry or an unknown selection. A failed refresh preserves the last good catalog. Follow-ups keep the original workspace, provider, model, effort and access. A missing session or rejected selection surfaces an error.

## Verification and removal

Run `node --test test/smoke.test.mjs` for offline checks using local fixtures. See [verification](docs/verification.md) for a live test and the compatibility matrix.

To remove the integration, unregister it in each configured host, then remove the checkout if desired. Stored runs live separately under `CLAUDEX_HOME`. Cancel running workers before removing the server.

```sh
claude mcp remove --scope user claudex
codex mcp remove claudex
agy mcp remove claudex
```

## License

[MIT](LICENSE). Independent project. Provider CLIs, trademarks, accounts and usage terms belong to their respective owners.
