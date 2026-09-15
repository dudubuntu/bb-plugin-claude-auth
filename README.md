# bb-plugin-claude-auth

A BB plugin to inspect and manage Claude Code CLI authentication, renew expired credentials, and perform remote OAuth sign-in on mobile or remote machines via Tailscale. Supports macOS and Linux / WSL.

## Background

When running Claude Code CLI headlessly or accessing BB remotely on a phone via Tailscale, browser-based OAuth logins cannot open local desktop browsers directly. Furthermore, standard terminal pipes hang because the Claude CLI expects an interactive pseudo-terminal (PTY) to accept the authorization verification code.

This plugin bridges that gap by managing Claude Code CLI authentication directly from BB:
- Inspects real-time Keychain / secret keyring credentials, expiration timers, and auto-refresh token status.
- Executes headless authentication inside a virtual PTY without hanging.
- Presents the OAuth sign-in link and verification code form in the BB sidebar and directly inside agent conversation threads.
- Exposes CLI commands and agent tools so assistants can verify login state and trigger authentication when sessions expire.
- Cross-platform support across macOS and Linux (including WSL).

## Features

- **Sidebar Status & Login Panel**: Open **Claude Auth** from the left navigation bar to check your account email, subscription tier, remaining session TTL, and auto-refresh token health.
- **Remote / Mobile Login**: Tap **Sign In with Claude**, authenticate on your mobile browser, and submit the verification code back to BB without desktop interaction.
- **Agent Integration**: Exposes `claude_auth_status` and `claude_auth_login` tools so coding agents can inspect auth health or prompt you with an interactive thread card.
- **CLI Commands**: Manage authentication directly from the terminal via `bb claude-auth`.
- **Clean Reset**: Sign out of Claude Code CLI by deleting its credentials and clearing dead OAuth flags with one click.

## CLI Commands

```bash
# Check current authentication status and token expiration
bb claude-auth status
bb claude-auth status --json

# Start a remote login session (prints OAuth URL and session ID)
bb claude-auth login

# Submit the verification code received from Claude sign-in
bb claude-auth submit <sessionId> <code>

# Sign out, delete Claude Code credentials, and clear dead OAuth flags
bb claude-auth clean
```

## Agent Tools

- `claude_auth_status`: Checks whether Claude Code CLI is logged in, the active account and subscription tier, remaining token lifetime, and whether auto-refresh is active.
- `claude_auth_login`: Triggers a login session and displays an interactive verification form directly in the active thread.

## Architecture

- `server.ts`: Backend service registering RPC handlers, agent tools via `bb.agents.registerTool`, and the `bb claude-auth` CLI subcommand. Resolves `python3` from PATH or `PYTHON_BIN`.
- `scripts/pty_auth.py`: Lightweight Python helper utilizing standard library `pty` and native credential storage (`security` on macOS, `secret-tool` on Linux) to interact headlessly with the Claude CLI.
- `app.tsx`: React frontend providing a dedicated NavPanel in the BB sidebar (`ClaudeAuthPage`) and an interactive thread form (`ClaudeAuthInteraction`).
- `skills/claude-auth/SKILL.md`: Skill instructions allowing BB agents to understand and assist with Claude CLI authentication.

## Development & Build

```bash
# Install dependencies
npm install

# Type check
npx tsc --noEmit

# Build production bundles
bb plugin build

# Install or reload in BB
bb plugin install .
bb plugin reload claude-auth
```
