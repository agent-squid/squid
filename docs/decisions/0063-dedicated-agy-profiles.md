---
status: accepted
date: 2026-12-06
---
# ADR-0063: Dedicated AGY Profiles

Use the provider-owned login model from [ADR-0058](0058-persistent-credential-profiles.md)
and [ADR-0059](0059-dedicated-claude-subscription-providers.md) for native
Antigravity providers. The existing `google` provider continues to use the
host login. A provider with `auth.dedicated_login: true` must use native
subscription auth and declare only `/native/antigravity`. Select the provider
through the Antigravity agent configuration and use the User Home setting.

Squid uses a private, persistent `~/.squid/provider-homes/<provider-id>/home/`
as `HOME` for sign-in, setup, turns, resumes, and native usage. It clears
inherited XDG directory overrides for those launches. AGY owns the home
contents and the selected authentication method. Auth methods that require
environment credentials still depend on the server's configured environment.

**Open AGY setup** and `/login agy` on a dedicated agent run interactive
`agy` in the profile home through the [scoped PTY](0035-cli-auth-sessions-via-scoped-pty.md).
Choose an auth method in AGY and exit after setup. **Quick Google sign-in**
in the panel opens the browser-based OAuth flow for the same profile.
The host login also opens interactive `agy`, using the host home and Keychain
behavior. The panel identifies the target profile before sign-in.

Setup and quick login take an exclusive profile lock. Turns and quota checks
take a shared lock. Squid advances a persistent generation before launching
either login flow, since AGY can save credentials even if the terminal is
later cancelled. Squid uses the home and generation to bind queued turns,
conversation resumes, and quota samples to the profile. The generation does
not identify the signed-in account or detect changes made outside Squid.

Dedicated profiles set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so AGY can keep
its OAuth token in the profile home without a shared system keyring. If macOS
still shows a Keychain reset prompt, cancel it. Live verification requires
signing in to both profiles and checking fresh turns, resumes, and usage after
a Squid restart.
