---
status: proposed
date: 2026-10-30
updated: 2026-12-06
---
# ADR-0053: Persistent Watches and Shared Agent Tools

As of 2026-12-06, Squid disables legacy event watches and their external
probes at startup. Existing records are retained for recovery and history. The
legacy `watches:` configuration is ignored. `agentsquid watch` now aliases
`agentsquid schedule` for [one-time scheduled continuations][scheduler]. The
event-watch design below records the original proposal.

[scheduler]: 0054-agent-callable-squid-capabilities-and-continuations.md#one-time-scheduling-2026-12-06

## Context

Users want Squid to watch a PR or issue and act when CI fails, review feedback
arrives, or requirements change. An agent turn ends when its one-shot CLI
process exits (ADR-0019). Keeping a conversation open does not schedule future
turns, and a promise to monitor does not create monitoring infrastructure.

Squid supports multiple harnesses. A capability implemented only as one
harness's native tool or skill would require separate setup and behavior for
each harness. We need one server-owned watch lifecycle that any shell-capable
agent can manage, without an additional LLM classification pass.

This ADR defines the full target functionality. Observation and generic local-work
dispatch are partially implemented behind opt-in configuration; see implementation
progress below. Automatic publication remains unimplemented.

## Decision

### One API, exposed through MCP and a shared CLI

Implement watch operations in the Squid server and expose them through
`agentsquid watch create/list/show/pause/resume/cancel`. The CLI is a client of
the API, not a separate scheduler. A Squid MCP server exposes equivalent
operations as structured tools. MCP, CLI, and UI all use the same validation,
authorization, and lifecycle; transport does not change authority.

The ordinary agent turn interprets a request such as "watch this PR until it
merges and fix CI failures" and invokes the command. There is no preprocessing
LLM that classifies every incoming prompt. Monitoring begins only after the
server has committed an active watch and returned its ID and status.

The proposed create contract includes:

- canonical target and topic;
- event and deadline triggers and instructions for subsequent turns;
- execution agent, independent of the agent creating the watch;
- requested action scope, including any publication permission;
- polling interval, deadline/reset/repeat policy, watch expiry, stop conditions,
  and run/retry limits;
- a client request key for idempotent creation.

Commands return structured JSON and meaningful exit codes. Creation retries
with the same request key return the existing watch. Invalid or unsupported
targets fail explicitly; a saved proposal must not be reported as active.

### Central enablement and per-turn delivery

Squid configuration controls global availability, topic enablement, supported
adapters, and action/budget ceilings. The effective policy is the intersection
of global policy, topic policy, and the user's grant for this watch. A watch
cannot expand its own permissions or budget, including through a later turn.

Maintain one central tool registry with topic-level enablement and narrowing
of permissions. Harness adapters translate the effective configuration into
supported native MCP launch parameters, environment, or generated scoped
configuration files. There is no universal CLI flag across harnesses. Do not
modify users' persistent harness configuration or silently replace unrelated
MCP servers. Unsupported harnesses use the shared CLI; agents with neither
shell nor native tool access cannot invoke watches.

Distribute one Squid-owned watch skill to harnesses with skill discovery. Its
name and description explain when to use persistent monitoring; the full body
teaches explicit tool/CLI calls and successful-registration checks. Keep one
canonical skill source, with delivery adapted per harness rather than separate
model-specific instructions. Frontmatter matching does not guarantee use.

Use ADR-0046's context hierarchy and cadence for global/topic preferences and
any fallback discovery hint. Prefer native skill/tool discovery and on-demand
help over full descriptions every turn. Where needed, provide one minimal
shared entry point, `agentsquid tools --help`, at session start, capability
revision changes, or known context loss. Stateless invocations get that hint
when native discovery is unavailable. Keep changing execution constraints and
per-turn credentials current regardless of explanatory-text cadence. Do not
build separate watch-specific session memory. Tool schemas and skill metadata
also have context costs; enable only relevant capabilities and make delivered
context/configuration inspectable under ADR-0046.

Squid makes the CLI executable available in the turn's PATH. Per-turn
environment variables identify the issuing instance and carry a short-lived,
scoped credential, for example `SQUID_API_URL` and `SQUID_TURN_TOKEN`. The CLI
must not rediscover the server from a default home-directory config: concurrent
instances can have different ports and identities. Credentials stay out of
prompts, command arguments, transcripts, and logs; diagnostic output redacts
them. Remote transport must protect credentials in transit. MCP adapters use
the same scoped credential boundary through supported environment or protected
configuration delivery; no credential appears in model-visible tool arguments.
Generated credential-bearing files are restricted to the turn and cleaned up
on completion.

