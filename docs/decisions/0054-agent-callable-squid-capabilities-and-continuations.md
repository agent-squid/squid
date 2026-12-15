---
status: proposed
date: 2026-11-01
updated: 2026-12-06
---
# ADR-0054: Agent-Callable Squid Capabilities and Durable Continuations

## Context

Squid already owns topic queues, routes, durable Flow execution, isolated-turn
sync, and watch lifecycles. Agents need a discoverable interface to use these
functions and understand their limits. This is broader than publication or
watches: a request may combine editing, review, committing, tagging, releasing,
or further work that must happen in another turn.

With ADR-0025 isolation enabled, an editing turn cannot commit its resulting
changes: they reach the backing repo only after the model process exits and
sync completes. Today users split the request into an editing prompt and a
git-only prompt. With isolation disabled, agents edit the backing repo directly
and can edit and commit within one turn. No deferred step is inherently needed.

Exposing commands and documenting that constraint cannot bridge the lifecycle
boundary. The one-shot process will not resume. Squid must persist and execute
any requested continuation itself. Conversely, a catalogue of hardcoded release
actions would duplicate repo-specific procedures that agents already understand.

## Decision

### Shared capability interface

Extend ADR-0053's shared tools surface rather than introducing a second tool
registry or scheduler. The server owns capability schemas, validation, effective
limits, scheduling, and results. CLI and MCP expose equivalent operations;
native harness integration is an adapter, not a prerequisite for CLI delivery.

Discovery reports implemented operations and current effective constraints:
topic and agent, isolation/fallback state, editable roots and backing repos,
available routes and execution modes, permissions, remaining budgets, and
blocking sync state. Distinguish supported, enabled, and currently executable.
Do not advertise planned functionality as available. Dynamic execution limits
stay current even when explanatory context uses ADR-0046's delivery cadence.

The agent interprets the user's request and chooses appropriate calls. There
is no mandatory extra planning/classification model pass on every prompt.
Squid validates every request against current state; a schema description or
model promise is not enforcement.

### Durable continuation as the first execution primitive

Allow the current turn to request a subsequent agent turn after its successful
completion and sync. Implemented CLI spelling:

```sh
agentsquid continue create --input continuation.json
agentsquid continue show <id>
agentsquid continue cancel <id>
```

An initial request contains a client request key, continuation prompt, supported
execution mode, and optional configured agent. The server derives the issuing
turn, topic, original request, and parent Flow/watch lineage from its credential;
caller-provided IDs cannot substitute another origin. The response returns a
durable ID and state, not a claim that execution already happened.

The delivered continuation slice supports one predeclared sequence of up to 30
follow-on steps per human turn. Sequence members cannot extend or change it.
The opt-in bounded route slice shares root execution budgets across nested
routes and isolated continuation sequences.
Do not invent a second route language or implicitly parse a prompt into a DAG.

Continuations are normal agent turns, not necessarily git-only. An isolated
continuation can review or edit, sync, and request another step. A continuation
explicitly intended for backing-repo Git operations makes no file edits and
uses a distinct execution mode. Release version bumps belong in an editing
turn; requested commit/push can follow its sync. Tags and releases remain
unsupported. Mode violations stop execution
before later steps become eligible; they must not silently promote a turn to
broader access. Host operations may later optimize concrete steps without
requiring a fixed catalogue of commit/tag/release actions now.

### One-time scheduling (2026-12-06)

With worktree isolation enabled, a human turn can request a one-time schedule
using MCP `schedule_create`, `agentsquid schedule create`, or a continuation
create request with `run_at`. Supply an ISO 8601 timestamp with a UTC offset
and an isolated prompt or ordered sequence. `agentsquid watch` is a CLI alias
for `agentsquid schedule`.

The schedule occupies the requesting turn’s single durable sequence and
inherits its topic, agent, and repository scope. The first step becomes
dispatchable when the requested time has arrived and the turn has succeeded
and synced. Later steps follow the normal completion and sync gates. List,
show, and cancel use the continuation queue. Legacy event-watch records are
retained without conversion to schedules.

### Completion and sync gate

