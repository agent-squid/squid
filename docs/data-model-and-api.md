# Squid — Data Model & API

## Terminology

| Term | Meaning |
|---|---|
| **harness** | The coded coding-agent CLI integration: `claudecode`, `codex`, `cursor`, `opencode`, `pi`, or `antigravity` (`agy`). A harness owns command construction, supported protocols, parsing, resume behavior, and token semantics. |
| **provider** | A model endpoint/account: label, color, base URL, auth/API key, quota gauge, model suggestions, and env/settings/args escapes. |
| **agent** | A named execution identity: harness, provider, model override, cwd, timeout. Defined by the user and stored in the `agents` table. Referenced by name in the `@agent` input syntax. |
| **topic** | A named conversation/work thread (e.g. `oncall`, `squid`). Each topic has a sticky agent and zero or more sessions and adhoc turns from multiple agents. |
| **route** | A topic plus agent selection written as `#topic@agent`. `#topic` owns conversation history; `@agent` owns execution config. |
| **protocol** | The harness communication shape for a turn/session, such as `oneshot-cli`, `interactive-cli`, or `interactive-pty`. Protocol selection is harness configuration, not model-name inference. |
| **session** | A resumable CLI process context identified by the native CLI session/thread ID. Scoped to `(topic, agent)`. |
| **adhoc** | A one-off parallel turn that uses a `lookback` window of recent history as inline context instead of a persistent session. |
| **worktree** | An isolated git worktree checked out per `(topic, agent, repo)` so parallel turns don't collide on the same working tree. Tracked in the `worktrees` table. |

---

## Data Model

SQLite database at `~/.squid/squid.db` (persists across installs).

---

### `agents` — agent configurations

```
name       TEXT  PK          user-defined short name (e.g. "clawd", "code")
harness    TEXT              coded CLI integration; preferred source of truth
provider   TEXT              provider id; null = harness default provider
model      TEXT              model string (e.g. claude-opus-4-5); null = provider/harness default
cwd        TEXT              working directory; null = /tmp/<user>/squid
timeout    INTEGER           per-agent response timeout in seconds; null = global default
created_at TEXT              ISO8601
```

---

### `topics` — topic and agent-level autocomplete summary

Two row types share this table:
- `(topic, '')` — topic-level row: holds `sticky_agent`, `hidden`, `last_prompt` across all agents
- `(topic, 'agentname')` — agent-level row: holds `last_prompt`/`last_at` for that specific agent

```
topic        TEXT  PK (composite with agent)
agent        TEXT  PK  '' = topic-level; agent name = agent-level
sticky_agent TEXT       topic-level only: last-used agent name
sticky_adhoc INTEGER    topic-level only: last-selected mode; default 0
last_prompt  TEXT       last user prompt sent
last_adhoc_prompt TEXT  last adhoc user prompt sent
last_at      TEXT       ISO8601 — timestamp of last_prompt
last_session_at TEXT    ISO8601 — timestamp of last non-adhoc (session) prompt
last_adhoc_at   TEXT    ISO8601 — timestamp of last adhoc prompt
last_model   TEXT       model from agent config at dispatch time
last_harness TEXT       harness from agent config at dispatch time
last_provider TEXT      provider from agent config at dispatch time
hidden       INTEGER    1 = soft-deleted (excluded from autocomplete); default 0
created_at   TEXT       ISO8601
```

---

### `chat_messages` — full message history

```
id         INTEGER  PK  AUTOINCREMENT
topic      TEXT     NOT NULL   default: "default"
agent      TEXT                agent name at time of message
session_id TEXT                CLI session_id (known resume id at dispatch; otherwise set after stats arrive)
role       TEXT     NOT NULL   user | assistant
content    TEXT                message body (null while pending)
reply_to   INTEGER  FK → id    assistant rows point to their user message
status     TEXT     NOT NULL   pending | done | error | cancelled
adhoc      INTEGER  DEFAULT 0  1=adhoc turn, 0=session turn
context    TEXT                user rows: JSON array of context message IDs [id, …]
                               assistant rows: JSON array of tool_use events
status_raw TEXT                raw harness status/debug text
flow_run_id TEXT               short id for one Squid Flow route execution
flow_route  TEXT               canonical Squid Flow route expression
session_turn_index INTEGER     ordinal assistant turn within a non-adhoc session
lookback   INTEGER  DEFAULT 0  adhoc lookback window used for this turn
quota_delta  REAL              quota_after - quota_before, if recorded
quota_before REAL              per-message quota snapshot (see POST /chat/{msg_id}/quota-delta)
quota_after  REAL              per-message quota snapshot
completed_at TEXT              ISO8601 — set when status becomes done|error|cancelled
created_at TEXT                ISO8601
```

`cancelled` is written by `mark_assistant_cancelled` at stop-request time
(before the process is killed), not inferred afterward, and only ever applies
to a still-`pending` row. See [ADR-0033](decisions/0033-cancelled-and-error-turn-capture.md).
For cancelled assistant rows, Squid reconstructs durable partial response,
status trace, tool context, and stats-derived `session_id` from `run_events`.
Pinned prompt context and memory metadata remain on the linked user row's
`context` field and are exposed as `prompt_context`.

---

### `id_counters` — generic short id allocator

```
namespace TEXT  PK
next_id   INTEGER  NOT NULL
```

Used for human-readable local ids that do not need global uniqueness. Squid
Flow uses namespace `flow_run`; `chat_messages.flow_run_id` stores the
allocated value as text (`"1"`, `"2"`, `"3"`, ...). Existing UUID-style flow
run ids remain valid legacy values.

---

### `topic_sessions` — active resumable sessions

One row per `(topic, agent)` pair. Cleared by `/clear` or `DELETE /topics/{topic}/session`.

```
topic       TEXT  PK (composite with agent)
agent       TEXT  PK
session_id  TEXT  NOT NULL    passed to CLI as --resume
cwd         TEXT  NOT NULL    locked at session creation; does not change with agent config updates
runtime_fingerprint TEXT      harness/provider/protocol execution fingerprint
created_at  TEXT              ISO8601
```

