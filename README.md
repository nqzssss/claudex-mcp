# Claudex Subagents

Ask Claude Code to send a review to Codex, then narrow the review while it runs. The answer comes back in the same chat. Claudex Subagents is a local MCP server that connects your coding agents through the CLIs and subscriptions you already use.

![Claude Code sends a review to Codex. You narrow the task to expired tokens, and Codex finds a boundary bug in the same run.](docs/steering.gif)

- **Steer a running task.** Send corrections to Claude Code, Codex CLI or Google Antigravity. Answer questions and continue the conversation after a turn finishes.
- **Use DSH or OpenCode v2 by name.** Installed CLIs are detected automatically. Follow-ups queue for the next turn.
- **[Add a worker](docs/harnesses.md)** in `harnesses.json`. Register another CLI or [connect by IP and port](docs/harnesses.md#connect-by-ip-and-port) to an OpenAI-compatible HTTP server, ACP, JSONL or plain TCP worker.
- **Check quotas without a model call.** Codex and Antigravity report account usage. Claude shows its last reported value or `unknown`.

Already installed? [Update in place](#update-an-existing-installation) to keep your registrations and history.

## Let your agent set it up

Paste this into your coding agent.

```text
Set up https://github.com/nqzssss/claudex-subagents in my installed MCP hosts.
Check existing registrations and their launcher paths first. Reuse an existing
checkout and its settings. Otherwise clone into a permanent folder and follow
“Manual setup” in the README. Avoid duplicate registrations and ask before
replacing one. Check status and tell me which apps need a login or restart.
```

## Manual setup

### 1. Check requirements

Install Git and Node.js 22 or newer. You need one MCP host and at least one signed-in worker CLI or [worker server](docs/harnesses.md#connect-by-ip-and-port). The MCP server runs over stdio with no package installation, build step or API key configuration.

| Worker | Check sign-in | Tested CLI version |
| --- | --- | --- |
| Claude Code | `claude auth status` | 2.1.358 |
| Codex CLI | `codex login status` should report ChatGPT | 0.180.0 |
| Google Antigravity | `agy models` | 1.6.4 |

For [DeepSeek Harness or OpenCode v2](docs/reference.md#harness-workers), install the CLI and sign in through it. If a run reports an unknown option, check the CLI version.

### 2. Clone the repository

Choose a permanent location. Your hosts will use the absolute path to this checkout.

```sh
git clone https://github.com/nqzssss/claudex-subagents.git
cd claudex-subagents
```

### 3. Register the server

Register it in each app you want to delegate **from**. On macOS or Linux, run the matching commands from the cloned folder.

```sh
claude mcp add --scope user claudex-subagents -- "$(command -v node)" "$PWD/bin/claudex-subagents.mjs"
codex mcp add claudex-subagents -- "$(command -v node)" "$PWD/bin/claudex-subagents.mjs"
agy mcp add claudex-subagents "$(command -v node)" "$PWD/bin/claudex-subagents.mjs"
```

For hosts that use `mcpServers`, merge this entry into your configuration. Replace both paths with absolute paths on your machine. Run `node -p "process.execPath"` to find Node.js.

```json
{
  "mcpServers": {
    "claudex-subagents": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/claudex-subagents/bin/claudex-subagents.mjs"]
    }
  }
}
```

### 4. Restart the host and verify

> Use Claudex Subagents to show my providers and quotas with `status`.

This checks account metadata without calling a model. If the connection breaks after a Node.js upgrade, verify the path to Node in the registration.

## Use it

> Use Claudex Subagents to have Claude Opus at high effort review the current diff. Wait for it and show me the answer verbatim.

> Tell that worker to skip the tests and focus on the migration.

> Refresh the Claudex Subagents model list and show me the available targets.

Name Claudex Subagents or the worker you want. Asking for just “a subagent” uses your app’s built-in subagents.

Use `dsh` or `opencode` for the default model. Claude Code, Codex and Antigravity use `provider/model[/effort]`, for example `claude/opus/high`, `codex/gpt-6-luna/low` or `agy/helium/low`. Some models require an explicit effort.

| Tool | What it does |
| --- | --- |
| `run` | Starts a task in a folder |
| `wait` | Returns progress, questions and the answer |
| `message` | Corrects a running worker, answers its question or continues a finished run |
| `status` | Shows quotas and active runs, or one stored result |
| `refresh` | Updates the model list and quotas |
| `cancel` | Stops a run |

Runs continue if the host disconnects. Use `status` with the run ID to retrieve the answer later. See the [tool reference](docs/reference.md) for arguments, flags and message handling.

## Settings and permissions

- **Access defaults to read.** Request `workspace` for edits. Each harness enforces its own permissions and can send project content to its provider. Review [security and privacy](SECURITY.md) before enabling workers. Use IP workers only over trusted connections.
- **Accounts and quotas.** A harness can use paid models under its own billing settings. Quota notices appear at 50% and 25% remaining when the provider reports percentages.
- **Antigravity** can read files by name but cannot list or search folders. Give it the paths it needs.
- **Configuration** lives in `~/.claudex` by default. Set `CLAUDEX_HOME` to choose another folder. Use [`providers.json`](docs/reference.md#configuration) for allowed folders, aliases, CLI paths and notices. Use [`harnesses.json`](examples/harnesses.json) for additional workers.
- **Troubleshooting.** Ask for `status` with the run ID to see the error, session ID and run folder. See [debugging](docs/reference.md#debugging) and [tested host and worker combinations](docs/verification.md#observed-compatibility).

## Update an existing installation

Keep the existing folder, registration name and settings. If your checkout still points at the previous official GitHub repository, update its remote first. Keep your own remote if you use a fork.

```sh
git remote set-url origin https://github.com/nqzssss/claudex-subagents.git
```

If `bin/claudex-subagents.mjs` is missing, run `git pull --ff-only` once from a clean checkout on `main`, then restart your hosts. [Previous launchers](CHANGELOG.md#unreleased) still work. For subsequent updates, run this from the checkout.

```sh
node bin/claudex-subagents.mjs --update
```

The updater preserves settings and stored runs. It stops if tracked files have local changes. Restart your hosts after updating.

## Remove

Run the matching commands for the hosts you registered. If you kept an older registration name, use that name instead.

```sh
claude mcp remove --scope user claudex-subagents
codex mcp remove claudex-subagents
agy mcp remove claudex-subagents
```

You can then delete the cloned folder. Settings and saved runs remain in `~/.claudex` or your custom `CLAUDEX_HOME`.

## License

[MIT](LICENSE). This is an independent project. The provider CLIs, trademarks and usage terms belong to their owners.
