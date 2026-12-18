---
status: accepted
date: 2026-12-15
---
# ADR-0064: Use a remote Squid as an agent harness

## Context

A user working in one Squid wants to send a turn to Codex or Claude Code
on another machine and follow it in the same transcript. The other Squid
already knows how to launch those agents, authenticate them, queue work,
and sync edits. Opening its dashboard separately works for manual access
but leaves the local conversation without the result.

## Decision

A `squid` harness connects to a remote host independently of providers.
In Settings, register the host address and API key once under a short
name such as `desk`. Discovery maps local agents on that host to aliases
such as `desk_codex`. Refresh the host to discover changes. Neither host
needs preconfigured topics.

| Message sent through local asqd | Remote agent | Topic sent with the turn |
|---|---|---|
| `#topic1@desk_codex fix the failing tests` | `codex` | `topic1` |
| `#topic2@desk_codex review the changes` | `codex` | `topic2` |
| `#topic1@desk_codex rerun the tests` | `codex` | `topic1` |

Local Squid resolves the alias and sends the effective topic with each
request. A bare `@desk_codex` uses the current topic. The first two messages
start separate conversations. The third resumes the first. Any valid new
topic works immediately, without editing the alias or provisioning a
remote topic. By default, files stay on their respective hosts.

Start with direct WebSocket connections over authenticated TLS on a
trusted network such as Tailscale. Keep the harness independent of the
transport so Shore can carry the same operations later.

### Ownership and boundaries

- Local Squid owns the alias, connection settings, local transcript and
  mapping from each local turn to its remote execution. Show the destination
  host, topic and agent before sending and on the resulting turn.
- Remote Squid owns the agent definition, provider login, model, repository,
  worktree, queue, native session, usage and final sync outcome. Configure
  these on the remote host. A proxy turn skips local CLI launch, worktree
  creation and promotion. The initiator records the reported usage once.
- Key remote sessions by authenticated peer, remote agent and dynamic
  topic. Create session state lazily. Treat the topic as an opaque label.
  Never use it to select a filesystem path, load a remote dashboard
  topic's settings or resume a dashboard user's session. Use the remote
  agent's configured working environment. Ad hoc turns leave the normal
  session untouched. Keep native session IDs on the remote host.

### Provider policy and account identity

Route by agent alias and authorize by host-qualified provider ID, such as
`desk/openai_pers`. Bare IDs name local providers only. In a restricted
topic, an unknown provider blocks dispatch, a qualified denial wins, and a
remote provider outside the explicit allow list requires one-time human
approval. The remote verifies the expected provider for new execution.
Retain the database identity pin after disconnect so a different host
cannot inherit the same name. A new host needs a new prefix.

Compare Codex subject and workspace or dedicated Claude login and
organization using HMAC-SHA256 keyed by the pairing credential. A local
match is for reporting only. Never forward provider secrets. A host
without a stable identity may be manually mapped to a compatible local
meter. Recheck the execution profile for each new request and persist the
chosen reporting provider, original provider and destination. Preserve
historic attribution when the discovery cache changes. Remote-only
readings are snapshots taken at discovery. Follow [ADR-0023](0023-quota-deltas-are-observational.md)
for overlapping usage. Do not attach a local quota delta to a remote turn.

### Harness contract

The local Squid can be an always-on cloud VM and the remote host a
desktop. The VM owns conversation history. Neither host needs to
replicate its database.

- Local Squid assembles the prompt with approved topic memory and selected
  context. Send it with the target agent, topic, ad hoc flag, expected
  provider and unique request ID. Model and effort come from the remote
  configuration. Exclude environment variables, credentials and unrelated
  history.
- Remote Squid derives the session lane from the peer, agent and topic.
  Poll by event cursor for streaming text, filtered tool calls, usage and
  status. Return the remote turn ID and final answer with available tool
  context, completion time and status. No native session ID crosses hosts.
- Map these events into the usual local turn records. Record reported usage
  once. History search, `/jump` and context selection work even when the
  desktop is offline. Another agent can use that transcript as context.
  Resuming the native session still requires the desktop.
- By default, edits, commands, tests and authorized Git operations happen
  on the desktop. A displayed diff does not change the VM's checkout.
  Never resolve remote tool paths against local files.

### Optional shared workspace (future extension)

For users who switch between VM and desktop agents on the same code,
consider an opt-in mode where the VM owns the checkout. Keep the alias
unchanged. Require explicit authorization to transfer a code root.
Use rsync over a restricted SSH connection for file transfer only.
Squid decides which changes to apply.

1. Capture a baseline of the VM's approved files, including existing
   uncommitted edits. Transfer that snapshot to a fresh, isolated desktop
   turn directory. Exclude Git metadata, secrets, dependency trees and
   build outputs. Never follow links outside the approved root.
2. Run the agent and tests there. Return changed files to VM staging
   with a manifest of additions, modifications and deletions. Validate
   paths, links and content hashes. Never run rsync with `--delete`
   against a live checkout.
3. Compare the staged result and current VM files against the baseline.
   Apply nonconflicting edits through Squid's local sync process. Retain
   conflicts for resolution. Keep interrupted transfers pending and
   deduplicate retries by turn ID. Only the VM performs authorized Git
   operations after successful sync.

This mode changes workspace ownership for the turn. It leaves the
desktop's own checkout untouched and requires no remote topic setup.

### Host trust and authorization