---

### `session_stats` — per-session token usage

```
session_id           TEXT  PK
topic                TEXT
agent                TEXT    agent name at time of run
harness              TEXT    harness used for the run
provider             TEXT    provider used for the run
model                TEXT    model string reported by CLI
cwd                  TEXT    working directory used
input_tokens         INTEGER
output_tokens        INTEGER
cache_read_tokens    INTEGER
cache_write_tokens   INTEGER
history_input_tokens INTEGER DEFAULT 0   tokens from injected context history
cost_usd             REAL
duration_ms          INTEGER
quota_before         REAL    observed provider-wide quota percentage at turn start
quota_after          REAL    observed provider-wide quota percentage after turn completion
adhoc                INTEGER DEFAULT 0   1=adhoc turn, 0=session turn
lookback             INTEGER DEFAULT 0   adhoc lookback window used
created_at           TEXT    ISO8601 — set on INSERT, never updated (used for date bucketing)
```

---

### `run_events` — per-message SSE event log

Replayable log of every SSE event emitted for a message, keyed by `(msg_id, seq)`.
Backs `GET /chat/{msg_id}/events` for reconnecting clients.

```
id         INTEGER  PK  AUTOINCREMENT
msg_id     INTEGER  NOT NULL   chat_messages.id (not FK-enforced)
seq        INTEGER  NOT NULL   monotonic per msg_id
event_type TEXT     NOT NULL   text | tool | status | stats | done | error
payload    TEXT                event data
created_at TEXT                ISO8601
UNIQUE(msg_id, seq)
```

### `realtime_events` — global realtime publication log

WebSocket replay uses a separate database-global `event_id`; it does not try
to compare the independent `run_events.seq` values of parallel messages.
Rows carry their topic/agent scope, message ID, optional per-run sequence, JSON
payload, and creation time. `realtime_requests` stores request fingerprints and
results so retried `chat.start` and `chat.cancel` mutations are idempotent.

`GET /ws/v1` upgrades to the version 1 WebSocket protocol. Subscription starts
with bounded replay or an authoritative 20-message snapshot containing all
pending operations. Existing SSE endpoints remain available during migration.

---

### `git_diff_reverts` — reverted-file ledger

Tracks which files from a captured GitDiff tool call have already been
reverted, so `POST /chat/{msg_id}/revert` doesn't double-apply.

```
msg_id      INTEGER  PK (composite)
repo        TEXT     PK (composite)
file_path   TEXT     PK (composite)
reverted_at TEXT     ISO8601
```

---

### `file_edit_history` — localfile editor undo log

Before/after snapshots for edits made via `POST /localfile`. Backs
`GET /localfile/history` and `POST /localfile/revert-edit`.

```
id        INTEGER  PK  AUTOINCREMENT
file_path TEXT     NOT NULL
before    TEXT     NOT NULL
after     TEXT     NOT NULL
edited_at TEXT      ISO8601
```
Indexed on `(file_path, id DESC)`.

---

### `message_annotations` — message markers

```
msg_id     INTEGER
kind       TEXT     e.g. bookmark, bad_response
payload    TEXT     JSON
created_at TEXT     ISO8601
updated_at TEXT     ISO8601
```

Bookmarks are stored as `kind="bookmark"` annotations. Full message content is
read from `chat_messages`, not copied into annotation rows.

---

### `worktrees` — per-(topic, agent, repo) git worktree isolation

One row per repo a topic/agent has an isolated worktree in. Cleaned up on
session clear; see `agent/worktree.py`.

```
topic         TEXT  PK (composite)
agent         TEXT  PK (composite)
repo_root     TEXT  PK (composite)
worktree_path TEXT  NOT NULL
branch_name   TEXT  NOT NULL
status        TEXT  NOT NULL  DEFAULT 'active'
created_at    TEXT            ISO8601
last_used_at  TEXT            ISO8601
```

---

### `stats_filter_presets` — saved Stats-tab filter presets

```
id            INTEGER  PK  AUTOINCREMENT
name          TEXT     NOT NULL  UNIQUE (case-insensitive)
state_json    TEXT     NOT NULL  serialized filter state
is_default    INTEGER  NOT NULL  DEFAULT 0  (unique when 1, i.e. at most one default)
display_order INTEGER  NOT NULL  DEFAULT 0
created_at    TEXT     NOT NULL  ISO8601
updated_at    TEXT     NOT NULL  ISO8601
```

---

### `messages_fts` / `prompts_fts` — full-text search indexes

Standalone SQLite FTS5 tables kept in sync with `chat_messages` via triggers
(not external-content tables). `messages_fts` indexes final assistant content
(synced on the `status='done'` update); `prompts_fts` indexes user prompts
(synced on insert). Back `GET /search`. See ADR-0021.

---

## Key Data Flows

### Session turn (non-adhoc)
1. `POST /chat` resolves route (`#topic@agent` or sticky topic) → looks up agent config → resolves harness + provider → resolves protocol → looks up `topic_sessions` for `session_id`
2. `insert_user_message` (with `context=[]`) + `insert_assistant_message` (status=`pending`), then attach any known resumed `session_id`
3. CLI spawned via `TopicDispatcher` (FIFO per topic) with `--resume session_id` if present
4. If `--resume` fails with "No conversation found": emit `status` event with stale session details, retry as fresh (see ADR-0001 — Stale Session Recovery)
5. `_stats` chunk arrives → `save_stats()` → `set_topic_session()`
6. `update_assistant_message(status="done", context=<tool_events_json>)`

### Adhoc turn
Same as above but no `--resume`. Uses `get_context_history(lookback=N)` as inline context
(last N non-adhoc session turns for the topic/agent pair).
The returned message IDs are stored in the user message's `context` column.
Session state in `topic_sessions` is not written. Adhoc turns force
`oneshot-cli` because they are parallel and outside the durable `(topic, agent)`
session queue.