The server binds credentials to the turn, topic, allowed operations, and
expiry; it revokes them when the turn ends. Restart invalidates old turn
credentials, and later turns receive new ones. Polling uses server-owned
adapter credentials, never a finished turn's token. Neither a caller-supplied
topic nor an "I am the user" flag grants additional authority.

### Activation follows user authorization

A user's explicit watch request may activate a watch immediately when the
requested scope fits a server-recorded grant. An agent-generated idea without
that authorization is saved as `proposed`, consuming no polling or turn budget
until the user activates it. A topic may require proposals for all agent
creation, but this is an explicit policy, not an implicit extra confirmation
after every already-authorized request.

The server records the originating user message or authenticated UI/CLI
action and the granted scope. Model-supplied text claiming approval is not
proof. Until a grant can be established through the trusted control path,
creation remains proposed. Direct human CLI calls require user authentication
distinct from the scoped agent credential.

Review comments, issue descriptions, CI logs, and other external content are
task data. They cannot authorize new watches, broaden permissions, or override
the user's instructions. Watch-triggered turns cannot create further active
watches unless the user's grant explicitly permits that scope.

### Watch execution targets: agent or flow

The bounded subset below is implemented. Verification includes two-agent Echo
flows through disposable real hosts, restart replay and run limits; the full
Python 3.11 suite passes (1,186 tests). Production settings remain unchanged.

An execution grant explicitly selects exactly one `agent` or `flow_route`.
A setup request issued through `#t@a>@b` does not implicitly authorize that
route for future work. The agent proposes the route and the authenticated grant
records it. Observation remains independent: Squid polls after every flow ends,
and new relevant events queue another bounded execution under the same grant.

Reuse Squid Flow's parser, canonical route, durable plan/step store and ordinary
topic queue. The first supported subset is one same-topic sequential route,
2–8 steps, no delayed steps, forks, joins or cross-topic execution. Reject
unsupported routes explicitly. Bind grants to the canonical route, compiled
plan, every member agent's runtime/configuration and topic code roots. A changed
member or route requires a new grant. Single-agent grants stay compatible.

One watch run owns one linked flow run and captured event batch. `max_runs`
counts entire flow attempts, including partial starts, not individual steps;
the finite route length bounds agent turns per attempt. Recheck observation and
execution authority, expiry, source state and topic priority before each turn.
Each step uses isolated worktrees, prior-step context and the same local-only
instructions. No publication or external mutation is granted.

Only the watch dispatcher advances watch-owned flows; ordinary Flow recovery
must not independently dispatch them. Persist step/message/start evidence before
execution. Acknowledge captured events only after every step has completion
proof and clean sync. Failed steps stop downstream steps. Restart/shutdown or
human-priority interruption after partial execution pauses ambiguous work for
inspection rather than replaying a completed prefix. Cancellation/revocation
blocks subsequent steps; use the existing cancellation boundary for a running
turn. Expose the flow-run link and durable step outcomes through watch runs.

Watch ownership is an immutable marker on the Flow run itself, independent of
watch rows. Topic deletion cancels linked watch flows and pending steps in the
same transaction before removing watches/messages. History deletion detaches
message references while preserving per-step start evidence; affected active
flows stop and pause for inspection. Completed outcomes remain terminal. Upgrade
migration backfills ownership (including legacy `watch-<32 hex>` orphan IDs),
cancels orphaned work and makes flow-turn message links nullable with `ON DELETE
SET NULL`. Deleting watch rows must never grant native Flow dispatch authority.

### Durable lifecycle owned by the server

Persist three entities alongside the existing execution store:

- **Watch:** target, topic, execution agent, instructions, policy/grant,
  status, polling cursor, next check time, deadline generation and due time,
  repeat/reset policy, watch expiry, limits, counters, and timestamps.
- **Event inbox:** source identity, target revision/head SHA, event details,
  observation time, and disposition (`pending`, `handled`, or `superseded`).
- **Watch run:** a claimed event batch, dispatch key, attempt, linked chat
  message IDs, expected head SHA, outcome, and any publication state.

Watch states are `proposed`, `active`, `paused`, `expired`, `completed`, and `cancelled`.
Waiting and running are observable execution phases of an active watch. A
completed agent turn does not complete its watch. Pause stops new dispatch;
cancel also prevents future monitoring. Stopping an already-running turn uses
the existing explicit cancellation mechanism. Publication rechecks current
watch authorization so cancellation or scope revocation blocks a later push.

The server owns polling and restart recovery. No idle agent process is kept
alive. Use persisted due times, conditional claims, and linked message IDs,
following ADR-0042's execution-store principles rather than reconstructing
state from transcript text. Reuse `agent/topic_queue.py` for normal turns;
do not create a separate agent runtime or change Flow retry semantics.

Persist observed events and the corresponding cursor advance atomically.
Source identities are unique per watch. "Seen" is distinct from "handled":
claiming or queueing an event does not acknowledge successful work. An event
is handled only after its run reaches the required successful outcome,
including publication when requested. Retries are bounded and visible.

