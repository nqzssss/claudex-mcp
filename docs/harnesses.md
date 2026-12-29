# Add a worker

If you use DSH or OpenCode v2, [use its name directly](reference.md#harness-workers). If a server already listens on a port, [register its address](#connect-by-ip-and-port). For another signed-in CLI, choose the first interface it supports.

| The CLI offers | Use | Follow-ups |
| --- | --- | --- |
| Agent Client Protocol v1 over stdio | [ACP](#acp) | Automatic when the agent supports resume or load |
| One JSON object per output line | [JSONL](#jsonl) | Configure the session field and resume arguments |
| A prompt on stdin and a plain answer on stdout | [Plain text](#plain-text) | Single turn |

## Connect by IP and port

For an OpenAI-compatible model server, paste its address into `harnesses.json` next to `providers.json` (default `~/.claudex`). If you already have entries, add just the `local` entry inside `harnesses`. No CLI, API key or restart is required for a server that accepts unauthenticated requests.

```json
{
  "harnesses": {
    "local": { "address": "127.0.0.1:1234" }
  }
}
```

**Use a trusted connection.** These connections send plaintext. Use loopback or a protected network. Acceptable addresses include `127.0.0.1:1234`, `localhost:1234` (IPv4) and `[::1]:1234`. Leave out the scheme, path and credentials. Only register a server you control or trust.

1. Ask your host to “Refresh Claudex Subagents models for local.” This checks `GET /v1/models`. If the server has no model list, add `"models": ["your-model-id"]` alongside `address` to skip discovery.
2. Try “Use Claudex Subagents target local to reply with READY.” A bare target uses the first model. To choose another, use `local/your-model-id`. The first run also discovers models if needed.
3. Use `message` on the same run to follow up. Claudex Subagents saves the prompts with the answers in private turn files and sends that conversation again on each turn. Start a new run after changing the address or registration.

The default `openai` protocol sends text to `POST /v1/chat/completions` over HTTP. It sends no workspace files or working directory. When the response identifies the backend, `confirmed_model` and `reported_provider` show its model and provider. The target stays the name you registered.

### Other TCP workers

If your server speaks a raw TCP protocol, specify it explicitly. Use only the entry that matches your server.

```json
{
  "harnesses": {
    "stream": { "address": "127.0.0.1:9001", "protocol": "jsonl" },
    "agent": { "address": "127.0.0.1:9002", "protocol": "acp", "remote_cwd": "/work" },
    "plain": { "address": "127.0.0.1:9003", "protocol": "text" }
  }
}
```

- **JSONL** sends one line like `{"prompt":"hello"}` and reads [JSONL events](#jsonl) until a final answer or question. Each turn opens a fresh connection. Choose `prompt_field` to rename the input. Setting `models` adds `model` to the request. For follow-ups, add `"resume_field": "session_id"` and have the worker return the same `session_id` each turn. Use `session_field` to read a different response field.
- **ACP** uses [ACP v1](#acp) with one JSON-RPC message per line. Set `remote_cwd` to the absolute project directory on the agent's machine. Omit it only when the agent can use the local workspace path, which Claudex Subagents then sends. The agent enforces permissions. Workspace mode requires `workspace_mode`.
- **Text** sends the UTF-8 prompt, closes the write side and reads one UTF-8 reply until the server closes its side.

`status` and quota checks open no connections to registered addresses. For these workers, `installed` means the entry is enabled. A successful run verifies connectivity. Claudex Subagents never guesses a protocol, launches a fallback CLI or follows HTTP redirects. Cancelling closes the connection. The server controls whether computation stops.

## CLI quick start

1. Open `harnesses.json` next to `providers.json` in `CLAUDEX_HOME` (default `~/.claudex`). Claudex Subagents creates it on startup.
2. Copy one entry from the [example file](../examples/harnesses.json) into the existing `harnesses` object. The demo names and flags are fictional. Rename the entry to the CLI command on PATH, use its actual flags and remove `"enabled": false`. Sign in through the CLI. Keep credentials out of this file.
3. Check discovery without starting the CLI. Ask your host to call Claudex Subagents `status` with `{"provider":"your-cli","offline":true,"include_models":true}`. Check that `installed` is true. Changes apply on the next call.
4. Ask your host to run a small task in a trusted folder. For example, “Use Claudex Subagents target your-cli in this project. Reply with exactly READY and do not edit files.” This uses your harness account and may incur charges.

Use a short lowercase name with letters, digits, hyphens or underscores, starting with a letter. To give a CLI a different name, set `"command": "actual-cli"` inside the entry. This also lets you try another protocol for a built-in CLI under a fresh name. If discovery fails, set `path` to an absolute executable or Node.js script instead of `command`.

**Check access before enabling a worker.** The CLI enforces its own permissions. `args` are common startup arguments. Claudex Subagents appends `read_args` for normal runs or `workspace_args` for requests to edit files. Each array item is one argument. Workspace access requires explicit workspace arguments or an ACP workspace mode. Use `[]` only when the program already enforces that access level. See [worker access](../SECURITY.md#worker-access).

## ACP

Suppose your CLI starts a stdio agent with `acp-demo acp --read-only`. This is the entire configuration for a new file.

```json
{
  "harnesses": {
    "acp-demo": {
      "protocol": "acp",
      "read_args": ["acp", "--read-only"]
    }
  }
}
```

Claudex Subagents handles [ACP initialization](https://agentclientprotocol.com/protocol/v1/initialization), sends the task, collects assistant text and reports tool titles as progress. It declines permission requests. The agent must be able to operate with its own tools and login.

If your agent uses [session options](https://agentclientprotocol.com/protocol/v1/session-config-options), set its advertised mode IDs. This example starts the same command for both access levels and selects the mode before sending the prompt.

```json
{
  "harnesses": {
    "acp-demo": {
      "protocol": "acp",
      "args": ["acp"],
      "read_mode": "plan",
      "workspace_mode": "edit"
    }
  }
}
```

Use the bare target for the first run. If the agent offers models during session setup, Claudex Subagents caches their IDs. Call `status` with `include_models` to see them. Choose a listed target on the next run. A requested mode, model or effort must be supported. ACP uses session options and falls back to legacy model and mode selectors when available.

Check `resumable` on the run. When true, a `message` continues the [same session](https://agentclientprotocol.com/protocol/v1/session-setup). Claudex Subagents prefers resume, then load. Replayed history stays out of the new answer. An agent offering neither capability supports one turn per run.

## JSONL

Start by looking at your CLI's documented output. Suppose `jsonl-demo run --json --read-only` reads a prompt on stdin and emits these lines.

```jsonl
{"type":"init","session":{"id":"session-42"}}
{"type":"progress","text":"Reading the release notes"}
{"type":"result","answer":{"text":"The release notes are ready."}}
```

The last line identifies the answer. Follow its nesting with dots. The first line carries the ID needed to continue the conversation.

```json
{
  "harnesses": {
    "jsonl-demo": {
      "protocol": "jsonl",
      "read_args": ["run", "--json", "--read-only"],
      "final_event": "result",
      "response_field": "answer.text",
      "session_field": "session.id",
      "resume_args": ["--resume", "{session}"]
    }
  }
}
```

A follow-up appends `--resume session-42` to the same command and sends the new prompt on stdin. Omit `resume_args` and `session_field` for a single-turn CLI. A resumable CLI must report the same ID on each turn.

Only set the fields that differ from these defaults.

| Setting | Default | Meaning |
| --- | --- | --- |
| `prompt_field` | Raw stdin | Set to `"prompt"` to send one line like `{"prompt":"hello"}` and close stdin |
| `event_field` | `type` | Field containing the event name |
| `final_event`, `response_field` | `final`, `text` | One completed answer |
| `delta_event`, `delta_field` | `delta`, `text` | Joined text fragments used when the final event omits the answer |
| `progress_event`, `progress_field` | `progress`, `text` | Public updates visible through `wait` |
| `session_field` | `session_id` | ID inserted into `resume_args` |
| `question_event` | `question` | A question in `response_field`. Answer using `message` with `reply_to` |
| `error_event` | `error` | Fails the turn |

The CLI must print one JSON object per line, emit exactly one final answer or question, and exit successfully. Put banners and diagnostics on stderr. Unmapped event types are ignored. A truncated stream, an error or an invalid session ID fails the turn.

## Plain text

A plain-text CLI needs only the flags for the access modes you trust. Existing entries keep working.

```json
{
  "harnesses": {
    "review": { "read_args": ["--read-only"] }
  }
}
```

## Models and reasoning effort

Omit model settings to use the harness default. For fixed choices use `"models": ["small", "large"]`. For discovery, supply `models_command` instead. It contains arguments for the same executable. This example runs `review models --json` on a model refresh or on first use without a cache.

```json
{
  "harnesses": {
    "review": {
      "read_args": ["--read-only"],
      "models_command": ["models", "--json"],
      "model_args": ["--model", "{model}"],
      "efforts": ["low", "high"],
      "effort_args": ["--effort", "{effort}"]
    }
  }
}
```

The listing command must return a JSON array of strings or objects with an `id`, optionally inside `models` or `data`. Choose a command that only lists models. If it returns `["small","large"]`, the target `review/large/high` runs `review --read-only --model large --effort high`. Each placeholder must occupy its own argument. Plain text and JSONL use model and effort flags. ACP uses the selected IDs over the protocol, so omit `model_args` and `effort_args` for ACP.

A bare target uses the first listed model. Use the complete model ID, including any slashes. An exact model ID takes priority over an effort suffix. No generic quota information is inferred.

## Following a run

Use the [existing tools](reference.md#follow-a-run). A progress update can arrive while the status is still `running`. Keep waiting with the latest cursor. Follow-ups to a busy resumable worker queue until the current turn finishes. Use `cancel` to interrupt a run. Start a fresh run after switching accounts or changing a JSONL or ACP registration.
