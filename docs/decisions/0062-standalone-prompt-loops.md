---
status: proposed
date: 2026-12-05
---
# ADR-0062: Standalone Prompt Loops

## Context

A single prompt can describe work that benefits from several passes, such as
editing, checking the result, and addressing remaining issues. Today a user
can send another prompt or an agent can register explicit follow-on steps.
A loop lets the user set the number of passes at submission.

## Decision

Add a trailing `*N` to a standalone topic selector. For example,
`#top@agt!5*5 hi` runs the prompt `hi` on `#top@agt` with an ad hoc lookback
of up to five exchanges and a limit of five total passes, including the first.
`#top@agt*5 hi` uses the regular session mode. A bare `!` before `*N` starts
an ad hoc loop with zero automatic lookback.

Require a positive integer for `N` and reject malformed or out-of-range
loop suffixes before dispatch. The initial proposal caps loops at 31 total
passes, matching one initial turn and the existing 30-follow-on limit.
The suffix applies to standalone prompts on one-shot runners with worktree
isolation enabled, using the same execution requirements as durable
continuations. Route chains retain their
existing grammar under [ADR-0032](0032-route-chains-with-cwd-profile-agents.md).
Execution host selection belongs to agent settings. The route syntax has
no host selector.

### Context at submission

For ad hoc loops, resolve `!N` once from the most recent eligible exchanges
in the visible history, respecting the active filters and search. Previously
completed loop passes can count if they are visible and eligible. Apply the
context cart's selections and exclusions at submission. A user who wants an
exact set can select it in the cart before sending.

Register the resolved context with the loop and use it on the first pass.
Changing the cart, filters, or search after submission affects future sends.
Every ad hoc pass starts a fresh session with the frozen starting context.
Never resume a prior pass or append its transcript. A bare `!` requests no
automatic lookback. Regular loops follow regular session behavior on both
hosts. The `*` operator always orders passes sequentially, including when
`!` allows the loop to run alongside unrelated work. See
[ADR-0001](0001-resumable-sessions-as-primary-flow.md),
[ADR-0006](0006-adhoc-notation.md), and
[ADR-0054](0054-agent-callable-squid-capabilities-and-continuations.md).

### Pass execution

The host registers the loop before dispatching its first pass and retains
the original prompt as the task for every pass. Each pass can use the
progress from previous passes to decide what remains.

Advance after each successful pass and sync, up to the requested pass count.
An agent can report a pass failure with `agentsquid continue result --input -`
and `{"success":false}`. Successful passes need no explicit result. A failed
pass, failed sync, or cancellation prevents later passes. Reaching the pass
limit records a successful sequence with the reason `loop_limit_reached`.
Use the durable continuation completion gate and persist each transition
so a restart cannot dispatch a pass twice.

## TBD: Handoff after a loop

Standalone `*N` is expected to be the more common use case. This proposal
keeps the initial scope to standalone loops. Reject combined selectors such
as `#top@agt*5>@review` before dispatch.

If a later proposal supports that form, one possible interpretation is to
run `@agt` for up to five total passes and then hand off once to `@review`.
Whether reaching the cap with work remaining should trigger that handoff
is TBD.

## Verification

- Parse standalone loops with regular mode, bare `!`, and `!N`, and reject
  malformed counts before starting a pass.
- Submit from filtered or searched history, then change the cart and
  filters. Confirm the loop uses the original selection.
- Verify each ad hoc pass starts fresh and remains isolated from the
  route's regular session.
- Verify the total pass limit, failure, cancellation,
  and restart between passes.
