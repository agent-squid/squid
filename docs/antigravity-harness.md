# Antigravity harness

Antigravity is a supported harness, selectable when creating an agent.
Squid's `antigravity` harness uses the `agy` CLI's native one-shot NDJSON
protocol. The implementation follows the official
[headless protocol](https://antigravity.google/docs/cli/headless/) and
[CLI flags](https://antigravity.google/docs/cli/reference/).

Install with `curl -fsSL https://antigravity.google/cli/install.sh | bash`,
put `agy` on the server's PATH, and restart Squid to refresh CLI detection.
In Squid chat, run `/login agy` to open interactive AGY setup, choose an
authentication method, and exit AGY after setup. The **Quick Google sign-in**
button runs `agy acp --login` and lets you paste the authorization code or
callback URL. For host sign-in outside Squid, run `agy` in a terminal on the
Squid server.

The example configuration includes the native harness and its `google`
provider. Installations with an explicit provider catalog need a provider
supporting `/native/antigravity`. Add the entries below if the catalog lacks
one. Installations that already use an `antigravity` provider ID can keep
that ID and use it as the harness default.

```yaml
harnesses:
  antigravity:
    protocol: {type: oneshot-cli}
    default_provider: google
    supported_apis: [/native/antigravity]
providers:
  google:
    label: Google
    color: "#4285F4"
    auth: {type: subscription}
    gauge: squid
    supported_apis: [/native/antigravity]
```

Merge these entries with existing mappings. Select this harness and provider
when creating an agent. Model names are freeform; list available choices with
`agy models`, or leave the model empty to use agy's default. Fresh database
initialization seeds an `agy` agent when the CLI and a compatible default
provider are available, preserving existing rows. The harness display name is
`Antigravity` and its ID is `antigravity`. Existing `@antigravity`
agents and history remain available. Use `@agy` when that agent exists.

The runner forwards provider args and environment, uses an explicit conversation
ID for resume, and sends history only on fresh turns. It normalizes text and
completed tool calls, preserves conversation IDs, and reports native token
usage without inventing cost. A terminal failure, missing result, or nonzero
process exit fails the turn. Existing process registration, timeout, and
cancellation handling apply. The CLI print timeout follows Squid's response
timeout unless explicitly supplied through provider args.

The runner adds `--dangerously-skip-permissions` for headless execution so
commands and file writes can proceed without interactive confirmation. Native
CLI authentication is still required. Interactive stdin sessions and
API-provider translation are outside this one-shot integration. Native quota
is supported through the `antigravity` gauge described below.

## Dedicated AGY profiles

For a second login, add a provider under `providers:` in `squid.yaml`.

```yaml
google_pers:
  label: Google Personal
  color: "#4285A4"
  auth: {type: subscription, dedicated_login: true}
  gauge: antigravity
  supported_apis: [/native/antigravity]
```

Assign this provider to an Antigravity agent using **User Home**. Select the
agent in chat before running `/login agy`, or use **Open AGY setup** for that
provider in the Providers view. The sign-in panel shows which profile you are
configuring. Squid uses `~/.squid/provider-homes/<provider-id>/home/` for
that provider's sign-in, turns, resumes, and quota checks. The default
`google` provider in the example configuration uses the host login.
See [ADR-0063](decisions/0063-dedicated-agy-profiles.md).

## Live quota

Set `gauge: antigravity` on the provider to show native quota. The example
`google` provider uses `gauge: squid` to show token usage recorded by Squid.

The `antigravity` gauge runs `agy --print /usage --output-format json` with
the native login after a successful Antigravity turn or when the user clicks
the gauge. This includes successful recovered turns. Local completion callbacks
own their refreshes within a tab. Tabs observing the same completion share
the server’s recent result for that turn, including a failed check. Automatic
refreshes use the provider recorded for the turn. Browsers ignore a replayed
result after seeing a newer sample.
Passive views reuse the last reading in the browser. Failed reads have no
automatic retry. See [ADR-0023](decisions/0023-quota-deltas-are-observational.md).
Changes compare consecutive successful readings of the same model group/window
and reset period. First readings, bucket switches, resets, and decreases establish
a new baseline without recording a delta. Failed reads preserve the last successful baseline.
The donut shows percent used for the most consumed model-group/window bucket;
the tooltip lists all buckets and reset times. Recorded changes cover the interval since the last successful check, not exact
per-turn consumption:
shared account activity and backend reporting delays can affect them.
The former default Native badge automatically upgrades; custom gauges remain intact.

## Conversation logs

Squid captures submitted prompts (including injected history/context) and native
AGY stdout lines under `~/.squid/logs/agy/<agent-hash>/<conversation-id>.jsonl`
(or beneath `SQUID_LOG_DIR`). Each JSONL record carries a receipt timestamp;
`squid_agy_stdout` records preserve the native line in `raw`, and `squid_prompt`
records contain the submitted message and Squid message ID. Files are created
with owner-only permissions, appended across resumed turns, and flushed for each
event. Capture failures warn without failing the model turn.

The context popup's session link opens these captures in the common log viewer,
with search, event labels, and Squid turn dividers. Capture begins with this
version; earlier turns and conversations run outside Squid are not imported from
AGY's SQLite storage. Logs persist until removed manually.
