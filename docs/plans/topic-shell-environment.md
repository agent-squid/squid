# Carry exported variables from shell commands into direct agent turns

**Implementation notes · 2026-12-29**

The [README](../../README.md) describes the current behavior and sharing risks.
The original design and verification checklist follow below. The implementation
uses a private Unix socket in the per-command context directory. Each snapshot
helper connects separately, so user commands inherit no capture descriptor.
Shell commands across parallel lanes wait for earlier writes by the same browser
in the same topic. Claude turns with overrides use a fresh one-shot process.

### Interactive controls

**Source** edits a simple script invocation in the composer. The user reviews
and sends the resulting command. Quick replies send a line immediately through
the existing shell input endpoint. Prompt hints use the latest output line and
do not control the server’s timeout allowance. Run the UI regression tests with
`node --test tests/ui/shell-controls.test.cjs`.

## User contract

A person in one local topic, using the same signed-in browser session, can run
these as separate messages. No setup dialog, variable picker or per-agent switches.

```sh
! export DEMO_REGION=west
! test "$DEMO_REGION" = west && echo inherited
! cd ~/work/kande && source ./scripts/secrets/setup.sh
! op whoami
```

The last two commands illustrate Bash and a specific project. The implementation
must work without knowing anything about that project or 1Password. A script run
as `./setup.sh` cannot change its parent's environment. Use a shell-compatible
sourced script or the CLI's documented shell export command. Some scripts call
`exit`, change shell options or print secrets. Only source trusted scripts.
Provider authentication expiry still applies.

Next, a direct human request to Codex or Claude in the same topic receives the
eligible exports at process launch. The agent still starts in Squid's chosen cwd
and edits only its isolated roots. A later `!` starts in its usual directory.
Neither an agent's changes nor shell cwd, aliases, functions or options carry over.

- `! unset DEMO_REGION` removes the saved override. The next launch uses its normal
  base value, if any. An empty exported string remains an explicit value.
- Reserve the exact trimmed command `! env-reset` to clear this owner's topic
  overrides without starting a subprocess. Return a short acknowledgement even
  if already empty. Do not intercept compound commands containing that text.
- Keep `--no-input` and the legacy `--interactive` flag working. Both use the same
  persistence rules. Preserve interactive input, timeout credits and cancellation.

**Trade-off to disclose before rollout.** A successful shell export, including
one made by sourced code, makes its value available to subsequent eligible agents
automatically. They and their subprocesses can read, print or transmit it. A
masked field only hides typing. Chat saves command text and output. Never put
literal secrets in command examples or print a whole environment to verify this.
Reset prevents future inheritance. It cannot revoke issued credentials, erase
saved output, or change a process already running. This is convenience for trusted
local use, not an OS security boundary.

## Implementation sequence

### 1. Scope and lifetime

Scope exports to the authenticated browser session and canonical local topic,
independent of agent. Keep an in-memory cache and persist encrypted overrides in
the local instance credentials database. Derive the encryption key from the
verified browser cookie. Never persist the key or cookie. Inactivity and server
restarts preserve overrides. Clear on browser session expiry or revocation,
topic deletion and reset. Never modify the global environment or topic memory.

Provide snapshot, successful-delta commit and reset operations. Copy values
on read. Version snapshots with opaque generations so a late result cannot
recreate a reset or expired entry. Verify same-topic ordering across agents in
`agent/topic_queue.py`. Serialize shell writes and reset per key if needed.
Read at execution time after preceding commands finish, never at enqueue time.
Do not hold a lock across an LLM turn. Test concurrent topics separately.

### 2. Carry eligibility through both transports

- Inspect `agent/server.py` paths `chat`, `_realtime_chat_start`,
  `_run_realtime_chat`, `_prepare_chat_turn` and `stream_response`. Both
  transports already supply `shell_owner` for human shell input. Keep PTY
  ownership independent. Derive a private environment owner for eligible
  direct local browser requests, including ordinary ad hoc turns.
- Pass only that identity through `TopicDispatcher.dispatch` and `QueueItem`
  with `repr=False`. Default absent. Require authenticated browser ingress
  plus direct human provenance. A default `source="human"` alone is insufficient.
  Exclude shared/peer and remote sessions, Watch, Flow, loops, schedules,
  continuations, dispatches, background jobs, recovery and publication.
  Do not forward identity in SSE, WebSocket frames, history or model context.
- Apply the same eligibility check to reading, writing and resetting. A missing
  owner keeps legacy behavior. Reject an ineligible reset without running a
  similarly named executable.

### 3. Capture successful shell changes privately

Work in `agent/runners.py:run_native_shell` and `agent/shell_terminal.py:Terminal.start`.
Keep the existing login shell and command validation. Snapshot the exported
environment inside that shell immediately before and after the user command,
after login initialization and Squid setup. Compare against the actual
pre-command snapshot, not the server's environment. Preserve previously saved
overrides when unchanged. Apply only additions, modifications and removals.
An unchanged export of an existing value is indistinguishable from no change.