Establish trust once per host, independently of alias setup. Authorize
the peer for remote agents across all dynamic topics. Bind the connection to a
stable host identity and a separate revocable peer credential. Store secrets
outside agent definitions and transcripts. Require re-pairing on an unexpected
host identity change. Verify TLS and restrict destinations to the configured
host. Tailscale supplies reachability. The remote Squid authorizes each call.

The existing [realtime protocol](../realtime-protocol-v1.md) uses a browser
session on direct connections. Direct peers use a separate authenticated
WebSocket at `/ws/peer/v1` with an initial version and database identity handshake. Do not copy browser cookies,
weaken browser origin checks or expose a general HTTP proxy.

Each named API key grants discovery and start for all current and future
local agents. Exclude proxy aliases. Scope observation, replay and cancellation
to that key’s own turns. Show a new key once and store its digest on the
issuer. Store the outgoing credential in the client’s private instance
credential database. Verify TLS and bind the connection to the host database
identity so certificate renewal does not require manual fingerprint updates.
Filter events, replay and snapshots on the server before transmission. Recheck grants on reconnect and close affected
streams on revocation. A grant to prompt a coding agent can cause file edits,
command execution and provider charges. Show that authority explicitly.
Remote agent and provider restrictions, approval requirements and repository policies
remain in force. Reject routing overrides, shell shortcuts, proxy-to-proxy
targets and onward delegation. Start with human-initiated turns only.

### Turn lifecycle and recovery

1. Persist the destination and a unique request ID before sending
   the start request. Authorize the named agent on the remote host and use the
   supplied topic as the session label. Record the remote message ID from the command result.
2. Stream queue state, tool progress, text, usage and terminal events into
   the local turn. Persist the applied event cursor with the local update
   before acknowledging it. Deduplicate by stable peer ID, remote turn and event.
3. On disconnect, show that remote status is unknown. Reconnect using the
   same peer identity and cursor. If the start acknowledgement was lost,
   reuse the original request ID and payload within the remote idempotency
   window. After expiry or a principal change, require reconciliation before
   any new start. Never silently rerun locally or on another host.
4. If replay has expired, fetch an authorized snapshot for that turn only.
   Recover the final response and sync status without duplicating output.
   Surface conflicts and failed syncs with the remote destination.
5. Set the cancellation flag on the next poll for the mapped remote turn. Keep cancellation pending
   until the remote confirms the outcome. Closing a socket does not cancel
   work. If completion wins the race, display the actual result.
   The user may explicitly abandon tracking after requesting cancellation.
   Record this as an unconfirmed outcome and stop retrying. Never report
   that the remote process stopped without confirmation.

While a start is being prepared, identical retries from the same principal
join the in-flight admission. A disconnected caller cannot cancel that
admission. A reservation without a live preparation or a stored message
ID remains ambiguous after a crash and requires reconciliation.

Validate each poll before saving any of its events. Accept only increasing
sequences, supported event types, display-only remote tools and known final
states. On a transient database lock, resume observation from the durable
cursor. Report unexpected tracking failures locally without claiming the
remote execution failed.

Store the latest peer stats event with its original sequence and timestamp
in the same transaction as the event. Include that record when the event
log has expired. Preserve remote event and completion times for bucketing.
Store the remote replay cursor atomically with each mirrored event,
independently of local connection notices. Existing requests require an
authenticated owner and matching payload digest even after the agent or
provider changes. Recheck the grant before returning results. A peer
running an older version may lack original times or durable usage.

### Shore

[ADR-0039](0039-remote-access-via-shore-relay.md) currently allows one
current host per account. The [Shore protocol](../shore-protocol-v1.md)
grants dashboard reads only. A local Squid acting as a client would need a
supported peer identity and explicit grants for the operations above.
Two independently registered hosts on one account also need host selection
and host-bound pairing. Never replace an existing host to connect a peer.

Add Shore after those contracts exist and the same authorization and recovery
tests pass over the relay. Existing dashboard pairings gain no write access.

## Alternatives and consequences

- A separate browser session is sufficient when the user only wants to
  operate the remote dashboard. It cannot act as a local agent.
- Launching remote CLIs over SSH would duplicate the remote Squid's session
  and worktree management. A provider endpoint alone cannot represent a
  queued Squid turn or its sync outcome.
- A full multi-host dashboard would also require remote administration and
  history browsing. Aliases keep the first release smaller. They require
  one discovered alias per remote agent and leave remote agent creation on the target.

## Acceptance checks

Disconnect the desktop after a completed turn. Find the result via local
search, open it with `/jump` and use it as context for a VM agent. Verify
that replay does not double-count usage.

Before enabling shared workspaces, test concurrent VM edits, deletions,
excluded files, escaping symlinks and interrupted retries. Verify that
conflicts preserve both versions and only the VM checkout changes.

For the default mode, use two isolated Squid instances and a deterministic test agent. Verify that
the three messages above work with one alias and no preconfigured remote
topics. Check that only the remote checkout changes, ad hoc turns isolate,
and a second peer using the same topic cannot resume the first peer’s
session. Verify that a matching dashboard topic has no effect. Drop the connection
before acknowledgement and during streaming, restart the client, and force
replay expiry. Assert one remote execution and one local final answer.
Exercise cancellation racing completion and a remote sync conflict.

Verify that revoked credentials, changed host identities, unknown agents,
other peers' turn IDs and recursive aliases fail closed. Check that snapshots
and live events contain no unrelated turns. Repeat the suite for each new
transport before enabling it.
