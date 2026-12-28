# Claudex MCP

Let your coding agent hand work to **Claude Code, Codex or Google Antigravity**, using the subscriptions you already have. Pick a model and effort, correct the worker while it runs, and get its answer back in the same chat.

It is a local stdio MCP server for any host that supports MCP. It runs your installed CLIs, needs no API keys and has no dependencies, build step or background service.

## Let your agent set it up

Paste this into your coding agent:

```text
Set up https://github.com/nqzssss/claudex-mcp on this machine. Clone it to a permanent folder and
follow "Manual setup" in its README for every supported CLI I have installed. Ask me before replacing
an existing claudex entry, then tell me what still needs a sign-in or a restart.
```

## Manual setup

**1. Check the requirements.** You need Node.js 22 or newer and at least one of these CLIs, signed in with your subscription:

| CLI | Command | Check the sign-in | Tested version |
| --- | --- | --- | --- |
| Claude Code | `claude` | `claude auth status` | 2.1.358 |
| Codex | `codex` | `codex login status` (must say ChatGPT) | 0.180.0 |
| Antigravity | `agy` | `agy models` | 1.6.4 |

An older CLI may lack options that Claudex needs, so update it if a run reports an unknown option.

**2. Clone the repo** to a folder that will stay there.

```sh
git clone https://github.com/nqzssss/claudex-mcp.git
cd claudex-mcp
```

**3. Register it** in each app you want to delegate *from*. Run these in the cloned folder:

```sh
claude mcp add --scope user claudex -- "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
codex mcp add claudex -- "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
agy mcp add claudex "$(command -v node)" "$PWD/bin/claudex-mcp.mjs"
```

For any other MCP host, add this to its configuration with your own absolute paths:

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

**4. Restart the app** and ask: *"Use Claudex status to show my providers and quotas."* This does not use a model.

If the server stops connecting after a Node.js upgrade, the path to Node has probably changed, which is common with nvm. Remove the entry and register it again.

## Use it

Ask in plain language:

> Use Claudex to have Claude Opus at high effort review the current diff. Wait for it and show me the answer verbatim.

> Refresh Claudex and list the models I can use.

> Tell that worker to skip the tests and focus on the migration.

Name Claudex or the model you want. Asking for just "a subagent" still uses the subagents built into your app.

A target is `provider/model/effort`, for example `claude/opus/high`, `codex/gpt-6-luna/low` or `agy/helium/low`. The effort is optional unless a model exists only as separate effort variants. Available models come from your own account.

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

- **Workers are read-only by default.** Ask for `workspace` access to allow edits. Workers run as your user and send project content to their provider, so read [Security and privacy](SECURITY.md) first.
- **Delegated work uses your subscription allowance.** Checking models and quotas does not.
- **Antigravity workers can read files but not list or search folders.** Name the files they need, or use Claude Code or Codex to explore a project.
- **Quota notices** appear at 50% and 25% remaining. Claude Code does not always report a percentage, and Claudex then shows it as unknown.
- **Settings** are in `~/.claudex/providers.json`: allowed folders, model aliases, CLI paths and notice levels. See [configuration](docs/reference.md#configuration).
- **If something goes wrong,** ask for the Claudex `status` of that run. It returns the error, the provider's session ID and the run folder. See [debugging](docs/reference.md#debugging).
- **Tested on macOS** with the three CLIs as hosts and as workers. On Windows and Linux only the automated tests with simulated CLIs have run. Real CLIs there, and desktop apps, are [not verified yet](docs/verification.md#observed-compatibility).

## Update or remove

Run this in the cloned folder, then restart your apps. It keeps your settings and stops if you have changed the code. The [changelog](CHANGELOG.md) lists what is new.

```sh
node bin/claudex-mcp.mjs --update
```

To remove it, unregister it, then delete the cloned folder. Settings and stored runs are in `~/.claudex`.

```sh
claude mcp remove --scope user claudex
codex mcp remove claudex
agy mcp remove claudex
```

## License

[MIT](LICENSE). This is an independent project. The provider CLIs, trademarks and usage terms belong to their owners.