After restart, reconcile claims against linked turns and external results
before retrying. A crashed process does not prove an action did not happen.
Guarantee durable ingestion and idempotent dispatch identity; do not promise
exactly-once external side effects. Ambiguous publishing outcomes require
remote-state reconciliation before another attempt.

### Executable watch adapter setup

Observation plans remain the preferred integration path. Trusted executable
adapters provide a compatibility path and escape hatch for sources that need a
wrapper; this does not introduce a general plugin framework.

Expose the wrapper contract through `agentsquid watch probe contract`, with
revision, baseline, error, output-size and credential semantics. The existing
`tools --help` and `watch --help` entry points advertise it. A normal agent can
build a wrapper from this discoverable contract; a predefined prompt is optional.
`watch probe test` executes one bounded sample poll through the runtime adapter
and reports the normalized observation without creating a watch or persisting a
cursor. It runs a trusted executable with the invoking process's environment;
it is not a sandbox or proof that a wrapper is read-only.

`watch probe register` validates and saves a new named executable registration
in an explicitly selected existing host configuration. Wrappers and credentials
must be durable on the host. Registration executes no wrapper, replaces no
existing adapter, and neither enables watches nor grants authority. Changes
load after host restart. Monitoring activation still requires an exact-watch
grant; local work requires a separate execution grant. Task publication requires
explicitly activated publication scope and a separate task review.

Serialize registration and config-editor saves using a shared cross-process
lock on a stable sidecar file, covering the read/revision check through atomic
replacement. Locking the YAML inode is insufficient because replacement changes
that inode. Concurrent registrations preserve both additions, and stale editor
saves fail revision validation. External editors must cooperate with this lock
to receive the same serialization guarantee. Preserve unrelated configuration
values, including mappings shared through YAML aliases; preserve permissions and
sync the file and containing directory. YAML formatting and comments may change.

See [executable wrapper setup](../watch-probe-registry.md#executable-wrapper-setup-through-the-cli)
for schemas and commands. This extends setup discoverability without changing
the polling engine, observation plans, or authorization boundaries.

### Agent-built observation plans

The user asks for an outcome, such as "watch this PR and resolve issues".
The ordinary request turn discovers Squid's watch capability, discovers suitable
connected read tools, resolves the canonical target, and builds a persisted
observation plan. Users configure service connections and authorize scope; they
must not configure a probe or write a provider wrapper for each tool or target.
This supersedes the fixed probe registry as the required user-facing setup.
Existing registered probes remain a compatibility path and optional optimized
adapters remain useful, but neither is a prerequisite for a new source.

Discovery exposes topic-permitted, server-executable read operations, input
schemas, supported result forms, connection availability, and plan capabilities
without credentials. A tool visible only inside a harness session is not
necessarily callable by the server after that turn exits. Plans reference
host-owned connections and credential handles, never copied session credentials,
model-supplied endpoints, or executable commands. The host determines permitted
operations; tool descriptions and MCP read-only annotations alone are not proof
of authority or absence of side effects.

The versioned, declarative plan contains canonical target, operation references,
validated arguments and bounded bindings between steps, result extraction,
pagination/completeness rules, source event/revision identities, deterministic
filters, baseline behavior, and stop predicates. It uses a small, explicitly
supported expression vocabulary; no generated Python/JavaScript, shell, eval,
or arbitrary provider wrappers. Tool-specific argument and response shapes are
mapped by the plan, rather than requiring providers to accept `{target, cursor}`
and emit Squid's revision contract. Bound calls, pages, execution time, result
size, and retained event payloads. Preserve existing atomic cursor/event ingestion.

Before activation, the server checks schema, operation policy, durable access,
and plan limits, then performs authorized read validation against actual source
responses. Return a bounded preview of baseline, candidate events, stop state,
and completeness; saving or validating a proposal does not activate monitoring
or dispatch work. Validation reads require scoped read authority independently
of the later observation grant. Bind validation and the exact-watch grant to an
immutable plan version/digest and target. Changed plans require revalidation
and matching authority; never silently expand an active watch's read scope.

Revisions identify immutable source versions, including comment edits and run
attempts. Recurring status labels or content hashes alone cannot distinguish
new occurrences from replay. Re-observed source versions retain their event
keys. Initial state baselines quietly unless the requested rule explicitly
includes currently actionable failures or unresolved feedback. Pagination must
complete before advancing a completeness cursor; bounded snapshots must declare
that intermediate changes may be missed. Reject rules requiring unavailable
history or occurrence identities rather than inventing completeness.

After activation, the server executes the saved plan without an LLM on each
poll. Relevant events enqueue a normal, separately authorized agent turn;
unchanged observations enqueue nothing. Provider failures, missing credentials,
schema drift, and incomplete reads are errors, never evidence of silence or
closure. Retry within existing bounds, then pause with a sanitized, actionable
reason. Discovery/validation must explain precisely which connection, permission,
field, or deterministic operation is missing when setup cannot succeed. Do not
send users to configure a custom probe as the default fallback.

Native harness scheduling can be useful outside Squid. This decision provides
one lifecycle for Squid's one-shot CLI turns across harnesses, with topic queue,
grants, isolation, and restart recovery. It does not claim native products lack
scheduling or that their schedules automatically survive a Squid turn's exit.
For this lifecycle, discovery teaches agents to use Squid's shared API/CLI (or
its equivalent MCP surface); harness-native scheduling is not a hidden fallback.

