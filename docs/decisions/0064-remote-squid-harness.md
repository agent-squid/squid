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
In **Agents → Remotes**, register the host address and API key once under a short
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
- Bind new shared sessions to the authenticated peer, origin database
  epoch, topic and execution agent UID. Allocate a fresh dotted subtopic
  on the execution host. Inherit its root memory and configuration while
  keeping the session separate. Legacy lanes retain opaque hashed names.
  Ad hoc turns leave the normal session untouched. Keep native session
  IDs on the execution host.

### Stable agent identity

The execution database assigns each agent a random 128-bit ID. Updating
configuration preserves it. Deletion removes the ID, so reusing the name
creates a fresh identity and session lane. Migration assigns IDs to existing
agents and preserves their original name-based lane hashes. New agents
include the ID in the lane hash alongside peer, agent name and topic.

Advertise the ID in discovery and return the admitted ID in the execution
profile. When discovery supplied an ID, pin it in the durable request.
Reject a mismatch on a new start and require manual refresh. An authenticated
retry of a previously accepted request still observes its original execution.
Recheck the identity before continuing a sequence.

Store the verified ID with each mirror and inherit it on child turns.
The execution database epoch and agent ID form the reporting identity.
Resolve the current display alias from cached discovery when reading stats.
Keep original transcript names intact. When the identity is retired or
disconnected, use a destination label with an identity suffix. Historical
turns without an ID stay in a separate legacy group by destination and
database epoch. An old alias cannot prove which agent ran a past turn.
Older peers continue to accept unpinned requests until upgraded and refreshed.

### Provider policy and account identity

Route by agent alias and authorize by host-qualified provider ID, such as
`desk/openai_pers`. Bare IDs name local providers only. In a restricted
topic, an unknown provider blocks dispatch, a qualified denial wins, and a
remote provider outside the explicit allow list requires one-time human
approval. The remote verifies the expected provider for new execution.
Retain the database identity pin after disconnect so a different host
cannot inherit the same name. A replacement host needs a new host name. Changing the local alias prefix
leaves provider permissions unchanged.

Compare Codex subject and workspace or dedicated Claude login and
organization using HMAC-SHA256 keyed by the pairing credential. A local
match controls reporting and gauge display only. Never forward provider secrets. A host
without a stable identity may be manually mapped to a compatible local
meter. Recheck the execution profile for each new request and persist the
chosen reporting provider, original provider and destination. Preserve
historic attribution when the discovery cache changes. Settings shows snapshots
from saved discovery. The chat gauge reuses the matched local provider or
requests a fresh discovery snapshot for a separate Claude or Codex provider.
Validate the host epoch, agent identity, provider and gauge before displaying
remote percentages, reset times and color. Fall back to seven days of
recorded token usage scoped to the agent and host. Display readings do not
change turn attribution. Follow [ADR-0023](0023-quota-deltas-are-observational.md)
for overlapping usage. Do not attach a local quota delta to a remote turn.

### Native subscription matching

Discovery and execution profiles include `subscription_harness`. Manual
choices require equal, known harnesses across gauges. The gauge retrieves
usage independently.

| Remote provider | Local provider | Derived subscription harnesses | Manual candidate if identity is unavailable |
|---|---|---|---|
| Claude with `claude` gauge | Enterprise Claude with `squid` gauge | Both `claudecode` | Yes |
| Enterprise Claude with `squid` gauge | Enterprise Codex with `squid` gauge | `claudecode` and `codex` | No |

Derive this value on the host that owns the provider. Squid already uses
`Provider.subscription_harness` to select the native login CLI from
subscription settings and supported APIs. An API-compatible custom endpoint
can speak the same protocol. A missing value on both sides therefore gives
no evidence of a shared service. Keep the existing gauge rule for older
peers that omit the field until they are upgraded and refreshed.

