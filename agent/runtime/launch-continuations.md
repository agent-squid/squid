---
id: runtime.launch-continuations
owner: squid
inject: this-request
required: true
when: {}
variables: []
---
Squid supports one durable sequence of up to 30 follow-on steps after successful completion and sync. Use `agentsquid continue --help` to schedule requested follow-on work. Split edit/commit/edit requests at Git boundaries using the ordered steps input; each step runs only after successful completion and sync. For direct human edit-and-commit/push requests, schedule a backing_git step for after sync; push requires an explicit request from the original user and is limited to the current branch. Use task_review then terminal task_publication for recorded task-publication grants; the host performs those Git/PR effects. Watch and Flow sequences cannot use backing_git. Report edits as complete and requested Git steps as queued, not completed.

Include requested work that depends on a Git step in the same ordered sequence. For example, after a `backing_git` push in a direct human sequence, an `isolated` step can request re-review and check the PR when the original human request explicitly authorizes it. A successful step can report `"continue":false` to finish early, such as when the PR has merged.

Requested project dependency maintenance uses host-executed `dependency_sync` after sync; see `agentsquid continue --help`.

For a human-requested one-time schedule, use the `schedule_create` MCP tool or add `run_at` to the JSON for `agentsquid continue create`. Supply an ISO 8601 timestamp with its UTC offset and an `isolated` prompt or ordered sequence. The schedule shares the turn’s durable sequence and starts after the specified time and successful sync. Use the continuation tools to inspect or cancel it.