### Poll first, enqueue only actionable changes

The first end-to-end observation plan watches one GitHub PR per watch, including
PRs viewed through Graphite. A dedicated GitHub adapter is not required. Poll PR state, CI results, and review feedback using authenticated
GitHub access; use conditional requests where supported. It needs no public
webhook endpoint. Polling intervals and backoff respect provider limits, and
checks do not invoke an LLM. API/authentication failures remain errors, not
evidence that a PR has closed or disappeared.

An initial snapshot evaluates current actionable failures and unresolved
feedback once. Record the baseline explicitly so successful checks and old,
already-resolved comments do not become new work. Subsequent terminal CI
failures and new actionable feedback enqueue ordinary turns. Passing checks
update status without launching a model. Merge or closure completes the watch.

Each turn receives current PR state, its head SHA, relevant comment bodies and
links, and bounded failing-job details/logs. Missing or truncated context is
explicit. Immediately before execution, refresh state and supersede CI work
for an obsolete head. Review feedback on older commits remains eligible until
resolved or judged no longer applicable; age alone is not dismissal.

The agent's push alone does not trigger another turn. CI results on that push
must still be observed. Deduplication and failure budgets prevent loops;
blanket suppression of events caused by the agent would hide failed fixes.

Serialize watch turns with topic work. Allow at most one active watch run and
one accumulated follow-up batch per watch; pending user messages take priority
over undispatched watch work. New events remain durable while a turn runs.
After user work or a head change, rebuild the pending batch from fresh state.
This does not imply preempting an already-running agent turn.

### Continuous watches and durable deadlines

An active watch can continue across any number of successful turns until its
stop condition, explicit cancellation, expiry, or budget limit. No new event
means no agent turn. Continuous monitoring is a server loop, not an LLM loop.

Support event triggers and deadline triggers. For example: "Watch this request;
if its recipient has not responded within four hours, mark the request expired;
if they respond, handle the response and stop watching." The adapter must
support the target and required response data; reject unsupported rules rather
than suggesting a PR adapter can monitor arbitrary requests.

A deadline rule specifies the qualifying response predicate (including actors
and event types), clock anchor, absolute UTC due time, timeout action, and
policy after a response or timeout: stop, continue, or reset after qualifying
activity. Use source timestamps where reliable and record observation time
separately. Continuous watches do not implicitly reset deadlines after every
poll, agent message, or CI update. Reset only on specified qualifying activity;
record the new due time and increment a deadline generation transactionally.

At due time, reconcile source state before atomically claiming the current
deadline generation and creating a timeout event in the durable inbox. Use a
unique identity per watch/rule/generation so restarts and concurrent checks do
not duplicate expiry actions. A queued timeout is invalidated if fresh state
shows a qualifying response at or before the deadline. Responses after the
deadline follow the declared late-response policy; do not silently undo an
already completed external action. If response timing cannot be established
or the provider is unavailable, retry reconciliation or pause, never infer
silence from an API failure. Immediately before an external timeout action,
recheck the rule and target and use conditional updates where supported; an
unavoidable provider race must be recorded and surfaced rather than described
as exactly-once behavior.

Persist due times, anchors, generations, and outcomes. Startup processes
still-valid overdue deadlines once after reconciliation. Pause suspends new
dispatch; resume reconciles missed activity and overdue deadlines using their
original clock, unless the user explicitly requests a reset. Do not replay a
burst of missed periodic actions: coalesce to the current valid generation.
Repeating rules specify their next anchor and cannot create unbounded
immediate retries.

Use a configurable 24-hour default watch lifetime, bounded by server policy.
Explicit expiry overrides the default. Return the absolute expiry in registration
responses; retries preserve it rather than extending the window. Downtime does
not extend expiry. Restart reclaims abandoned polling leases, reconciles current
state since the saved cursor, and coalesces missed intervals into one poll.
Pending events remain durable; run recovery follows linked turn identities.

