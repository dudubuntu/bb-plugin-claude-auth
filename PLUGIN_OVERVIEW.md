## What you get

- A **Claude Auth** page in the left sidebar displaying your real-time Claude Code CLI authentication state, account email, subscription tier, and token expiration.
- Seamless remote and mobile authentication over Tailscale: view the OAuth URL, open Claude sign-in on your phone, and submit the authorization code directly into BB.
- Automatic background renewal tracking so your credentials do not expire daily.
- Agent tools (`claude_auth_status`, `claude_auth_login`) allowing coding assistants to inspect login status or prompt you with an interactive login card when credentials expire.
- CLI commands (`bb claude-auth status`, `bb claude-auth login`, `bb claude-auth clean`) for fast terminal operation.

## How it works

Claude Code CLI stores its authentication credentials and refresh tokens in the macOS Keychain. When authenticating headlessly or remotely, standard terminal pipes cannot complete the interactive token exchange prompt.

This plugin executes the authentication flow inside a virtual pseudo-terminal (PTY) on your machine. It extracts the OAuth authorization URL without opening a local desktop browser, presents it through the BB interface or agent chat, feeds your authorization code back to the CLI, and verifies that the refresh token is safely written to the Keychain.

## For agents

The bundled agent skill enables assistant models to:
- Check login state before running heavy Claude tasks.
- Trigger interactive re-authentication cards directly in the thread when a token expires.