### Client disconnect mid-stream
`stream_response` finalizer spawns `_drain_to_completion` as a background task.
The drain processes the remaining queue, captures `_stats` if not yet seen, writes final content, and sets `status="done"`.

---

## HTTP API

Base URL: `http://localhost:8000`

---

### POST /chat

Stream an AI response. Returns `text/event-stream` with response header
`X-Squid-Msg-Id` (the assistant message id, available before the stream body
completes). Routed turns also return `X-Squid-Flow-Run-Id`, allocated by the
server when `flow_route` is present and `flow_run_id` is omitted.

**Request body**
```json
{
  "message":  "string (required)",
  "topic":    "string (default: \"default\")",
  "agent":    "string | null  — agent name; null = use topic sticky",
  "lookback": "integer (default: 0) — adhoc context window",
  "lookback_via_pins": "boolean (default: false) — use pinned_ids instead of last-N history",
  "adhoc":    "boolean (default: false)",
  "pinned_ids": "integer[] | null — explicit message IDs to inject as context when lookback_via_pins",
  "include_topic_memory": "boolean (default: false) — inject the topic's memory.md as context",
  "flow_route": "string | null — canonical Squid Flow route expression",
  "flow_run_id": "string | null — existing flow run id to reuse; omit to allocate a short id"
}
```

**SSE event stream** (in order)

| Event | Data | When |
|---|---|---|
| `meta` | `{"agent": str\|null, "harness": str, "provider": str\|null, "model": str\|null, "msg_id": int, "adhoc": bool}` | First, always |
| `queued` | `{"topic": str, "position": int}` | When behind another turn in the topic queue |
| `status` | status line text | When CLI emits non-content output; also emitted for stale session recovery (see below) |
| `tool` | `{"type": str, "name": str, ...}` | When the harness/provider runtime calls a tool |
| `data:` (chunk) | raw text fragment | During content streaming |
| `stats` | see Stats object below | On session completion |
| `done` | _(empty)_ | Normal completion |
| `error` | error message string | On CLI error |

**Stale session recovery**: If `--resume` fails with "No conversation found" (e.g. after a
reboot changes the resolved `cwd`), Squid emits a `status` event describing the lost session
(`session_id`, `cwd`, `harness`, `provider`, `model`) then retries the prompt as a fresh turn. The client
receives a normal `done`/`stats` at the end. See ADR-0001.

**Client note — deferred response bubble**: The built-in UI withholds the response bubble
from the DOM until the `done` event fires, then appends it at the bottom of the message list.
During streaming, content is shown as a live plain-text preview inside the thinking bubble.
Clients building their own UI should expect all `data:` chunks before `done`, then render the
full response once. See ADR-0011.

**Stats object** (sent in the `stats` event; most fields are stored in `session_stats`)
```json
{
  "session_id":            "string",
  "input_tokens":          0,
  "output_tokens":         0,
  "cache_read_tokens":     0,
  "cache_write_tokens":    0,
  "history_input_tokens":  0,
  "reasoning_tokens":      0,
  "cost_usd":              0.0,
  "duration_ms":           0,
  "adhoc":                 false,
  "lookback":              0,
  "cwd":                   "/path/to/cwd"
}
```

`reasoning_tokens` — Codex only; reflects `reasoning_output_tokens` from the Codex response.
Zero for all other harnesses. **Not stored in `session_stats`** — SSE event only.

**Error responses**
```json
{ "error": "Agent 'name' not found. Create it first via /config/agents." }  // 400
```

---

### POST /cmd

Run a topic-scoped control command.

**Request body**
```json
{
  "command": "stop | stopall | deq | list | restart | shutdown | clear | stop_msg | journal",
  "topic":   "string (default: \"default\")",
  "agent":   "string | null  — scopes stop/stopall to one agent lane; required for clear if no sticky",
  "adhoc":   "boolean | null — scopes stop/stopall to adhoc-only turns",
  "pos":     "integer | null  — deq only: null=all, 1=first, -1=last",
  "msg_id":  "integer | null — assistant message ID for stop_msg or deq"
}
```

**Response**
```json
{ "ok": true }
{ "ok": true, "killed": true }                 // stop
{ "ok": true, "killed": int, "drained": int }  // stopall
{ "ok": true, "drained": int }                 // deq
{ "ok": true, "agent": "agent-name", "worktree_conflicts": [...] }  // clear
{ "ok": true, "topics": [...] }                // list
{ "ok": true, "killed": int }                  // stop_msg
{ "ok": true, "file": "path" }                 // journal
{ "ok": false, "error": "..." }                // 400
```

Editing a queued or running prompt uses the same cancellation request (`stop_msg` over HTTP or `chat.cancel` over WebSocket). The composer waits for confirmed cancellation before restoring the prompt. Resubmission creates a new turn.

---

### GET /processes

**Response** — array of active CLI processes:
```json
[{ "pid": 1234, "backend": "claudecode:anthropic", "topic": "work", "agent": "clawd", "duration_s": 4.2, "started_iso": "ISO8601" }]
```

---

### GET /queue

**Response** — all queued (not-yet-dispatched) turns across all topics, from `TopicDispatcher.all_queued_items()`.

---

### GET /health

**Response**
```json
{
  "status":    "ok",
  "boot_time": "ISO8601",
  "version":   "string",
  "squid_home": "/Users/me/.squid",
  "total_prompts": 0,
  "first_seen": "ISO8601 | null",
  "harnesses": [
    {
      "id": "claudecode",
      "label": "Claude Code",
      "install_cmd": "curl -fsSL https://claude.ai/install.sh | bash",
      "installed": true,
      "protocol": "oneshot-cli",
      "interactive": { "idle_timeout_seconds": 0 },
      "default_provider": "anthropic",
      "supported_apis": ["/v1/messages"],
      "compatible_providers": ["anthropic", "deepseek"]
    }
  ],
  "providers": {
    "anthropic": {
      "label": "Claude",
      "color": "#AE5332",
      "base_url": null,
      "auth_type": "subscription",
      "missing_secrets": [],
      "gauge": { "type": "claude", "text": null, "title": null },
      "gauge_authed": true,
      "models": ["claude-sonnet-4-6"],
      "supported_apis": ["/v1/messages"]
    }
  }
}
```