Persist requests while the parent is running, but make them eligible only after
verified successful turn completion and successful sync for every participating
repo. A repo with no changes must have an explicit successful no-op result;
the absence of a worktree row alone is not success evidence. Direct execution
with isolation disabled records that sync was not applicable. Errors,
cancellation, unresolved conflicts, promotion failure, and unknown completion
block the successor. Resolving a conflict does not implicitly replay a blocked
publication request; explicit resume must revalidate its prerequisites.

Admission into the ordinary topic queue is not permission to execute against
stale state. Recheck blockers, execution mode, effective permissions, and budgets
at execution time. Reuse queue serialization and repo promotion coordination;
sync success is not an exclusive reservation of the backing repo. Discovery and
the continuation context must make intervening changes inspectable.

### Durability, ownership, and recovery

Reuse ADR-0042's durable step identities, atomic claims, message linkage, and
transactional realtime outbox where practical. Each logical continuation has
one scheduler owner; native Flow, watch, and continuation recovery must never
independently advance the same step. Extend the store or add linked records
only where the lifecycle needs information the existing model cannot represent.

Use idempotent request keys scoped to the parent turn. Identical retries return
the existing request; a changed payload with the same key conflicts. Link a
claimed continuation to its prepared chat messages before dispatch. Persist
waiting, eligible, claimed, running, successful, failed, blocked, cancelled,
and ambiguous outcomes, with explicit reasons and linked parent/child IDs.
The final SQL and state names are implementation details.

Restart recovers persisted waiting work and reconciles prepared/started work
against durable completion evidence. Never automatically replay an ambiguous
started turn: commits, tags, pushes, and external releases are not generally
safe to repeat. This provides deduplicated scheduling, not exactly-once
external side effects. A failed release after a successful push reports both;
it does not claim rollback. Resume/retry is explicit and preserves prior results.

Cancellation prevents new descendant claims and uses existing cancellation for
running turns. History deletion must not orphan runnable work: preserve ownership
and terminal evidence or cancel linked pending execution transactionally.

### Permissions and bounds

Use existing execution permissions, including trusted YOLO operation. Do not
add mandatory confirmation dialogs or a new grant system merely to schedule a
continuation. YOLO approval behavior does not bypass sync gates or budgets.
Descendants retain the original request's scope and provenance; a model-authored
continuation cannot manufacture a new human request or increase permissions.

An isolated continuation in a direct human sequence can request or re-request
review or enqueue an existing PR in its normal merge queue when the original
human request explicitly authorizes that action for that PR. The launch policy
uses recorded ownership to select the instructions for the agent. Those
instructions govern the action through the agent's existing tools. Commit,
push, and saved-task publication use their dedicated modes. Watch and Flow
retain their existing authority rules, including the recorded Watch
`external_actions` grant described below.

Watch local-work grants continue excluding commit, push, and publication.
Watch-triggered Flow descendants keep that restriction. The separately delivered
recorded-grant task publication path requires explicit activation and review;
this decision does not grant publication authority.

Configure finite maximum depth, total started turns, cumulative execution time,
and execution concurrency per root request, with topic/global ceilings. Persist
budget accounting atomically with claims; splitting into new descendants or
restarting cannot reset it. Add cost/token ceilings where reliable accounting
exists; do not claim strict monetary enforcement from incomplete telemetry.
Expired credentials stop new requests, not already accepted server-owned work;
each successor receives fresh scoped credentials and current constraints.

### Preserve the user's Git workflow

Ordinary sync leaves accumulated changes uncommitted. Neither a continuation
nor a successful edit automatically creates a user-visible commit. Commit,
tag, push, or release work occurs only within the user's requested scope.
"Commit what we have done" may cover accumulated changes across turns; do not
force a commit per turn or default every commit to the last turn's patch.
Keep turn diffs for attribution and drift review, not as mandatory commit scope.

For "edit, commit, tag, release", the agent performs file edits and checks,
schedules the appropriate successor, and ends. Squid syncs and starts it. If
further edits become necessary, another isolated turn/sync boundary is valid.
When isolation is off, tools remain available but must not force needless splits.

### Visibility

Show pending continuations, prerequisites, parent/child links, mode, remaining
limits, cancellation, and final outcomes through the shared API/CLI and ordinary
transcript/realtime mechanisms. A parent response can say a continuation was
scheduled only after durable acceptance; it cannot say the remaining work has
completed. Scheduling failure must be visible in that response.

