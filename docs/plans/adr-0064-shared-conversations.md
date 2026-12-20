# Continuing a shared conversation from either host

Implemented for new direct, sessioned chats between compatible Squids.
[ADR-0064](../decisions/0064-remote-squid-harness.md) records the protocol.

## Start and resume

A laptop using `#squid.feature@desk_codex` with a desktop key named
`laptop` creates `#squid.feature.laptop@codex` on the desktop. If occupied,
try `#squid.feature.1.laptop` and increment until free. The key label is
normalized for use as a topic segment. The local agent alias prefix stays
local. The stored link survives alias edits, reconnects and restarts.

The desktop scopes the link to the authenticated key, origin database
epoch, original topic and agent UID. The laptop pins the execution epoch,
principal, endpoint, UID and conversation ID. Replacing an agent or rotating
the key cannot inherit a previous link. A matching topic name alone never
grants access to a session.

## Submit and synchronize

- Both authors can submit. The desktop queues turns in its existing
  topic and agent FIFO and refreshes session state at execution time.
  Concurrent submissions queue automatically. There is no stale-draft
  conflict dialog or promotion of an offline replica.
- Desktop memory and code roots come from the dotted topic's root.
  A missing root uses desktop defaults. The laptop checks its provider
  policy for outbound prompts and the desktop checks its own at execution.
  Desktop submissions do not require laptop approval.
- The laptop observes its submitted requests by durable request ID.
  A separate authenticated feed lists enrolled desktop turns in position
  order. Each imported prompt and assistant placeholder commits with its
  cursor and execution mapping. Both paths use the same filtered event
  snapshots, cancellation requests and usage accounting.
- Isolated follow-on steps appear individually with parent links and
  their declared prompts. Generated launch wrappers stay on the desktop.
  Receiving a mirrored turn cannot start local work. Either host can stop
  a running shared turn. A completed turn wins a late stop.
- Opening a message’s context popup checks recent feed activity and shows
  the opposite topic. The composer does not poll for status. An issuing host can identify a revoked key. A disconnected
  client may only know that the feed is offline.

## Boundaries and checks

Only new regular chats with discovered agents and named keys negotiate
sharing. Existing opaque sessions, file-based peers, ad hoc requests and
automation stay outside this protocol. No automatic discovery, shared
deletion, file replication, memory merging or session migration. A visible
answer may quote material from the execution environment. Use trusted peers.

Run `tests/test_peer_conversations.py` for enrollment, identity, replay and
revocation checks and `tests/test_remote_squid.py::test_peer_recovery` for
two-host TLS recovery, permission checks, cancellation and usage. The
shared status test in `tests/e2e/agents-mobile.spec.js` exercises both
ends, offline status and exclusion of ad hoc messages.