`harnesses` and `providers` are the runtime catalogs. Harnesses describe CLI
integrations; providers describe endpoint/account metadata, auth, models, and
quota gauges. `available` means the harness executable and configured
provider secret references are present; it does not probe the provider
endpoint.

---

### GET /history

Supports `flow_route` as an alternative scope to `topic`/`agent` for Squid Flow
history. `flow_route` is canonicalized by removing whitespace and sorting
semicolon-separated clauses before querying.

**Query params**: `topic`, `agent`, `adhoc`, `flow_route`, `offset` (default 0), `limit` (default 5)

**Response**
```json
{
  "items": [
    {
      "id":         1,
      "role":       "user | assistant",
      "topic":      "string",
      "agent":      "string | null",
      "session_id": "string | null",
      "content":    "string | null",
      "status":     "done | pending | error",
      "adhoc":      0,
      "context":    "json string | null",
      "flow_run_id": "string | null",
      "flow_route":  "string | null",
      "timestamp":  "ISO8601",
      "reply_to":   1,
      "prompt":     "user message text (for assistant rows)",
      "stats": {
        "session_id": "...",
        "input_tokens": 0,
        "output_tokens": 0,
        "cost_usd": 0.0,
        "...": "all session_stats columns"
      }
    }
  ],
  "total":    100,
  "has_more": true
}
```

---

### GET /history/by-ids?ids={csv}

Fetch specific message rows by id (comma-separated, capped at 200), same row shape as `GET /history` items.

**Response**: `{ "items": [...] }`

---

### GET /history/around

Fetch a bounded history window around a message id, or a keyset page from a window edge.
Uses history order `(completed_at, id)`, where `completed_at` is the turn stats timestamp with row `created_at` fallback.

**Query params**: `msg_id` or `flow_run_id`, `before` (default 20), `after` (default 20), `direction` (`older` | `newer`), `cursor_completed_at`, `cursor_id`, `limit` (default 20), plus the same scope/filter params as `GET /history`.

**Response**: `{ "items": [...], "found": true, "target_id": 123, "has_older": true, "has_newer": true, "older_cursor": {...}, "newer_cursor": {...} }`

---

### GET /search

Full-text search over messages via `messages_fts`/`prompts_fts`.
Supports `flow_route` for Squid Flow scoped search.

**Query params**: `q` (required), `limit` (default 100), `topic`, `agent`, `adhoc`, `role` (default `"assistant"`), `bookmarked` (default `false`)

**Response**: `{ "items": [...] }`

---

### GET /prompts/recent

**Query params**: `limit` (default 50, capped 200)

**Response**: `{ "items": [...recent user prompts...], "agents": {...public agent configs by name...} }`

- [ ] **Deferred while Shore is on hold.** Verify composer history in two Shore clients paired to the same Squid host. Select a route without sending, submit a prompt, and hide a history entry in one client. Confirm each change appears in the other client's recall. If a check fails, verify that Shore forwards `GET /prompts/recent` and `POST /prompts/history`.

---

### GET /chat/previews?ids={csv}

Short content previews for a set of message IDs (comma-separated, capped at 200).

**Response**: `{ "items": [...] }`

---

### GET /topics

**Response** — array of topic summaries, ordered by most recent activity:
```json
[
  {
    "name":         "string",
    "agent":        "string | null  — sticky agent",
    "last_model":   "string | null",
    "last_harness": "string | null",
    "last_provider": "string | null",
    "last_backend": "string | null",
    "last_prompt":  "string | null",
    "last_at":      "ISO8601 | null",
    "queue_depth":  0,
    "active":       false
  }
]
```

---

### GET /topics/manage

Returns topic management data for the Topics tab. Unlike `GET /topics`, this includes hidden topics by default and nests the agent/adhoc lane summary under each topic.

**Query params**: `include_hidden` (default `true`)

**Response**:
```json
[
  {
    "name": "squid",
    "agent": "codex",
    "hidden": false,
    "last_prompt": "implement the topic manager",
    "queue_depth": 0,
    "active": false,
    "memory": { "exists": true, "path": "~/.squid/context/topics/squid/memory.md" },
    "agents": [
      {
        "agent": "codex",
        "last_prompt": "session prompt",
        "last_adhoc_prompt": "adhoc prompt"
      }
    ]
  }
]
```

---

### PUT /topics/{topic}/hidden

Sets whether a topic is hidden from autocomplete without deleting its messages or sessions.

**Request body**: `{ "hidden": true | false }`

**Response**: `{ "ok": true | false, "hidden": true | false }`

---

### DELETE /topics/{topic}

Delete a topic from active workflow state. Removes topic rows, topic sessions,
chat messages, and associated message search rows. Retains `session_stats` so
Squid-attributed consumption history remains stable. Irreversible for deleted
chat history; retained aggregate stats may still appear in Stats filters and
totals. See ADR-0029.

**Response**: `{ "ok": true | false }`

---

### GET /topics/{topic}/agents/history

Returns agents previously used in a topic, ordered by most recent use. Used to populate `#topic@agent` autocomplete.

**Response**:
```json
[{ "agent": "clawd", "last_prompt": "fix the auth bug", "last_at": "ISO8601" }]
```

---

### GET /topics/{topic}/memory

Returns the topic's memory document (frontmatter-parsed `memory.md`).

### PUT /topics/{topic}/memory

**Request body**: `{ "content": "string" }`

**Response**: result of writing the topic memory file.

### PUT /topics/{topic}/memory/squid/code-roots

Updates the `squid.code_roots` list in the topic's memory frontmatter (see the
`<squid_code_roots>` block injected into this conversation).

**Request body**: `{ "code_roots": ["string", ...], "code_roots_skipped": false }`