1. Prototype a dedicated private pipe to a trusted helper with an absolute
   executable path. Verify descriptor inheritance under **both asyncio and
   uvloop** before relying on it. Read concurrently to avoid pipe-buffer
   deadlock. If descriptor passing fails, use a per-command Unix socket in a
   private 0700 temporary directory with bounded lifetime and authenticated
   framing. Keep values in memory. Never use PTY/stdout markers, stderr, shell
   tracing, command arguments, spool files or temporary environment dumps.
2. Use a bounded, byte-safe format such as two length-framed NUL-separated
   snapshots. Split entries on the first equals sign. Handle multiline values,
   empty strings and non-ASCII data. Reject malformed or incomplete snapshots
   atomically. Suggested limits are 1 MiB per snapshot and 64 KiB saved per
   topic. Discard the full snapshots promptly. Avoid exposing the capture
   channel to arbitrary descendants and never wait for inherited FDs forever.
3. Run the command in the same shell scope as the snapshots. Keep quoting,
   stdin, multi-line commands, traps, exit status and `set -euo pipefail`
   semantics intact. Do not use a subshell around the user command. Preserve
   `setsid` and the existing post-redirection controlling-terminal helper.
   Test Bash and the configured login shell. Unsupported shells and successful
   `exec` or `exit` without a final snapshot must never overwrite prior state.
4. Commit only after valid capture and confirmed natural exit zero, before
   reporting completion. Failed, interrupted, cancelled or timed-out commands
   leave the previous snapshot intact. The timeout path can emit a footer and
   return normally, so generator exhaustion alone is insufficient. On capture
   failure preserve command status and show a value-free warning that exports
   were not saved. Always close channels and remove private socket directories.

### 4. Filter and inject at the child boundary

Centralize eligibility in one tested name policy. Save only portable variable
names and user changes. Exclude cwd and shell bookkeeping, exported functions,
temporary context, identity and execution controls. Cover at least `PWD`,
`OLDPWD`, `SHLVL`, `_`, `HOME`, `PATH`, `SHELL`, `IFS`, `ENV`, `BASH_ENV`,
`BASH_FUNC_*`, `LD_*`, `DYLD_*`, interpreter startup options, proxy and
Git overrides, `SQUID_*`, provider-managed homes and provider authentication.
Allow ordinary application variables and `OP_SESSION_*`. Filtering reduces
accidental overrides but cannot make arbitrary environment variables safe.

Inspect `_child_env`, `_apply_env_overrides`, `_claude_child_env`, `_stream_lines`
and the native shell's separate kwargs path in `TopicWorker._process`.
Use a fresh mapping per launch. Existing sandbox, provider, proxy, GitHub
account and turn-control settings, including explicit removals, always win.
Never alter global provider configuration, worktree paths or process cwd.
Keep values out of launch diagnostics, cache keys and persisted runner settings.

**Cached Claude processes need special handling.** The interactive cache key
currently omits browser ownership and environment generation. Updating a Python
dict cannot update a running child. Prefer a fresh uncached process for turns
with overrides, using the existing one-shot path where protocol and conversation
resume semantics permit. Otherwise partition by opaque owner and generation and
retire affected children on reset, expiry and change. Never let an unscoped
turn reuse a credential-bearing process. Check all other reused runners too.
Verify actual tool subprocess inheritance with harmless sentinel variables.
Provider environment filters may remove variables. Do not weaken sandbox
policies to bypass those filters or claim support from launch arguments alone.

### 5. Verification and rollout

- Add store tests for additions, edits, unchanged values, empty values, unset,
  expiry with fake time, stale commits, reset, size limits and scope separation.
- Extend `tests/test_runners.py` with a real sourced fixture exporting a random
  sentinel. Verify a later child can compare it without printing it. Repeat
  with direct script execution, nonzero exit, cancellation, early exit,
  timeout, split reads, large environments, login profile noise and both loops.
  Confirm command output, spool, logs, errors and process metadata omit the
  sentinel. Include the successful prompt path and `--no-input`.
- Extend `tests/test_topic_queue.py`, `tests/test_server.py` and
  `tests/test_realtime.py` for SSE/WS parity, queued ordering, different
  owners, different topics, exclusions and stale interactive process reuse.
  Fake Codex and Claude executables should assert the variable and cwd, then
  mutate their own environments. Verify later turns remain unchanged.
- Run the focused suite from the provided isolated root, then the repository
  suite. Record missing tools or unavailable real-provider checks explicitly.

```sh
.venv/bin/python -m pytest -q tests/test_topic_env.py tests/test_runners.py tests/test_topic_queue.py tests/test_server.py tests/test_realtime.py
```

Before release, update the README shell section with the sharing warning,
scope, reset and expiry. Smoke-test an export, agent comparison, unset and
reset in one browser and verify absence in a second session. Use no live
credentials. If capture or isolation cannot be verified, leave inheritance
disabled and report the specific gap. No new login UI or vendor adapter is
part of this work.
