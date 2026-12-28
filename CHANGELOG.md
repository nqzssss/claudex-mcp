# Changelog

Restart your apps after every update.

## 1.1.0

**Added**

- `--update` updates the checkout and keeps your settings. It stops if you have local changes.
- `--version` prints the installed version.
- `status` with a run ID returns the provider's session ID and the run folder.
- `"debug": true` in `providers.json` records what each worker sends and receives.

**Fixed**

- A prompt cut short by a killed server is refused instead of run.
- Crashed runs close, refuse messages and are cleaned up.
- A leftover provider process no longer blocks the answer or cancellation.
- A correction that arrives as a Codex turn ends runs as the next turn, and the first answer is kept.
- A corrected Antigravity answer no longer contains text from before the correction.
- The requested effort wins over an exported `CLAUDE_CODE_EFFORT_LEVEL`.
- Workers no longer inherit the Claude Code host's session and messaging variables.
- A busy quota cache no longer fails a run or hides its ID.
- A missing folder in `roots` no longer blocks every run.
- Usage above 100% shows as 0% remaining.

## 1.0.0

First version.