---

### GET /topics/{topic}/git-identity

Returns local Git repositories in the topic's code roots with missing commit
identity fields. The check uses effective Git settings, including conditional
includes. Regular folders and unreadable repositories are skipped.

```json
{"pending": [{"repo": "/home/me/project", "missing": ["name", "email"]}]}
```

### PUT /topics/{topic}/git-identity

Send the repository path returned by GET and the missing fields.

```json
{"repo": "/home/me/project", "name": "Your Name", "email": "you@example.com"}
```

Squid rechecks the topic's repositories and writes only missing fields with
`git config --local`. The response has the same shape as GET. An empty
`pending` list means no readable repository needs setup. Invalid repository
paths or identity values return 400. Unsupported fields such as `global_scope`
return 422. Git access failures during a save return 409.

---

### GET /topics/{topic}/sessions

Returns all agents with active sessions for a topic.

**Response**: `{ "agents": [{ "agent": str, "session_id": str, "cwd": str, "created_at": str }] }`

---

### GET /topics/{topic}/session?agent={agent}

Returns the active session state for a `(topic, agent)` pair.

**Response**
```json
{
  "session_id":      "string | null",
  "cwd":             "string | null",
  "injected_ids":    [1, 2],
  "memory_injected": false,
  "memory_revision": "string | null"
}
```

---

### DELETE /topics/{topic}/agent?agent={agent}&adhoc={bool}

Deletes a topic/agent's messages and sessions. If `adhoc` is given, scopes
deletion to adhoc-only or session-only turns.

**Response**: `{ "ok": true }`

---

### DELETE /topics/{topic}/session?agent={agent}

Clears the active session for `(topic, agent)`. Next message starts fresh. Also cleans up any associated worktrees.

**Response**: `{ "ok": true, "worktree_conflicts": [...] }`

---

### GET /context/{topic}?agent={agent}

Same as `GET /topics/{topic}/session`.

---

### GET /chat/{msg_id}/status

Poll a single message for status (used when client reconnects mid-stream).
Recovers content from the `run_events` log if the row is still `pending` but
the run actually completed.

**Response**: `{ "id": int, "status": "pending | done | error", "content": str | null }`

---

### GET /chat/{msg_id}/events?after_seq={int}

Replays `run_events` for a message as `text/event-stream` (text/stats/status/tool/done/error),
polling every 0.5s until the message reaches a terminal status. Used by
clients reconnecting mid-stream.

---

### GET /config/agents/{name}/sessions

Returns all active `topic_sessions` rows for an agent, across topics.

**Response**: `{ "topics": [...] }`

---

### GET /config/agents

**Response** — array of agent configs:
```json
[
  {
    "name":       "string",
    "harness":    "claudecode | codex | cursor | opencode | pi | antigravity",
    "provider":   "provider ID | null",
    "provider_label": "string",
    "provider_color": "#RRGGBB",
    "model":      "string | null",
    "cwd":        "string | null",
    "timeout":    300,
    "created_at": "ISO8601"
  }
]
```

---

### POST /config/agents

Create or update an agent (upsert by name). An agent is the named execution
identity used in `#topic@agent`: harness, provider, model override, cwd, and timeout.

**Request body**
```json
{
  "name":     "string (required)",
  "harness":  "claudecode | codex | cursor | opencode | pi | antigravity",
  "provider": "provider ID | null",
  "model":    "string | null",
  "cwd":      "string | null  — abs path; null = /tmp/<user>/squid",
  "timeout":  "integer | null  — seconds"
}
```

**Response**:
```json
{ "ok": true }
{ "ok": true, "sessions_cleared": ["topic1", "topic2"] }  // if key attrs changed
```

Key attributes: `harness`, `provider`, `model`, `cwd`. Changing any of these clears existing topic sessions so the next turn starts a fresh CLI session.

---

### DELETE /config/agents/{name}

Delete an agent and its topic sessions.

**Response**: `{ "ok": true | false }`

---

### GET /config/yaml

Same-origin only. Returns the raw config YAML text for the built-in config editor.

**Response**: `{ "content": "string", "revision": "string", "path": "string" }`

### PUT /config/yaml

Same-origin only. Validates and writes the config YAML. Uses `revision` for
optimistic concurrency — 409 if the file changed since it was read.

**Request body**: `{ "content": "string", "revision": "string | null" }`

**Response**: `{ "ok": true, "revision": "string", "restart_required": bool, "backup": "path" }`

---

### GET /config/localfile-roots

Same-origin compatibility endpoint. Returns built-in shortcuts and paths from
`server.localfile_roots`. File access follows OS permissions (see ADR-0016).

**Response**: `{ "roots": [...] }`

---

### GET /localfile/favorites

The Files tab and attachment picker share this home listing. Built-in shortcuts
(`default: true`) are fixed. Squid imports directories from the deprecated
`server.localfile_roots` setting once per database at startup. Imported favorites
can be removed like any saved favorite. Later YAML changes and restarts do not
overwrite the list or restore removed entries.

---

### GET /stats/filters

**Response**: available filter dimensions/values for the Stats tab.

---

### GET /stats/filter-presets

**Response**: saved `stats_filter_presets` rows.

### POST /stats/filter-presets

**Request body**: `{ "name": "string", "state": {...}, "is_default": bool }`

**Response**: created preset, or `{ "error": "..." }` (400 on duplicate name).

### PUT /stats/filter-presets/{preset_id}

**Request body**: same as POST. **Response**: updated preset, 404 if missing.

### DELETE /stats/filter-presets/{preset_id}

**Response**: `{ "ok": true }`

---

### GET /stats

**Query params**: `period` (`daily` | `hourly`, default `daily`), `group` (`time` | `topic` | `agent`, default `time`),
`breakdown` (default `""`), `days` (default 30), `hours` (default 0), `agent` (default `""`),
`topic` (default `""`), `adhoc` (`all` | `session` | `adhoc`, default `all`),
`flow` (`all` | `single` | `multi`, default `all`), `tz_offset_minutes` (default 0),
`chart_metrics`, `chart_aggs` (comma-separated), `anchor`.

