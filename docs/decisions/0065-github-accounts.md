# 0065 GitHub CLI account selection

Superseded for account selection by [0066](0066-repository-github-accounts.md).

Squid can run concurrent topics under one OS user. Switching the active
GitHub CLI account at turn start would race across topics.

Use ADR 0035's browser-scoped PTY for a fixed github.com web login. Disable
interactive setup prompts to avoid changing Git helpers, choosing a host-wide
protocol or uploading SSH keys. Serialize login starts within the server.
GitHub CLI owns storage, including its plaintext fallback. Login itself
may activate an account for all default users. The UI warns before login.

Save only the verified login in root topic memory. At process launch prepend
a directory containing a single gh wrapper to PATH for selected topics.
Resolve the real CLI and host config before provider HOME overrides can
affect credential lookup. The wrapper clears ambient tokens, retrieves
the named credential and passes GH_TOKEN to the CLI. Failed lookup stops
the command. No global switch or retry under another account occurs.
Discovery parses only login and active fields because gh 2.46 lacks JSON
status. Selection verifies the authenticated identity via the user API.

This prevents accidental account mixing within cooperating processes.
A same-user agent can access credentials directly, replace PATH or invoke
the real binary. CLI extensions and descendants can inherit GH_TOKEN.
Treat these processes as trusted. Separate OS identities or a restricted
broker would be needed for mutually untrusted agents. Git transport,
commit identity and remote hosts remain independently configured.
