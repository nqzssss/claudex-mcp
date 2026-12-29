# PromptSkiff MCP

**Let your coding agents work together using the subscriptions you already pay for.**

Ask Claude Code to send a review to Codex CLI, or have Google Antigravity ask Claude for a second opinion. Pick a model and effort, redirect the worker while it runs, and get the answer back in the same chat.

![Example in Claude Code. Codex starts a review of auth.ts, receives a correction to focus on expired tokens and reports a boundary bug in the same run.](docs/steering.gif)

- **Steer Claude Code, Codex and Antigravity live.** Send a correction or answer a worker’s question. If the turn has already ended, your message continues the same session.
- **Use DSH or OpenCode v2 by name.** PromptSkiff detects installed CLIs automatically. Ask it to send a task to `dsh` or `opencode`. Follow-ups continue the same session after the current turn.
- **[Add another CLI](docs/harnesses.md)** by editing `harnesses.json`. Choose ACP, JSON Lines (JSONL) or plain text. Start with the [example file](examples/harnesses.json).
- **[Connect by IP and port](docs/harnesses.md#connect-by-ip-and-port)** with `"address": "127.0.0.1:1234"` for an OpenAI-compatible server. JSONL, ACP and plain text workers can also use TCP. Use a trusted connection.
- **Check quotas without a model call or new chat.** Codex and Antigravity report account usage directly. Claude shows its last reported value or `unknown`.
- **Run locally with Node.js.** One stdio MCP server uses your signed-in CLIs. No API keys, package dependencies, build step or background service.

[All nine host and worker combinations passed on macOS](docs/verification.md#observed-compatibility), including delegation in both directions. Other MCP hosts can connect over stdio.

## Let your agent set it up

Paste this into your coding agent:

```text
Set up https://github.com/nqzssss/promptskiff-mcp for every supported CLI installed here.
Check for existing PromptSkiff or Claudex registrations first. Reuse an existing checkout
or clone to a permanent folder. Follow "Manual setup" in the README. Avoid duplicate
entries and ask before replacing one. Check status and tell me what needs login or restart.
```

Already using Claudex? Keep your existing registration and checkout. Run `node bin/claudex-mcp.mjs --update` there and restart your apps. The old launcher, `~/.claudex` settings and run history still work. Use `claudex` when referring to the old registration by name.

## Manual setup

**1. Check the requirements.** You need Node.js 22 or newer and a signed-in CLI or a [worker server](docs/harnesses.md#connect-by-ip-and-port). For [DeepSeek Harness or OpenCode v2](docs/reference.md#harness-workers), install the CLI and sign in. No PromptSkiff worker configuration is needed. For the three live-steering CLIs, check the sign-in below.

| CLI | Command | Check the sign-in | Tested version |
| --- | --- | --- | --- |
| Claude Code | `claude` | `claude auth status` | 2.1.358 |
| Codex | `codex` | `codex login status` (must say ChatGPT) | 0.180.0 |
| Antigravity | `agy` | `agy models` | 1.6.4 |

An older CLI may lack options that PromptSkiff needs, so update it if a run reports an unknown option.

**2. Clone the repo** to a folder that will stay there.

```sh
git clone https://github.com/nqzssss/promptskiff-mcp.git
cd promptskiff-mcp
```

**3. Register it** in each app you want to delegate *from*. Run these in the cloned folder:

```sh
claude mcp add --scope user promptskiff -- "$(command -v node)" "$PWD/bin/promptskiff-mcp.mjs"
codex mcp add promptskiff -- "$(command -v node)" "$PWD/bin/promptskiff-mcp.mjs"
agy mcp add promptskiff "$(command -v node)" "$PWD/bin/promptskiff-mcp.mjs"
```

For any other MCP host, add this to its configuration with your own absolute paths:

```json
{
  "mcpServers": {
    "promptskiff": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/promptskiff-mcp/bin/promptskiff-mcp.mjs"]
    }
  }
}
```

**4. Restart the app** and ask: *"Use PromptSkiff status to show my providers and quotas."* This does not use a model.

If the server stops connecting after a Node.js upgrade, the path to Node has probably changed, which is common with nvm. Remove the entry and register it again.

## Use it

Ask in plain language:

> Use PromptSkiff to have Claude Opus at high effort review the current diff. Wait for it and show me the answer verbatim.

> Refresh PromptSkiff and list the models I can use.

> Tell that worker to skip the tests and focus on the migration.

Name PromptSkiff or the model you want. Asking for just "a subagent" still uses the subagents built into your app.

Use `dsh` or `opencode` for the default model. Claude Code, Codex and Antigravity use `provider/model/effort`, for example `claude/opus/high`, `codex/gpt-6-luna/low` or `agy/helium/low`. The effort is optional unless a model exists only as separate effort variants.

| Tool | What it does |
| --- | --- |
| `run` | Starts a task in a folder |
| `wait` | Returns progress, questions and the answer |
| `message` | Corrects a running worker, answers its question or continues a finished run |
| `status` | Shows quotas and active runs, or one stored result |
| `refresh` | Updates the model list and quotas |
| `cancel` | Stops a run |

Runs continue if the host disconnects, and `status` can fetch the result later. See the [reference](docs/reference.md) for arguments, flags and the message flow.

## Good to know

- **Workers request read access by default.** Ask for `workspace` access to allow edits. Each harness enforces its own permissions. Workers run as your user and send project content to their provider, so read [Security and privacy](SECURITY.md) first.
- **Check the selected account.** Registered harnesses control billing and can use paid models. Checking their registration launches no model.
- **Antigravity workers can read files but not list or search folders.** Name the files they need, or use Claude Code or Codex to explore a project.
- **Quota notices** appear at 50% and 25% remaining. Claude Code does not always report a percentage, and PromptSkiff then shows it as unknown.
- **Settings** are in `~/.claudex/providers.json`: allowed folders, model aliases, CLI paths and notice levels. See [configuration](docs/reference.md#configuration).
- **If something goes wrong,** ask for the PromptSkiff `status` of that run. It returns the error, the provider's session ID and the run folder. See [debugging](docs/reference.md#debugging).
- **Tested on macOS** with the three CLIs as hosts and as workers. On Windows and Linux only the automated tests with simulated CLIs have run. Real CLIs there, and desktop apps, are [not verified yet](docs/verification.md#observed-compatibility).

## Update or remove

Run this in the cloned folder, then restart your apps. It keeps your settings and stops if you have changed the code. The [changelog](CHANGELOG.md) lists what is new.

```sh
node bin/promptskiff-mcp.mjs --update
```

To remove it, unregister it, then delete the cloned folder. Settings and stored runs are in `~/.claudex`.

```sh
claude mcp remove --scope user promptskiff
codex mcp remove promptskiff
agy mcp remove promptskiff
```

## License

[MIT](LICENSE). This is an independent project. The provider CLIs, trademarks and usage terms belong to their owners.