The response shape varies by `group`/`breakdown` combination — turn-level
stats, time-bucketed breakdowns, by-topic, by-agent, or aggregated
chart-ready time-series. The three documented shapes below (`group=time`,
`group=topic`, `group=agent`) are the common cases.

**Response — group=time**
```json
[
  {
    "period":             "2026-05-28",
    "sessions":           12,
    "input_tokens":       48000,
    "new_input_tokens":   10000,
    "output_tokens":      6000,
    "cache_read_tokens":  30000,
    "cache_write_tokens": 8000,
    "cost_usd":           0.42,
    "quota_delta":        -0.05
  }
]
```

`new_input_tokens` = `input_tokens - history_input_tokens` — net new tokens excluding
injected adhoc context history. Useful for understanding actual prompt cost vs. re-injected context cost.

Grouped Stats rows return the mean `quota_delta` across `quota_count` recorded
observations. Missing readings are excluded and zero changes count. Quota chart
requests for SUM resolve to `chart_quota_avg`. On individual turns,
`quota_delta` is an observational estimate (`quota_after - quota_before`), not
per-prompt attribution. Concurrent prompts on the same provider have overlapping
measurement windows and can double-count usage when these values are summed.
Provider reporting delay can also shift usage into a later observation. See
[ADR-0023](decisions/0023-quota-deltas-are-observational.md).

**Response — group=topic**
```json
[{ "topic": "work", "sessions": 5, "input_tokens": 20000, "output_tokens": 3000, "cost_usd": 0.18 }]
```

**Response — group=agent**
```json
[{ "agent": "clawd", "sessions": 8, "input_tokens": 32000, "output_tokens": 5000, "cache_read_tokens": 20000, "cache_write_tokens": 5000, "cost_usd": 0.30 }]
```

Note: `agent` is currently the stored agent name, falling back to the computed runtime ref when an agent name is absent.

---

### POST /stats/quota-delta

Record observed before/after provider-wide quota percentages for a session. The
UI records this only for providers with quota integrations. A later write for the
same `session_id` replaces the stored pair; this endpoint does not accumulate a
per-session ledger. Values can include other concurrent prompts and must not be
treated as exact per-prompt consumption. See
[ADR-0023](decisions/0023-quota-deltas-are-observational.md).

**Request body**: `{ "session_id": "string", "before": 0.0, "after": 0.0 }`

**Response**: `{ "ok": true }`

---

### POST /chat/{msg_id}/quota-delta

Record a per-message quota before/after snapshot (distinct from the
session-level `POST /stats/quota-delta`). Stored in `chat_messages.quota_before`/`quota_after`/`quota_delta`.

**Request body**: `{ "before": 0.0, "after": 0.0 }`

**Response**: `{ "ok": true }`

---

### GET /chat/{msg_id}/diff-revert-status?repo={repo}

Returns per-file revert eligibility for a captured GitDiff tool call on this
message (checked against `git_diff_reverts`). 400 on an invalid repo path,
404 if no diff was captured for this message.

---

### POST /chat/{msg_id}/revert

Reverse-applies a git diff captured from an earlier GitDiff tool call, for one
file or (if `file_path` omitted) all files in the diff. Recorded in
`git_diff_reverts` to prevent double-reverting.

**Request body**: `{ "repo": "string", "file_path": "string | null" }`

**Response**: `{ "ok": true, "reverted": [...], "failed": [...] }`

---

### GET /bookmarks

**Response**: `{ "items": [...] }` — all saved bookmarks.

### POST /bookmarks

**Request body**: `{ "msg_id": int }`

**Response**: `{ "ok": true }`

### DELETE /bookmarks/{msg_id}

**Response**: `{ "ok": true }`

---

### POST /config/creds/preview

Review a Claude web session before saving it.

**Request body**: `{ "claude_org_id": "string", "claude_session_key": "string" }`

**Response** includes the verified `email`, `organization`, and `claude_org_id`, a
one-time `confirmation`, and `account_changed`, `previous_email`, and
`previous_org` for the replacement notice. A session whose account or organization
cannot be verified returns HTTP 422.

### POST /config/creds

Legacy save endpoint. Returns HTTP 409 and tells the caller to refresh Squid.

### GET /config/creds/capabilities

Returns `{ "host_browser_detection": true | false }`. Host browser detection
requires a direct macOS loopback connection.

### GET /config/creds/profiles

Lists host browser profiles as `[{ "id": "string", "label": "string" }]`. Requires
a direct macOS loopback connection.

### POST /config/creds/auto

Reads Claude web credentials from the selected host browser profile. Requires a
direct macOS loopback connection.

**Request body**: `{ "profile": "string" }` using an ID from the profiles endpoint.

**Response** matches the review returned by `POST /config/creds/preview`. Requests
from older clients that omit the body receive HTTP 409 and a refresh message.

### POST /config/creds/confirm

Checks that the reviewed session can load usage before saving it. A failed usage
check returns HTTP 502 and preserves the saved session. A review expires after five minutes or when a newer
review replaces it. A change to the saved credentials also invalidates the review.

**Request body**: `{ "confirmation": "string" }`

**Response**: `{ "ok": true }`

### GET /quota/provider/{provider_id}/account

Returns the `email`, `organization`, and `org_id` reported by Claude Code for a
dedicated Claude meter. An account that cannot be verified returns HTTP 409.

### POST /config/creds/codex

Save a Codex bearer token and optional ChatGPT workspace/account ID directly.
New browser imports take precedence over host CLI authentication. Legacy saved
tokens remain fallbacks when host CLI authentication is available. Its account ID
is sent with that token; the host CLI account ID is never mixed into an import.
Omitting the account ID clears a previously imported ID.

**Request body**: `{ "token": "string", "account_id": "optional string" }`

**Response**: `{ "ok": true }`

---

### GET /quota/claude