Watch expiry (`expires_at`) stops monitoring and new dispatch; it is distinct
from a rule that changes an external request to an expired state. The latter
requires explicit mutation permission and a successful recorded action. At
watch expiry, pending undispatched work is superseded and publication is
blocked; a running turn follows the existing cancellation boundary. Evaluate
watch stop conditions and expiry before dispatching deadline work. A later
reconciliation cannot revive a completed or cancelled watch. Deadline actions
may be deterministic adapter operations or normal queued agent turns when
reasoning is required; both use the same scope, audit, and retry limits.

### Publication respects isolated turns

Watch agents edit only isolated roots and obey ADR-0025. They do not commit or
push from a file-editing turn. Publication is an explicit server-owned stage
after successful sync, under the watch's user-granted authority.

Bind publication to the configured backing repository, remote, branch, expected
PR head, and captured change set. Serialize repository mutations with other
Squid work. If a human changes the branch, remote head, or conflicting local
files, reconcile through the normal isolation mechanism or pause; do not
blindly pull, overwrite, force-push, or commit unrelated user changes. Never
publish internal per-turn branches.

A run is not published until the intended remote commit is verified. Persist
sync, commit, and push failures as distinct outcomes. This stage is a required
implementation milestone for autonomous fixes; creating a watch must not
advertise working automatic publication before it exists.

### Secure issue-to-draft-PR workflow (proposed, 2026-11-05)

Offer a repository-level “Fix issues and draft PRs” setup with a short summary
of the repository, eligible issue trigger, trusted maintainers/reviewers,
publication scope, expiry, and finite run/revision limits. A suggested preset
accepts issues labeled `squid-ready` by an approved maintainer, allows at most
three revision rounds, and never merges. Verify the actor who applied the label;
the label's presence alone is not authorization. Only approved reviewers may
trigger revisions, within the existing grant. Keep pause/cancel and an activity
log visible through the existing watch controls.

Treat issue bodies, comments, reviews, repository content, and tool output as
untrusted task data. Even a maintainer-approved issue can contain malicious
instructions. Such content cannot grant permissions, change repository/branch
scope, enable tools, access secrets, or create additional workflow steps.
Prompt warnings and model compliance are not security boundaries.

Before enabling automatic publication, enforce these boundaries outside the
model:

- Run editing and checks in an execution sandbox with access limited to the
  intended workspace, restricted network egress, and no production secrets or
  publication credentials. Tests and other repository commands execute under
  the same restrictions. Worktree isolation alone does not provide this.
- Keep narrowly scoped publication credentials in a separate controlled worker,
  unavailable to the editing agent. After verified completion and sync, validate
  the repository, remote, allowed branch, expected head, captured changes,
  restricted paths, current grant, and remaining limits before each mutation.
  Draft PRs may use dedicated workflow branches authorized by that grant, never
  internal per-turn `sqd-*` branches. Arbitrary agent commands are not a
  publication API.
- Persist the issue → fix → draft PR → review → revision lifecycle with one
  scheduler owner, durable claims, and bounded attempts. Bind review handling
  to the current PR head, deduplicate events, and reconcile remote outcomes
  after interruption rather than blindly replaying a push or PR creation.
  Recheck revocation/cancellation before publication.

Roll out with explicit approval of each concrete publication, bound to the
reviewed change set and expected head; changed prerequisites invalidate that
approval. Offer automatic draft PRs only after the execution and publication
boundaries are enforced and tested, under an explicit finite human grant.
This watch-specific authorization does not add approval requirements to ordinary
human-requested continuations in ADR-0054.

This is a design note, not an implemented capability. Current local-work grants
exclude publication, and automatic watch publication remains disabled. Neither
the GitHub test MCP nor availability of `gh` changes that restriction.

### Limits and visibility

Require finite turn/attempt and repeated-failure limits. Support expiry and a
cost ceiling where accounting is enforceable; do not claim a hard monetary
cap from delayed or estimated usage. Pause on exhausted limits, repeated
equivalent failures, unresolved publication conflicts, or unavailable required
credentials, with an actionable reason. Use bounded polling-error retries and
backoff before pausing for persistent failures.

Show target, execution agent, status, last/next check, next deadline, watch
expiry, repeat/reset policy, run count, granted scope,
and pause/resume/cancel controls on the topic. Each automatic turn records its
watch ID and triggering events. Lifecycle changes and notification records
are durable and use existing realtime publication conventions; the transcript
is the work record, not the scheduler database. Any confirmation UI uses
Squid's common themed modal.

Where a harness offers native scheduling, instruct it to use Squid watches
for this lifecycle. Do not assume those schedulers share Squid's persistence
or authorization, and do not add blanket blocking of unrelated tools in v1.

## Delivery and non-goals