An agent’s configured harness and provider still determine how it runs.
A matching subscription harness alone must never merge accounts, pool
cooldowns or grant access. Require a matching fingerprint for automatic
sharing. Allow explicit selection only when the remote identity is
unavailable. Recheck compatibility on refresh and at execution.

### Harness contract

The local Squid can be an always-on cloud VM and the remote host a
desktop. Both hosts retain the linked transcript. Neither host needs to
replicate its database.

- Local Squid assembles the prompt with selected context. Topic memory
  stays local to each host. Send it with the target agent, topic, ad hoc flag, expected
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

### Remote continuation replay

An initiating observer opts into sequence tracking on the initial v1
request. Only an admitted root with this capability can receive a peer
continuation credential. The execution host retains the original peer
identity, provider and any file-based grant digest. Recheck the live key
or file grant, agent, provider and repository scope at child admission
and launch. Direct peer requests with configured execution roots can also queue
`backing_git` steps after sync. Apply the same original-request and
current-branch push limits as local turns. Flow grants allow only isolated
steps and Watch receives no sequence grant. Keep the peer owner
separate from human, Watch and Flow authority. Do not grant history,
routing or implicit publication rights. A direct named peer may select a
[remote task workspace](../task-publication.md#direct-remote-tasks). Bind
the task to the shared conversation and pin its ID and request digest in
the continuation owner. Require execution-host human approval, a separate
read-only review and terminal host publication. Mirror their results
through the same authenticated root. Direct requests can use the fixed dependency commands
only in configured execution roots. The execution host runs them after sync
and mirrors the outcome like other children.

Direct requests can schedule isolated steps on the execution host. Its
durable queue runs independently of the observer and rechecks authorization
when due. Mirror the time, first prompt preview and step count while pending.
The originating host queues pending-only cancellation on the authenticated
root poll. Offline cancellation takes effect only if received before claim.

Poll the original authenticated request until its completion gate resolves
and a successor is linked or the sequence ends. Send only the declared
step prompt and child ID alongside the final frame. A child observer
replays the root request in observe-only mode and must prove the child
belongs to that root through the execution host's continuation table.
Never select by topic alone. A child requires a sequence-capable peer.

The initiator atomically records the child prompt, pending response,
parent link, inherited reporting mapping and independent cursor before
finishing the parent. A repeated link resolves to the same local turn.
Startup resumes pending observers, including children completed while
offline. The normal filtered event stream supplies tools, usage and final
content. Preserve child usage through replay expiry. The initiator creates
no runnable continuation. Cancellation freezes pending successors on the
execution host. A failed result or sync stops advancement and is reflected
in the mirrored status.

### Remote loops, Flows and Watches

The execution host owns execution. The initiating host owns orchestration.
A v1 request may carry `loop_passes` (1–31) with a loop prompt, or
`automation` set to `flow` or `watch`, but not both. Each requires the
agent UID, provider and an HMAC revision of the agent's harness, model,
effort, cwd, home mode and runtime fingerprint. The revision is keyed by
the pairing token, so it does not expose these settings. The execution host
refuses the request if any part differs. It also refuses it if the agent
changes during admission. The worker checks the admitted runtime fingerprint
when it dequeues the request and again before launch, even without a topic
provider policy. Loops require a sequence-capable peer and a
one-shot agent. The execution host runs the passes under the peer owner.
Peer ownership preserves the submitted loop mode. Regular passes use
the peer lane's normal session and queue. Each explicit ad hoc pass starts
fresh with the original selected context. Passes always wait for successful
completion and sync. Both hosts show the requested loop suffix and pass
position on each response. Each pass inherits a local digest of the admitted settings and the runtime
fingerprint. A changed or missing pin blocks further passes, including
after restart.

The initiator stores a local revision for each remote member. It hashes the
endpoint, host identity, agent UID, provider and profile revision. Flow
steps store it as `peer_revision` and recheck it before preparation and
again before dispatch. Watch grants store it as `agent_revision`, so the
normal authorization check pauses the Watch when it changes. A Watch
consumes its run grant after observation and before disclosure. It polls
authorization during the turn and cancels the remote turn if the grant is
withdrawn. Reconnect recovery rechecks authorization before starting an
unacknowledged Watch request. A Flow or Watch turn finishes only after the
execution host's completion gate resolves. A failed gate marks the mirrored
answer as failed. Stopping a Flow or Watch sets the remote cancel flag
instead of locally cancelling the pending answer. Automation turns cannot
link peer continuations or publish local tasks. Usage is recorded once on
each host. The initiator labels each turn's stats with its reporting
provider.

### Shared direct conversations

Negotiate `shared` and `replay` over the authenticated peer socket for
named keys. New sessioned direct requests pin the origin epoch and agent
UID. Reserve an execution topic using the normalized key label as suffix,
inserting a numeric component before it on collision. Persist the opaque
conversation ID on both hosts. Keep pre-upgrade sessions on their old lanes.

For isolated turns (including loops, their continuations and ad hoc
requests), keep the opaque execution lane private. In execution-host chat
headers show the origin topic and normalized peer label, for example
`#squid.tribe_mbp@cope*2`. Preserve pass and ad hoc markers. Preserve the
reserved numeric component when a single shared conversation matches.
Multiple origin epochs make historical recovery ambiguous. This label
does not confer shared conversation membership, local reply access, or
session reuse. Never use it as a composer target. Older turns without a
recoverable origin display `Remote @agent`.

The execution host queues both authors through the same topic and agent
FIFO. It evaluates desktop memory, code roots and provider policy at the
dotted topic. The initiating host independently authorizes its own outbound
prompts. Receiving history performs no dispatch or provider approval.

Only explicitly enrolled desktop human turns and eligible isolated children
enter the reverse feed. Verify key, origin epoch, conversation and live
agent UID for listing, reads and cancellation. Bind imported prompt,
assistant placeholder, execution identity, accounting mapping and position
in one transaction. Reuse the existing filtered event observer and durable
event cursor. Do not send native sessions, private launch instructions or
credentials. Disconnects and revocation cannot retract delivered history.

The composer reads `/config/peers/conversation` for its selected route.
Both ends consider a link connected for ten seconds after an authenticated
feed exchange. This is a liveness indication, not a delivery receipt.
See the [implemented design and limits](../plans/adr-0064-shared-conversations.md).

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
to that key’s own turns and explicitly linked desktop turns. Show a new key once and store its digest on the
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

Use the execution database epoch and remote assistant message ID as the
execution identity. Serialize the first claim and its account mapping in
one transaction. Reject a second local turn claiming that execution before
mirroring any events. An identical numeric ID in another epoch is independent.
Pin the reporting prefix when registering a new turn. Older pending rows
without a saved prefix fall back to the pairing available during replay.
Read historical provider and model fields from the recorded stats event.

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
session. Verify root memory inheritance and isolation from existing dashboard sessions. Drop the connection
before acknowledgement and during streaming, restart the client, and force
replay expiry. Assert one remote execution and one local final answer.
Exercise cancellation racing completion and a remote sync conflict.
`tests/test_remote_squid.py::test_peer_recovery` runs two isolated
instances over TLS. It covers recovery after a client kill and event-log
expiry, as well as cancellation and follow-on sequences that succeed, fail
or are cancelled. It also covers a remote loop that stops after two of three
requested passes and a two-member remote Flow handoff with per-turn usage. `test_remote_watch_grant_and_usage` covers
remote Watch agents and Flows. It also checks that agent replacement or
grant revocation stops a run before it connects.

Verify that revoked credentials, changed host identities, unknown agents,
other peers' turn IDs and recursive aliases fail closed. Check that snapshots
and live events contain no unrelated turns. Repeat the suite for each new
transport before enabling it.
