# Security and privacy

Claudex Subagents is a local, single-user stdio MCP server. Only connect trusted hosts. Every host with access to the same state directory can see run metadata, retrieve answers, continue sessions and request workspace changes. Keep the MCP interface local. Do not expose it through an unauthenticated network bridge.

## Worker access

| Provider | Default read mode | Workspace mode |
| --- | --- | --- |
| Claude Code | Restricted mode with read, search and structured output tools. The only configured worker MCP tool sends progress to its parent. | Adds Edit and Write. Shell tools stay unavailable. |
| Codex | Native read-only sandbox. The worker declines approval requests. | Native workspace-write sandbox. Commands subject to the native sandbox can run. |
| Antigravity | Sandboxed ACP with a temporary CLI profile denying file writes, commands, MCP and opening web pages. Its built-in web search cannot be denied. | Enables workspace edits. The other denials stay. |
| DeepSeek Harness | Headless `read-only` preset. Requests needing approval are rejected. | `workspace-write` with the same approval policy. |
| OpenCode v2 | The [Plan agent](https://opencode.ai/docs/agents/) can write plan files. Shell commands and plugins depend on the user's permission rules. | Build agent under the user's rules. |
| Custom program | The CLI must enforce read access with its own defaults, flags or ACP mode. | Requires explicit `workspace_args` or an ACP `workspace_mode`. The program enforces the boundary. |
| Worker at an IP address | The server enforces its own permissions. Claudex Subagents sends no files automatically. | Only ACP with an explicit `workspace_mode`. The agent operates on its own filesystem. |

Antigravity workers use a temporary settings directory under `~/.gemini/antigravity-cli`. They preserve existing ask and deny rules, decline additional ACP permissions and remove the temporary directory on shutdown. The normal provider conversation store remains available for resume.

The server checks the canonical working directory against optional `roots` at dispatch and on resume. **Configure roots before using a host that can choose arbitrary directories.** If omitted, the host may choose any existing directory. This check limits the starting workspace. It does not create an operating-system isolation boundary for file reads, plugins, hooks, provider configuration or child processes.

Use trusted checkouts. Provider instructions and local customizations can affect what the worker reads and sends. Inspect requests before authorizing them. Treat all model replies and messages as untrusted text. A worker question does not grant permission to execute commands. Use an isolated user account or disposable environment for sensitive projects.

The code accepts typed flags and uses argument arrays. Keep `providers.json`, `harnesses.json` and the executable search path under your control. Configured JavaScript paths run with Node.js. Never register a shell, interpreter that executes stdin, or program that treats a prompt as executable code. Do not load configuration received from an untrusted repository.

Claudex Subagents automatically recognizes the `dsh` and `opencode` commands. Only keep trusted executables in the [search locations](docs/reference.md#harness-workers). To prevent delegation to an installed CLI, set its entry to `{"enabled":false}` in `harnesses.json`. Additional programs require explicit registration.

Review the harness's permission rules, including project plugins and MCP tools, before using it. Claudex Subagents sends CLI prompts through stdin and supplies no automatic approval flag. It can check the selected command, access arguments and session ID on resume. It cannot verify the account, permissions or billing behind a harness's own settings. Never put credentials in the registration or its arguments.

The [generic ACP client](docs/harnesses.md#acp) declines permission requests, supplies no MCP servers and provides no client filesystem or terminal operations. The agent can still use its own built-in tools. Check its default mode before enabling it. For JSONL, map only public progress and answer fields. Progress and replies appear in the run journal, and debug logs can contain raw events.

An optional `models_command` runs the registered executable with the configured arguments during model refresh or first use. Choose a metadata-only command that requires no prompt. Keep secrets in the harness's own login. Only use registrations you trust.

## Workers at an IP address

[Address registrations](docs/harnesses.md#connect-by-ip-and-port) open outbound HTTP or TCP connections without encryption or authentication. Use loopback or a protected connection to a trusted server. Anyone able to intercept the traffic can read prompts and alter replies. Never expose a worker to the public internet. The local registry controls the destination. Model discovery can contact registered HTTP servers on refresh and first use.

HTTP follow-ups resend this run's prior prompts and answers. Claudex Subagents saves both as plaintext in the run folder. ACP sends the workspace path unless `remote_cwd` is configured. Local `roots` cannot restrict tools or file access on the server. Cancelling a run disconnects the client and may leave work running on the server.

## Accounts and data

- Sign in directly with each provider's CLI. Claudex Subagents does not accept a token in tool arguments or read login secrets from credential files. It removes common API-key overrides and the Claude Code host's session and messaging variables from provider launches. Check native billing settings, including paid overages, before running an agent.
- Tasks, file contents and tool output can go to the selected provider. Existing terms and quotas apply. A live status check contacts account endpoints through the CLIs. Offline status requires no network.
- The private state directory contains model metadata, usage snapshots, hashed account identifiers where available, workspaces, session IDs, message queues, events and final answers. Data is stored as plaintext. Error messages may include provider diagnostics. Keep this directory outside repositories and protect it with filesystem permissions.
- The optional debug log adds prompts, tool calls and file contents in plaintext. It is off by default. It leaves out run tokens, account details and the Codex configuration, but other secrets a worker reads can appear in it.
- Workers can continue after a host disconnect. Claudex Subagents removes old inactive run directories, including those of crashed workers, when the server starts, after 14 days by default. This does not delete provider-managed history. The local quota and model caches persist.
- Different subscription identities can be detected only when the CLI reports enough information. Antigravity usage can omit account identity. After switching accounts, use a separate state directory and avoid continuing an old conversation.
- Claudex Subagents has no public listener, hosted account service or telemetry. Native clients have their own network and telemetry settings.

## Reporting an issue

Use GitHub private vulnerability reporting if available. Otherwise open an issue requesting a private contact channel without including exploit details or personal data. Never post credentials, full provider logs, local state files, private repository paths or real transcripts.

## Before publishing a fork

Review all staged files and history, author and committer addresses, examples and screenshots. Use a repository-local GitHub noreply address. Exclude local state, credentials, generated files and machine-specific instructions. Run the offline suite from a clean checkout and verify that no real accounts are needed.