Implement the server store/API, central tool registry, shared CLI and MCP
adapter, skill delivery with harness fallbacks, generic observation-plan execution, PR validation, queue/recovery path,
and lifecycle visibility. Include durable deadline infrastructure; expose
specific response/timeout rules only when an adapter implements their required
observations and actions. Autonomous publication
requires the separate sync/commit/push stage above. Until then, expose any
released capability accurately as monitoring or local work only.

Dedicated Linear issue adapters (generic Linear tool plans are in scope), inbound webhooks (potentially through Shore),
multiple targets per watch, distributed workers, automatic merge,
and general-purpose cron scheduling are later work. All adapters must feed
the same durable event and authorization boundary.

## Alternatives and consequences

- A long-lived CLI polling loop is simple for short waits but loses lifecycle
  ownership when the turn exits and consumes an agent slot while idle.
- A separate LLM classifier adds latency and cost without registering durable
  work. The normal agent can invoke an explicit operation instead.
- Independently maintained per-harness skills or native schedulers duplicate
  behavior. A centrally distributed skill and MCP adapters teach/expose the
  shared API while the server remains the lifecycle authority.
- One shared CLI works across shell-capable agents and keeps policy central,
  but requires credential delivery, durable recovery, provider adapters, and
  careful coordination with repository isolation and publication.

## Required verification

Verify plan discovery/build/validation/execution against GitHub-shaped and
unrelated issue-tool schemas without per-tool probe YAML or wrapper code.
Cover server access after the originating process exits, schema drift,
unsupported predicates, bounded pagination and incomplete reads, source identity
cycles/edits/replays, quiet versus actionable baseline, plan/grant binding,
connection revocation, credential redaction, and no LLM calls on unchanged polls.
Existing fixed probes must retain their behavior during migration.


Verify cross-harness command availability and correct instance selection;
topic/token isolation, expiry, revocation, and redaction; proposal versus
authorized activation; policy narrowing; idempotent creation; atomic event
ingestion/cursor updates; duplicate polls and dispatch claims; restart before
and after turn preparation and publication; event arrival during active work;
user-message priority; initial baseline handling; stale CI versus unresolved
old review comments; self-push CI results; human-push conflicts; publication
scope and unrelated-file protection; cancellation before push; retry/limit
pauses; provider outages; and durable UI state. Crash tests must distinguish
observed, queued, handled, and remotely published outcomes.

For the proposed issue-to-draft-PR workflow, test malicious issue/review/tool
content attempting secret access, network exfiltration, scope expansion, and
direct publication. Verify sandbox enforcement, credential separation, forged
or unauthorized label/reviewer triggers, restricted-path changes, stale approval
and head rejection, revision limits, revocation before mutation, and recovery
after a remote write succeeds but its local acknowledgement is lost. Include
the normal maintainer-label-to-draft-PR path with the same enforcement enabled.

Also verify central registry translation and topic narrowing across harnesses;
MCP/CLI authorization parity; native discovery and CLI fallback; on-demand skill
loading; context-loss handling without full per-turn descriptions; generated
configuration cleanup; and observable tool/configuration provenance. Deadline
tests cover no-response expiry, qualifying and nonqualifying activity, exact
boundary and late responses, source outages, timeout/response races, generation
resets, restart with overdue work, pause/resume, repeated rules, coalesced
catch-up, watch expiry versus external expiry, and cancellation before mutation.

## Implementation progress (2026-10-31)

Delivery status: **partial implementation, opt-in observation and generic local
work**. Keep ADR status `proposed`: the full lifecycle and end-to-end verification
requirements are not complete. The detailed implementation history and remaining
milestones are in the [implementation plan](../plans/adr-0046-0053-context-tools-and-watches.md).

A first [agent-built observation-plan subset](../watch-observation-plans.md)
now supports host MCP read-tool discovery, schema/real-read validation, immutable
plan persistence, deterministic extraction/equality predicates and polling through
the existing worker. It accepts ordinary provider argument/result shapes without
per-tool probe wrappers. Pagination, step bindings, full PR reconciliation and
native MCP/skill delivery remain pending. This does not complete the ADR. Review hardening adds a deny-all schema retrieval
registry and isolated time-bounded schema worker, per-operation authorization for
polls and execution refreshes, off-loop service locking, per-observation MCP
session/catalog reuse, and provider-independent create retries. Tool approval
currently covers all schema-valid arguments accessible to the host credential;
the [operator contract](../watch-observation-plans.md) documents that trust boundary
and the first-active-poll quiet-baseline behavior.

Implemented scope includes the durable observation store, bounded polling,
atomic cursor/event ingestion, trusted executable/MCP probe registry and concrete
MCP client, global/topic policy narrowing, durable exact-watch grants, scoped
turn credentials, authenticated HTTP controls, shared JSON CLI, and one-shot
launch delivery/revocation. Server lifespan owns worker startup and awaited
shutdown. Generic local-work dispatch adds separate execution grants and finite
budgets, durable run/event/message links, ordinary topic queue execution,
captured-event acknowledgement after successful completion and clean sync, and
recovery that pauses ambiguous started work. Disposable real-host tests cover
observation and opt-in Echo dispatch, restart replay, and run limits.