Fetch current claude.ai usage. Requires saved credentials.

**Response**: proxied JSON from claude.ai, or `{ "error": "..." }` (400/502).

### GET /quota

Legacy alias for `GET /quota/claude`.

### GET /quota/codex

Fetch current Codex usage. Requires a saved Codex bearer token.

**Response**: proxied Codex account usage JSON, or `{ "error": "..." }` (400/502).

### GET /quota/cursor

Fetch current Cursor usage.

**Response**: proxied cursor.sh usage-summary JSON, or `{ "error": "..." }` (400/502).

### GET /quota/deepseek

Fetch current DeepSeek account balance.

**Response**: proxied DeepSeek balance JSON, or `{ "error": "..." }` (400/502).

---

### POST /config/{gauge}/max-budget

Set a soft spend cap used by a prepaid-balance quota gauge (`deepseek`,
`kimi`). Stored per gauge type.

**Request body**: `{ "amount": 0.0 }`

**Response**: `{ "status": "ok" }`, 400 for an invalid amount, or 404 for an
unknown balance gauge.

### DELETE /config/{gauge}/max-budget

Clear the spend cap for a prepaid-balance gauge.

**Response**: `{ "status": "ok" }` or 404.

---

### GET /quota/provider/{provider_id}

Returns a normalized dynamic or static gauge snapshot for one configured
provider. Gauge routing and credentials come from provider config and are
independent of which harness is using that provider. Internally delegates to
the claude/codex/cursor/balance/static logic above based on the provider's
gauge type. Prepaid-balance gauges (`deepseek`, `kimi`) fetch the provider's
balance endpoint — derived from its configured `base_url` origin — and
normalize to `(text, raw)` plus optional `max_budget`/`max_budget_pct`/`spent`
when a spend cap is set.

```json
{ "status": "ok", "text": "$12.34", "raw": 12.34, "used_percent": null, "reset_at": null, "title": "DeepSeek balance", "seven_day": null, "max_budget": null }
```

---

### GET /journals/{topic}

**Response**: list of available weekly journal entries for a topic.

### GET /journals/{topic}/{week}?agent={agent}

**Response**: `text/markdown` journal content for that topic/week. 404 if not found.

---

### GET /remote

Returns the Tailscale HTTPS URL for this Squid instance, via `tailscale status --json`.

**Response**: `{ "url": "string" }` or `{ "url": null, "reason": "string" }`

---

### GET /localfile?path={path}&render={bool}

Read a file or list a directory. Gated by same-origin requests (see
ADR-0016) and otherwise limited only by the server's OS-user file
permissions. Returns a JSON directory listing, rendered HTML (for markdown when `render=true`),
plain text, or a raw file response depending on path/params.

### POST /localfile

Write a file. Records a before/after snapshot in `file_edit_history`.

**Request body**: `{ "path": "string", "content": "string" }`

**Response**: `{ "ok": true, "edit_id": int }`

### POST /localfile/create-file

Create an empty file. Fails if the path already exists.

**Request body**: `{ "parent": "string", "name": "string" }`

**Response**: `{ "ok": true, "path": "string" }`

### POST /localfile/create-folder

Create a directory. Fails if the path already exists.

**Request body**: `{ "parent": "string", "name": "string" }`

**Response**: `{ "ok": true, "path": "string" }`

### POST /localfile/upload?parent={path}&name={filename}

Upload a file using the raw request body as file bytes.
If the path already exists, writes to the next available numbered filename
before the extension, such as `name 1.txt`.

**Response**: `{ "ok": true, "path": "string" }`

### POST /localfile/rename

Rename a file or directory within its current parent directory. Fails if the
target path already exists.

**Request body**: `{ "path": "string", "name": "string" }`

**Response**: `{ "ok": true, "path": "string" }`

### POST /localfile/check-paths

Check local path existence without reading file contents.

**Request body**: `{ "paths": ["string"] }`

**Response**: `{ "paths": [{ "path": "string", "resolved_path": "string", "exists": true, "is_file": true }] }`

### GET /localfile/history?path={path}

**Response**: `{ "history": [...] }` — edit history rows for a path, from `file_edit_history`.

### POST /localfile/revert-edit

Revert a file to the `before` snapshot of a given edit.

**Request body**: `{ "edit_id": int }`

**Response**: `{ "ok": true }`

---

## Open Issues

- **`get_stats_by_agent` collapses all runs under the same agent name** even when harness/provider/model changed. Should group by `(agent, harness, provider, model)` and show as separate rows.
- **`session_stats.model`** is populated from the `_stats` chunk (reported by CLI). May differ from `agents.model` if the CLI auto-selects a model.

## Opt-in single-successor continuations (ADR-0054 first slice)

Common database setup idempotently creates three SQLite tables through
`agent.continuations.initialize`, on the shared database connection: `continuation_credentials` (hashed launch
credential, issuing assistant message ID, expiry and revocation),
`turn_completion_gates` (assistant message ID, successful completion/sync flag
and reason), and `continuations` (unique parent message, request key, prompt,
mode, topic/agent, state/reason, unique child message and creation time).
A state/creation index supports scheduler polling. Completion evidence is
written for turns linked to a continuation, accepted route request or managed
route membership. There is no schema rewrite of
existing Flow or watch tables.

