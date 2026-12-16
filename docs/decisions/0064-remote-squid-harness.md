---
status: proposed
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

Add a `squid` harness. A local agent is an alias for an existing agent on
a paired Squid. Keep the existing `#topic@agent` syntax. Start with direct
WebSocket connections over Tailscale HTTPS. Keep the harness independent
of the transport so Shore can carry the same operations later.

For example, pair the Mac Mini once as `mini`. On the Mini, configure
`@codex` and `@claude` and grant access to the `project` topic. Create
these aliases locally. The names below are illustrative.

| Local agent | Harness | Connection | Remote topic | Remote agent |
|---|---|---|---|---|
| `@rcodex` | `squid` | `mini` | `project` | `@codex` |
| `@rclaude` | `squid` | `mini` | `project` | `@claude` |

Sending `#project@rcodex fix the failing tests` runs Codex against the
Mini's checkout. A subsequent `#project@rclaude review the changes` can
see the edits once the Mini has synced them, provided both remote routes
share that checkout. Nothing copies a local working tree to the Mini.

### Ownership and boundaries

- Local Squid owns the alias, connection settings, local transcript and
  mapping from each local turn to its remote execution. Show the destination
  host, topic and agent before sending and on the resulting turn.
- Remote Squid owns the agent definition, provider login, model, repository,
  worktree, queue, native session, usage and final sync outcome. Configure
  these on the remote host. A proxy turn skips local CLI launch, worktree
  creation, promotion and provider accounting.
- Bind each alias to an explicit local topic and remote topic in the first
  release. Reject unmatched topics. A normal turn continues the selected
  remote topic/agent session, including context from direct use on the Mini.
  Explain this when linking. Use a dedicated remote topic for isolation.
  Preserve ad hoc semantics and keep native session IDs on the remote host.
- Send the user's prompt and approved routing fields only. Exclude local
  memory, history, files, environment and credentials. Reject unsupported
  attachments and context selections before dispatch. Treat remote tool
  events as display data. Local file actions must never use remote paths.

### Pairing and authorization

The remote owner issues a short-lived, single-use invitation and confirms
the peer identity and allowed topic/agent pairs. Bind the connection to a
stable host identity and a separate revocable peer credential. Store secrets
outside agent definitions and transcripts. Require re-pairing on an unexpected
host identity change. Verify TLS and restrict destinations to the configured
host. Tailscale supplies reachability. The remote Squid authorizes each call.

The existing [realtime protocol](../realtime-protocol-v1.md) uses a browser
session on direct connections. Add a peer principal with its own authentication
path and reuse the versioned command handlers. Do not copy browser cookies,
weaken browser origin checks or expose a general HTTP proxy.

Grant only start, observe, resume observation and cancel for the selected
routes and this peer's own turns. Filter events, replay and snapshots on the
server before transmission. Recheck grants on reconnect and close affected
streams on revocation. A grant to prompt a coding agent can cause file edits,
command execution and provider charges. Show that authority explicitly.
Remote provider restrictions, approval requirements and repository policies
remain in force. Reject routing overrides, shell shortcuts, proxy-to-proxy
targets and onward delegation. Start with human-initiated turns only.

### Turn lifecycle and recovery

1. Persist the destination and a unique request ID before sending
   `chat.start`. Resolve the target from the authorized binding on the remote
   host. Record the remote message ID from the command result.
2. Stream queue state, tool progress, text, usage and terminal events into
   the local turn. Persist the applied event cursor with the local update
   before acknowledging it. Deduplicate by connection, remote turn and event.
3. On disconnect, show that remote status is unknown. Reconnect using the
   same peer identity and cursor. If the start acknowledgement was lost,
   reuse the original request ID and payload within the remote idempotency
   window. After expiry or a principal change, require reconciliation before
   any new start. Never silently rerun locally or on another host.
4. If replay has expired, fetch an authorized snapshot for that turn only.
   Recover the final response and sync status without duplicating output.
   Surface conflicts and failed syncs with the remote destination.
5. Send `chat.cancel` for the mapped remote turn. Keep cancellation pending
   until the remote confirms the outcome. Closing a socket does not cancel
   work. If completion wins the race, display the actual result.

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
  explicit setup per route and leave remote agent creation on the target.

## Acceptance checks

Use two isolated Squid instances and a deterministic test agent. Verify that
only the remote checkout changes, normal turns resume, ad hoc turns isolate,
and local aliases preserve the existing chat syntax. Drop the connection
before acknowledgement and during streaming, restart the client, and force
replay expiry. Assert one remote execution and one local final answer.
Exercise cancellation racing completion and a remote sync conflict.

Verify that revoked credentials, changed host identities, unauthorized routes,
other peers' turn IDs and recursive aliases fail closed. Check that snapshots
and live events contain no unrelated turns. Repeat the suite for each new
transport before enabling it.