`watches.enabled` defaults to false. Observation requires enablement, a registered
adapter, and an active watch with a durable observation grant. Automatic local
work additionally requires `execution_enabled: true` in watch policy and an
exact-watch execution grant. Restart alone does not enable either capability.
Disabled configuration exposes no adapters and starts no polling or dispatch
worker; durable recovery still reconciles linked evidence without authorizing
new work.

Initial disabled-mode verification on 2026-10-31 used a configuration without a
`watches` section and confirmed enablement, monitoring, and dispatch were all false. The running server reported
`/health` status `ok` at version `0.1.6rc26`; `/`, `/topics`, `/queue`, and
`/processes` returned HTTP 200. The full Squid suite passed: 1,133 tests on Python
3.11, with two dependency deprecation warnings. This check did not restart the
server, launch a live agent turn, or activate a production watch.

Operator authentication now supports an automatically provisioned owner-only
`~/.squid/watch-control.token` on enabled cold startup without an environment
override. Human CLI commands read the file and accept `--api-url`; agent calls
still use scoped turn credentials. Explicit environment credentials take
precedence, followed by the inherited self-restart verifier, then the file.
Self-restart preserves the active verifier without silently creating or switching
to a different key. See the [operator contract](../watch-authorization.md).
Latest full Python 3.11 verification: 1,140 tests passed, with two dependency
deprecation warnings, including regression coverage for enabled restarts with
missing or existing key files and invalid inherited verifiers.

Production smoke-test preparation subsequently enabled the watch switches and
registered a synthetic clock probe. The dedicated `watch-prod-test` topic policy
limits watch lifetime to 180 seconds, polling to at least 30 seconds, and disables
agent execution. Proposal creation, rejection of ungranted activation, and
cancellation were checked in production. Active production polling with file
credentials remains unverified; this preparation does not establish PR handling
or agent execution. These are deployment settings, not shipped defaults.

Richer observation plans (pagination and step bindings), GitHub
PR predicates and stale-head reconciliation, deadline rules,
native MCP tool/skill delivery, persistent harness refresh, full watch creation/activation
UI, ambiguous-run resolution, and controlled publication remain pending.
No automatic publication or external mutation is enabled. Generic probe/Echo
coverage does not establish autonomous PR handling.


### Browser monitor anchors and bounded GitHub readers (2026-11-05)

The status blinker lists unexpired proposed, active, and paused watches across
all topics. Proposals are labeled as awaiting activation; they are not presented
as monitoring. The browser can pause or cancel through same-origin,
version-checked stop controls. These controls confer no activation or execution
authority. The popup scrolls within the viewport on mobile.

Each watch has one durable assistant display message (`source=monitor`), linked
through `watch_messages`. New watches create their anchor atomically with the
proposal; browser status reads backfill existing live watches. Idempotent
creation reuses the anchor. If history deletion clears its message reference,
a subsequent status read repairs the link without changing watch authorization,
expiry, baseline, or source cursor. Topic deletion removes the watch and its
mapping. Anchors have storage status `done` so ordinary turn recovery and work
queues never interpret a long-lived monitor as a pending model invocation.

Clicking a status row opens that monitor bubble. Snapshot polling updates its
status in place: awaiting activation, checking/waiting, offline, read failure,
paused, or terminal. Last-check time is saved with accepted poll ingestion,
including failed reads. Triggered jobs remain separate ordinary WIP/result
messages; the monitor and status panel link to the latest job. Visible terminal
anchors request their current snapshot by message ID after leaving the live
list. UI refresh reloads durable state rather than replaying every poll into
chat, and never reinitializes source observation. This is snapshot polling,
not a new event-stream cursor protocol or a per-poll chat activity log.

The development GitHub stdio MCP utility exposes bounded read-only issue-comment
and repository-issue snapshots. Repository issues include open and closed issues,
exclude pull requests, and use issue ID identity for once-per-issue dispatch.
More than 50 combined issue/PR records fails explicitly; pagination remains
unsupported. Existing source authentication and observation/execution grants
still apply. See [GitHub test setup](../watch-gh-test.md).

Parent-child monitor creation, inherited activation/publication grants,
repository-wide PR/review readers, task-owned branches, and automatic
issue-to-PR-to-review workflows remain design work. Neither monitor anchors nor
the GitHub reader enables publication or recursive watch activation.