## Alternatives

- Commit-only post-sync helper: useful optimization, but cannot express review,
  additional edits, or repo-specific release judgment.
- Unrestricted model-started routes: omit lifecycle ownership and allow loops;
  expose route execution only after durable bounds and recovery exist.
- Hardcoded publication workflow engine: unnecessary for the first release;
  normal turns already handle repository procedures.
- Prompt-only continuation: cannot run after the one-shot process exits.

## Consequences and scope

This adds durable orchestration, so it warrants a phased implementation and
failure/restart testing. It reuses existing queues and Flow concepts rather
than replacing them. Branchless isolation is not an OS security sandbox;
backing-repo access is possible today. Prompt instructions and post-run checks
must not be described as prevention of arbitrary shell side effects. Any
stronger mode enforcement requires an actual execution boundary.

This ADR remains proposed. An opt-in [first CLI/HTTP slice](../continuations.md)
implements one predeclared sequence of up to 30 follow-on steps per human turn,
enabled automatically by
`worktree.enabled` without a separate continuation option. An explicitly opt-in
[bounded route slice](../routes.md) adds same-topic immediate routes, shared
descendant budgets and an optional native MCP adapter. Broader operational
discovery, general routes and budgets outside managed route roots remain pending. See the [implementation plan](../plans/adr-0054-agent-capabilities-and-continuations.md).

### Completion recorded on 2026-11-07

Milestone 4 is complete for `isolated`, `backing_git`, `task_review`, and
recorded-grant `task_publication`; milestone 5 is complete for explicitly opt-in
same-topic immediate routes and the optional native MCP adapter. Restart and
duplicate-request acceptance (scenario 6) is also complete, including fresh-process
recovery at thirteen continuation boundaries and around push and PR creation.
The implementation plan records **1,778 passing Python tests** after the final
claim-lock fix and acceptance expansion, with links to the supporting tests.
This is recorded validation evidence, not a new test run for this documentation
update.

Task publication requires an explicitly activated human publication scope and a
separate successful read-only `task_review` before terminal host-run publication;
local-work watch grants do not authorize it. See [task publication](../task-publication.md).
Completion of these supported subsets does not complete the broader ADR, enable
production configuration, or authorize publication. General routes, broader
operational discovery, budgets outside managed roots, and tag/release execution
remain outside the delivered scope.

### Read-only agent history (2026-11-21)

History search and fetch are available to eligible one-shot turns independently
of worktree isolation and continuation settings. Squid issues a turn-scoped,
read-only credential when a continuation credential is unavailable.

Owner-started turns and flows can read across all topics by default. Watch runs
and agent-launched routes can read their issuing topic and its descendants.
See [agent history search](../continuations.md#read-only-agent-history-search)
for scope options and credential availability.

## References

- [ADR-0025: isolation and uncommitted sync](0025-per-turn-worktree-isolation.md)
- [ADR-0042: durable Flow execution](0042-durable-squid-flow-execution-store.md)
- [ADR-0046: runtime context delivery](0046-layered-runtime-and-user-context-injection.md)
- [ADR-0053: shared tools and watches](0053-persistent-watches-and-shared-agent-tools.md)


### Explicit external-action scope (2026-11-16)

The human-authenticated watch execution grant now accepts optional
`external_actions`, describing explicitly requested actions and destinations
such as issue replies, Slack messages, or email. This updates the local-only
restriction for those recorded actions without introducing provider-specific
workflow actions or per-send confirmation. Omitted scope retains local-only
behavior; external observations cannot grant or expand authority. Existing
budgets, expiry, revocation, and descendant authority checks still apply.
Git/publication restrictions and separate task review remain unchanged.

Watch setup can propose a scope extracted from the original request and show it
alongside the watch proposal. The existing authenticated execution-grant action
can adopt that exact scope. Only the recorded grant authorizes later execution.

The scope is delivered as agent instructions, not an enforced tool allowlist.
Outgoing message-ID tracking and deterministic self-event suppression are not
implemented. See [watch authorization](../watch-authorization.md#explicitly-requested-external-actions)
for setup and limitations.
