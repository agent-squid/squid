---
status: proposed
date: 2026-12-05
---
# ADR-0062: Standalone Prompt Loops

## Context

A single prompt can describe work that benefits from several passes, such as
editing, checking the result, and addressing remaining issues. Today a user
can send another prompt or an agent can register explicit follow-on steps.
A loop lets the user set the pass limit at submission and lets the agent
signal when the work is complete.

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
Later passes pick up work from the loop's existing session and never
recompute the lookback. Ad hoc loops start a private session and keep it
across passes, with the loop's own history as a fallback if native resumption
is unavailable. Regular loops follow regular session behavior. See
[ADR-0001](0001-resumable-sessions-as-primary-flow.md),
[ADR-0006](0006-adhoc-notation.md), and
[ADR-0054](0054-agent-callable-squid-capabilities-and-continuations.md).

### Pass execution

The host registers the loop before dispatching its first pass and retains
the original prompt as the task for every pass. Each pass can use the
progress from previous passes to decide what remains.

A pass records a structured outcome with three possible meanings. **Continue**
means the pass succeeded and work remains. **Complete** means the pass
succeeded and the task is finished. **Failed** means execution cannot
advance. The host accepts an outcome only from the running pass. An absent
outcome leaves the loop stopped and visible as interrupted. The agent reports the outcome with `agentsquid continue result --input -`.
Loop results include both `success` and `complete` booleans.

Advance only after the predecessor has finished successfully and its sync
has succeeded where sync applies. An explicit completion signal uses the
same gate before marking the loop complete. A successful final pass that
still reports work remaining ends with a distinct limit-reached state.
Because every pass succeeded, the sequence outcome is still a success;
only the reason distinguishes a completed task from a reached limit.
A failed pass, failed sync, or cancellation prevents later passes.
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
- Verify ad hoc session continuity across passes and isolation from the
  route's regular session.
- Verify early completion, the total pass limit, failure, cancellation,
  and restart between passes.