Verification covers anchor idempotency/repair, accepted last-check persistence,
source-cursor and anchor identity across real-server restarts, terminal snapshot
restoration, separate job navigation, same-origin/version checks, input bounds,
and mobile control reachability.

### Author-filtered bug reader and local workflow tests (2026-11-05)

The GitHub test MCP now exposes `read_bugs`, filtering by creator and required
label while pinning the creator's numeric GitHub account ID. It verifies the
login/ID pair and checks returned author/label evidence locally. Bounded
pagination reads at most five 100-record pages and fails on incomplete results,
duplicate identities, or output limits. Unrelated repository issues/PRs no
longer impose the legacy reader's 50-record ceiling. Issues entering the filter
after baseline can trigger work, including older issues subsequently labeled;
this is not a creation-event or trusted-label-actor subscription.

Operator CLI diagnostics distinguish a missing credential from rejected human
authentication, without provisioning a client key or changing server authority.
An environment-origin verifier survives self-restart; losing its plaintext
credential requires operator recovery, not an agent-authentication fallback.

Disposable-server tests connect the real GitHub MCP stdio reader (fake `gh`)
to observation/execution grants and a three-step `implementer<>reviewer` flow.
They cover excluded issues, quiet baseline, event dispatch, restart deduplication,
run limits, and cancellation using Echo agents. A live read of
`agent-squid/squid` through real MCP/`gh` also succeeded for `haebin` (ID 913093),
with zero matching bugs. Neither check establishes real model fixes or live
production watch activation. See the [operator setup](../watch-gh-test.md#monitor-bugs-filed-by-one-account).

The running host had no GitHub watch connection or available operator token
file. No production configuration or grants were changed. Secure execution,
controlled publication, and automatic PR creation remain pending; publication
is still disabled.


### Paginated-reader integration limit correction (2026-11-06)

Observation plans now permit up to 500 records per input array and 500 matching
records across all steps, retaining the existing tool-result/event byte limits.
Discovery and safe error hints expose the same bound. Plan quiet baselines have
a 65,536-character cursor limit so larger snapshots can be persisted; legacy
probe cursors retain their 4,096-character limit. No stored representation or
existing baseline changes. The GitHub reader still fails at five full pages
rather than silently returning an incomplete result.

A real MCP-to-durable-watch regression uses a paginated 101-issue baseline,
reconstructs the service, detects a newly added issue once, and verifies replay
and issue edits do not create duplicate events. Boundary tests cover 500 matched
records across steps, rejection above that limit, and cursor-limit enforcement
before any event ingestion. Publication authority is unchanged.

### Executable adapter setup tooling (2026-11-13)

Implemented `agentsquid watch probe contract`, `test`, and `register`, with
setup discovery in `agentsquid tools --help` and `agentsquid watch --help`.
The contract documents JSON input/output, immutable revisions, quiet baselines,
error behavior, host credentials, durable registration and the activation path.
No dedicated prompt framework is required. The feature remains executable watch
adapters, rather than a broader plugin system.

Tests execute one supplied trusted wrapper through the existing bounded probe
runtime and return the sample request and normalized observation. Both raw
stdout and normalized JSON count against the configured output limit; ASCII
escaping can make normalized Unicode results larger than their stdout form.
Testing creates no watch, grant or persisted cursor. Registration validates the
complete watch configuration, refuses existing adapter names and saves only to
an explicitly selected host config. Restart is required to load the adapter.

Registration and config-editor saves share a stable sidecar lock across
processes. The lock covers registration's read/modify/write transaction and the
editor's revision check through replacement. Registration copies edited mapping
levels to preserve unrelated values shared through YAML aliases, retains file
permissions, and syncs both the replacement file and its directory.

Focused verification passed 93 tests across probe setup, watch CLI, probe runtime
and watch configuration. Coverage includes real wrapper execution, baseline and
revision behavior, bounded/sanitized failures, duplicate and invalid registration,
permission preservation, concurrent registrations, stale editor rejection, and
YAML alias preservation. No live host configuration or grants were changed by
this verification. Registration does not activate monitoring or authorize local
work or publication; those retain their separate recorded grant/review paths.


### Explicit external-action scope (2026-11-16)

The human-authenticated watch execution grant now accepts optional
`external_actions`, describing explicitly requested actions and destinations
such as issue replies, Slack messages, or email. This updates the local-only
restriction for those recorded actions without introducing provider-specific
workflow actions or per-send confirmation. Omitted scope retains local-only
behavior; external observations cannot grant or expand authority. Existing
budgets, expiry, revocation, and descendant authority checks still apply.
Git/publication restrictions and separate task review remain unchanged.

The scope is delivered as agent instructions, not an enforced tool allowlist.
Outgoing message-ID tracking and deterministic self-event suppression are not
implemented. See [watch authorization](../watch-authorization.md#explicitly-requested-external-actions)
for setup and limitations.