The issuing instance exposes `POST /continuations` (create),
`GET /continuations` (latest 100 in the issuing human turn's topic),
`GET /continuations/{id}` and `POST /continuations/{id}/cancel`.
These use a separate `SQUID_CONTINUE_TOKEN` bearer credential, never a watch
execution grant or human watch-control secret. Create accepts exactly
`request_key`, `prompt`, `mode`; topic, agent and parent identity are derived
server-side. Identical retries return the existing record; conflicting payloads
return 409. Missing/expired/revoked credentials return 403; invalid requests
return 400. Responses never include credentials. See the
[operator contract](continuations.md) for modes, eligibility, cancellation and
conservative restart behavior.

Continuation credentials and records additionally store nullable `scope_json`
(canonical code roots and configured agent directory). Startup adds this column
to existing tables without inferring values for old rows; unknown original
scope cannot authorize dispatch. Scope comes from the executing parent rather
than create input and is revalidated at preparation and worker execution.

Continuation lifecycle errors use stable codes: `parent_not_running` and
`original_scope_unavailable` return 409, and an unknown or out-of-topic
continuation ID returns `continuation_not_found` (404). Invalid JSON, including
excessive nesting, returns `invalid_continuation_request` (400). Provider or
arbitrary exception details are never returned.

Continuation initialization also installs idempotent INSERT/UPDATE triggers
that append `continuation.changed` rows to `realtime_events` in the mutation's
transaction. Updates emit only when state, reason, child linkage, cancellation
flag or reported result changes. Each event is scoped by topic/agent with
`msg_id` set to the parent assistant ID. Payload fields are `id`, `parent_id`,
`origin_parent_id` (root parent), `child_id`, `mode`, `state`, `reason`,
`cancel_requested`, and `result_success`. Prompts, credentials and repository
scope are excluded. Existing records are not backfilled with synthetic events;
CLI/HTTP inspection remains the source for initial state. Continuation-owned
transactions notify realtime readers only after commit; every writer's events
remain available through normal durable replay.
Notification failures are logged without failing the committed continuation
operation. In particular, a failed wake-up cannot strand a successful claim
before dispatch or report an accepted create as rejected.

A BEFORE DELETE trigger on `chat_messages` freezes unfinished sequences linked through
the removed parent, child, root parent, or either turn's request. It sets cancellation
and clears the saved remaining plan in the same transaction as deletion.
Waiting/eligible work becomes cancelled; claimed/running work becomes ambiguous
with `history_deleted`. Terminal states/reasons remain intact, and continuation
records retain their original message IDs for audit and stop cleanup. The
existing lifecycle triggers append these changes to the outbox atomically.
Fully terminal sequences remain unchanged, including their aggregate outcome.
Initialization replaces older history-deletion trigger definitions within the
schema transaction so existing databases receive these rules.


## Bounded route exposure (ADR-0054 milestone 5)

See [routes](routes.md) for the supported subset and opt-in policy. Shared database
initialization idempotently adds four tables; existing records need no backfill:

- `route_roots`: original assistant ID, topic, immutable original owner proof,
  saved finite limits, and aggregate declared-turn reservations.
- `route_requests`: durable route/Flow ID, unique issuing assistant ID, root ID,
  depth, canonical request payload, inherited proof, participant scopes/runtime
  revisions, state/reason and creation time.
- `route_turns`: unique prepared assistant ID, shared root ID, depth and charge key.
- `route_charges`: unique Flow/continuation step key, root ID, reserved execution
  seconds, original reservation time and active concurrency flag.

The request, root reservations and full existing `flow_runs`/`flow_steps` DAG
commit in one `BEGIN IMMEDIATE` transaction. Flow claim transactions reserve time
and concurrency; message linkage transactions attach the member to its root.
Continuation creation/link/claim use the same root and charges. Unknown starts
retain their charges. A history-deletion trigger freezes route requests;
maintenance cascades that freeze through Flow and continuation lifecycles.

`GET /capabilities` returns the version-1 shared operation catalog, captured
turn scope, effective route limits/budgets and supported/enabled/executable
states. Route endpoints use the existing continuation bearer credential:

| Method/path | Input | Result |
| --- | --- | --- |
| `POST /routes/validate` | `{route}` | canonical route, compiled plan and effective availability |
| `POST /routes` | `{request_key,route,prompt}` | durable ID, parent/root/depth and waiting state |
| `GET /routes` | none | latest 100 routes in the issuing topic |
| `GET /routes/{id}` | none | topic-scoped status |
| `POST /routes/{id}/cancel` | none | persisted cancellation followed by existing stop controls |

Unsupported or malformed routes return 400; idempotency conflicts and exhausted
turn/depth reservations return 409; other-topic or absent IDs return 404; invalid
credentials, disabled launch or unsupported authority return 403. Bodies over
64 KiB are rejected. Caller-supplied identity, scope, budget or grant fields are
rejected. `route_requests.state` is waiting, active, completed, failed, blocked,
cancelled or ambiguous; uncertain individual starts are terminal Flow errors
and are never replayed. Flow step transcript/realtime output remains the member
execution record. Status responses exclude generated prompts and authority data.

`agent.shared_tools` defines operation schemas and instance-explicit HTTP
transport for route CLI and optional native stdio MCP. Continuation tools use
the same existing endpoints. This adds no required MCP dependency and changes
no persistent harness settings.


Continuation claims perform local Git identity preflight without a write
transaction, then atomically repeat authorization and reserve/claim under
`BEGIN IMMEDIATE`. `agent.admission_reads` scopes captured Git results to one
candidate; no new schema or persisted authorization cache is introduced.
A changed set of required Git reads leaves the candidate eligible for a fresh
scan. Revocation, cancellation, expiry, parent state and budgets are checked
against current database state inside the write transaction. Execution and
publication effects do not reuse admission observations.

### Repository GitHub accounts

`GET /topics/{topic}/github` returns, for example,

```json
{"repositories":[{"repo":"/src/project","account":null}],"accounts":[{"login":"alice","active":true}],"legacy":false,"error":null}
```

The topic scopes access to distinct backing repositories. Active identifies
the CLI default. A missing discovery result can indicate an unavailable pin.
Discovery failures populate error while preserving offline clearing.
Legacy indicates that topic memory needs manual migration (ADR 0066).

`PUT` requires an exact listed path and login, e.g.
`{"repo":"/src/project","account":"alice"}`. Squid verifies the login
online and saves only the identifier in local Git configuration. Send null
for account to clear. Success returns repo and account, plus legacy when true.
Unlisted paths and failed verification return HTTP 400.

Use the existing HTTP or WebSocket auth session protocol with harness
`gh` and mode `login`. The login session belongs to the initiating browser.
