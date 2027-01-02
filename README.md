# 🦑 AgentSquid
```
    🦑 AGENT
    ██████╗ ██████╗ ██╗   ██╗██╗██████╗
   ██╔════╝██╔═══██╗██║   ██║██║██╔══██╗
   ╚█████╗ ██║   ██║██║   ██║██║██║  ██║
    ╚═══██╗██║▄▄ ██║██║   ██║██║██║  ██║
   ██████╔╝╚██████╔╝╚██████╔╝██║██████╔╝
   ╚═════╝  ╚══▀▀═╝  ╚═════╝ ╚═╝╚═════╝
```

![AgentSquid](https://raw.githubusercontent.com/agent-squid/agentsquid.ai/main/images/agentsquid-carousel.gif)

## Quick Start

1. Install at least one supported coding harness CLI and check whether you can use it (/login):

| Coding harness | CLI | Install |
|---|---|---|
| Claude Code | `claude` | `curl -fsSL https://claude.ai/install.sh \| bash` |
| OpenAI Codex | `codex` | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` |
| Cursor Agent | `cursor-agent` | `curl -fsS https://cursor.com/install \| bash` |
| OpenCode | `opencode` | `curl -fsSL https://opencode.ai/install \| bash` |
| Antigravity | `agy` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` |
| Pi | `pi` | `curl -fsSL https://pi.dev/install.sh \| sh` |

Optional: install [Ollama](https://ollama.com) with
`curl -fsSL https://ollama.com/install.sh | sh` to serve local models.
Ollama is a model provider used through a compatible coding harness, such as Pi or OpenCode.

2. Install and run AgentSquid!

```bash
curl -fsSL https://agentsquid.ai/install.sh | bash
```

3. Open in your browser:
```text
http://127.0.0.1:8000
```

Create agents in the UI. An agent is a named config:
```text
agent name (@agent) = harness (Claude Code) + provider (Claude) + model (claude-sonnet-5) + working directory (CLAUDE.md, etc.)
```

For **Antigravity (`agy`)**, run `/login agy` in Squid chat and choose an
authentication method in the AGY setup panel. Send a prompt with
`#project@agy` if Squid seeded the agent, or create an agent with the
**Antigravity** harness and use its name. See the
[Antigravity setup guide](docs/antigravity-harness.md) for dedicated profiles.

## The Squid Manifesto: EVERY. TOKEN. COUNTS!

* COUNT every token, every prompt!
* UNIFY your subscriptions, free tiers, and local models into one workplace.
* SHARE context explicitly across models, topics, sessions; clear sessions without fear!
* PARALLELIZE your prompts, no more waiting!
* INVOKE other agents only when you need it; #code@agent>@review!

## Your Local Coding Agents, Unified

Agent-Squid is a **meta harness orchestrator** which lets you run Claude Code, OpenAI Codex, Cursor Agent, OpenCode, Pi, Antigravity **coding agents** with **multiple providers**, such as, Claude, GPT, Cursor, OpenCode, NVIDIA, DeepSeek, local LLMs via **one browser UI**. Your agents still run on your own machine, with your repo, shell tools, credentials, and native CLI sessions. Squid gives those sessions names, history, queues, controls, and phone/tablet access.

Use it when your workflow has become a wall of unnamed terminal tabs or you need to use multiple coding agents; a couple of $20 agents alongside a free coding agent.

```text
#launch@claude write the release notes
#launch@codex! review the diff for regressions
#bug@cursor reproduce the auth failure
#ops@opencode summarize the incident notes
#research@pi compare the implementation options
```
NOTE: These topics are sticky. Once you are in the topic, no need to type it. :)

## Why

CLI agents are useful, but the workflow gets messy quickly:

- You have ten Claude Code terminals open and cannot remember which one is doing what.
- A terminal closes or the machine reboots, and reviving the right session becomes a hunt through resume pickers, session IDs, cwd-sensitive history, and shell scrollback.
- Long-running sessions grow, drift, stall, and need compaction or reset but afraid to lose details.
- There is no way to select responses as context for the next new session, so you have to tell it again.
- Different agent CLIs have different commands, resume flags, slash commands, output formats, and UI assumptions.
- Token usage is usually hidden in the flow instead of attached clearly to each prompt and response.
- You want to do couch coding, but /remote doesn't cut it because not optimized for mobile.

Squid turns those local agents into named, durable lanes you can control from a single chat thread with filter support.

Topics and agents are not a rigid setup step. You can create a new `#topic` the moment you type it, switch agents with `@agent`, and clean up old workstreams when they are done. Squid treats tags as the UI for your agent work: lightweight enough to create dynamically, durable enough to recover later, and visible enough that you are not guessing which terminal was doing what.

## What You Get

- **Named agent lanes:** `#topic@agent` gives every workstream a durable identity.
- **Dynamic tags:** create topics as you type, reuse sticky agents, filter by tag, and delete stale topics when the work is done.
- **Native resumable sessions:** Squid tracks session handles while the CLI owns its real context.
- **Parallel work:** different topics and agents run independently.
- **Adhoc (Goldfish) mode:** `#topic@agent!` runs a fresh one-off job immediately without polluting the main session. You can add the adhoc output to session context easily. (merging context)
- **Session vs. limited-context comparison:** compare a session lane against an adhoc prompt that includes only the last N exchanges.
- **Live progress bubble:** watch queued state, tool/status output, and partial response progress while the CLI is working.
- **Auto-compaction hint:** alerts you to /clear the session if it's stale or too many turns.
- **Context pin:** pin a useful answer and inject it into another session or adhoc turn.
- **Context bookmark:** bookmark a useful answer and use it later for context.
- **Process controls:** stop one process from the UI, stop by command, stop a topic, drain queues, clear sessions, and compact/reset context.
- **History and filtering:** scan past work by topic, agent, or adhoc lane.
- **Analytics:** review usage by time, topic, or agent, plus live process state.
- **Per-prompt usage:** every completed prompt can show input, output, cache, reasoning, cost, duration, and quota signals when the backend exposes them.
- **Phone/tablet access:** lie on the couch while your local machine keeps coding.

## Scheduled work

With worktree isolation enabled, ask an agent to schedule a local prompt or an ordered sequence for a specific time. The agent can use `schedule_create` through `agentsquid mcp`, or use `agentsquid schedule create` with the JSON input below. `agentsquid watch` is an alias for `agentsquid schedule`.

```json
{"request_key":"morning-check","run_at":"2030-04-01T09:00:00-07:00","mode":"isolated","prompt":"Check the local test results and summarize any failures"}
```

Squid starts the work once the scheduled time has arrived and the requesting turn has succeeded and synced. The schedule uses that turn’s topic, agent, repository scope, and durable sequence. Use the continuation list, show, and cancel tools to manage it. Legacy event watches and their external probes are disabled. Existing watch records stay in the database and do not become time-based schedules.

## Basic Usage

| Syntax | Meaning |
|---|---|
| `#topic@agent message` | Continue that topic/agent session |
| `#topic@agent! message` | Run a parallel adhoc turn with no session history |
| `#topic@agent!3 message` | Run adhoc with only the last 3 exchanges (normal, searched, filtered) as context |
| `/stop` | Stop the current process scope |
| `/stopall` | Stop and drain the current topic |
| `/clear` | Create new session |
| `/f`, `/filter` | Filter history to the current topic/agent lane |
| `/s`, `/search` | Search history to the current topic/agent lane |
| `/remote` | Show QR code for mobile/tablet access via Tailscale |

Session turns run in queue order within each `#topic@agent` lane. Adhoc `!` turns are independent and run immediately.

This makes comparison easy. Ask the session with `#topic@agent`, then ask a limited-context version with `#topic@agent!3`, `#topic@agent!1`, or `#topic@agent!`. You can see whether the long session is helping, whether stale context is hurting, and how much token usage each path costs.

You can also ask the current agent to delegate one local task. For example, “Run these checks in an ad hoc session”, “Ask @clarev! to review this change”, or “Send the test plan to #shore@cope”. The receiving turn starts after the sender succeeds and syncs. See [single-agent dispatch](docs/routes.md#single-agent-dispatch).

Tags are created dynamically. If you send `#release@claude ...`, Squid creates or updates the `release` topic and remembers `claude` as its sticky agent. Later, `#release ...` continues that lane without retyping the agent. Topic autocomplete lets you browse existing tags, and old topics can be hidden or deleted when they are no longer useful.

### Git identity for local repositories

When you first add local code roots through chat, Squid asks for any missing
Git commit name or email in each repository. You can skip setup and still edit
and sync files. Squid uses its own identity for internal snapshots and merges.

Saving fills only missing fields in that repository's local Git configuration.
Topics using the same repository share those settings. Squid respects existing
Git defaults and conditional includes (`includeIf`), so work and personal
repositories can use different identities.

For an existing topic, run these commands in the relevant repository on the
Squid host to set or change your commit identity.

```sh
git config --local user.name "Your Name"
git config --local user.email "you@example.com"
```

Git authentication remains separate. Use your SSH keys or credential helper
for pushes. Switching topics leaves the active GitHub CLI account unchanged.

### Interactive shell commands

Start a local shell command with `!` in chat. If it asks a question, reply below its output.

```sh
! printf 'Continue? [y/N] '; read -r answer; echo 'Reply received'
```

Reply controls appear when Squid detects a prompt. For a silent or unrecognized
prompt, tap **⌨** in the command header. Type in **Reply to command** and press
Enter or Send. The controls collapse after a successful reply. Start with
`! --interactive` to keep them visible throughout the command.
Squid highlights likely prompts and offers buttons for common yes/no questions,
short numbered ranges and requests to press Enter. Check the prompt before
tapping a button. Each tap sends a line immediately. You can always type a
reply if Squid doesn’t recognize the prompt. Quick replies disappear while
you type. Clear the reply field to bring them back.

**Waiting for input** is a hint based on the last line of output. For a password
prompt, use the masked reply field below the command. Never enter a password
in the main chat composer.

Ctrl+C interrupts and Ctrl+D signals end of input in standard terminal mode.
You can reconnect in the same browser session while the command runs.
Squid pauses the shell timer for recognized prompts, such as a password or
verification code prompt ending in a colon. A reply or new output resumes the
clock. Each command gets up to 10 minutes of extra waiting time in total.
Silent reads and unrecognized prompts still count toward the runtime limit.

Use **Show** or **Hide** to check your reply before sending it directly to the terminal.
Each new reply starts masked. **Command output is saved**,
including anything a program prints about your reply. Use trusted commands only.
This is a line input interface, not a full terminal emulator. Each command starts a
fresh shell. Use `! --no-input` for commands that need closed stdin to finish.
**Successful shell exports are shared automatically** with subsequent commands
and direct Codex and Claude turns in the same local topic and signed-in browser
session. Agents and their tools can read, print or transmit these values. Chat
saves command text and output. Masking hides typing only. Use trusted scripts
and avoid typing secrets into commands or printing the environment.

Try `! export DEMO_REGION=west`, then `! test "$DEMO_REGION" = west && echo inherited`.
For a simple command like `! ./setup.sh` or `! cd ~/work/project && ./setup.sh`,
tap **Source** to insert the dot into the draft, then review and send it.
The button appears for simple `.sh` paths. For quoted paths, arguments or
more complex commands, insert the dot yourself.
Use `! . ./setup.sh` to source a trusted, shell-compatible script. The first dot
is a command, so keep the space after it. If setup requires the project root,
use `! cd ~/work/project && . ./scripts/setup.sh`. Running `! ./setup.sh`
starts a child process whose exports disappear when it exits.

Use `! unset DEMO_REGION` to remove an override or `! env-reset` to clear all saved overrides for this session and topic.
Clearing agent context with `/clear` or starting a new agent session keeps these
exports available in the same topic and browser session. Use `! env-reset` before
starting a session that should have no saved overrides. Reset cannot revoke
credentials, change running processes or erase chat history.

Exports survive inactivity and Squid restarts. Squid encrypts them in the local
instance credentials database using a key derived from your browser session
cookie. Keep that cookie private. The same browser session can restore exports
until it expires (30 days from pairing) or is revoked. Deleting the topic also
clears them. External credentials can expire sooner and may require a new login.
Shell state such as cwd, aliases, PATH and provider settings stays separate.
Automations, shared conversations and remote turns do not inherit the values.
Login profiles and provider tool policies can override or filter them.
Commands that replace or exit the shell before capture cannot save changes.

### GitHub accounts

On the local Squid host, install GitHub CLI with multi-account support
(2.40+ with `gh auth token --user`). Run `/gh login`, copy the device code
and open GitHub on your phone. Login may change the host's active account.
GitHub CLI may save credentials in plaintext if the keyring is unavailable.

`/login gh` remains available as an alias for `/gh login`.

Use `/gh` to choose a repository and account. With one repository,
`/gh alice` pins a verified login and `/gh default` clears it. With several,
choose the destination first. Authentication also works without a repository.

Squid reads `git config --local github.account` from the backing checkout for
each routed command. Topics sharing a checkout share its selection. Within a
turn, change directories to change accounts. Outside configured repositories
or without a pin, gh follows its CLI default. Target flags such as `-R`
do not switch credentials. Standalone gh ignores this Squid convention.
Commit identity and Git push credentials remain independent.

If topic memory contains `squid.gh_account`, explicitly pin the intended
repositories, then remove that legacy key yourself. Until then unpinned
commands in that topic are blocked to prevent accidental account changes.
See [ADR 0066](docs/decisions/0066-repository-github-accounts.md).

### Edit or stop a prompt

Tap the pencil on a queued or running turn to cancel it. Once Squid confirms cancellation, it restores the prompt and attachments in the regular composer and stashes any existing draft. You can change the route, text, or attachments before pressing **Send**.

Sending creates a new turn on the selected route. The original queue position is lost, and later prompts can run while you edit. Nothing is resubmitted automatically.

Use **×** to cancel without editing. Continuations, prompt loops, and Flow turns only offer Stop. Edit also disappears when Squid starts syncing changes.

After completion, the response carries usage metadata. Instead of guessing what a turn cost, you can inspect tokens, cache reads/writes, reasoning tokens where available, duration, cost, and quota deltas. The analytics view rolls this up by time, topic, and agent so you can see which lanes are expensive and which models are doing the most work.

### Manage agents on mobile

Open **Agents** and swipe horizontally inside the table to see each local
agent’s runtime, model, home mode and working directory (**CWD**). Names stay
pinned on the left and actions stay on the right. Column headers stay visible
as you scroll down the table.

Switch to **Harnesses** or **Providers** to browse the available options.
Each list scrolls below the tabs. Use **[Remotes](#direct-remote-squid-agents)**
to connect another Squid host.

### Use two Codex subscriptions

Add a second Codex provider to the existing `providers:` section of
`squid.yaml`. For example:

```yaml
cope:
  label: Codex Personal
  auth: {type: subscription, dedicated_login: true}
  supported_apis: [/v1/responses]
```

Create a Codex agent using `cope` and **User Home**. Select that agent in
chat and run `/login`. If your agent is named `cope`, you can type
`#default@cope /login` to target it directly. Squid keeps its Codex login and
sessions in
`~/.squid/provider-homes/cope/.codex/`. The existing `openai` provider
continues to use the host login. See [ADR-0058](docs/decisions/0058-persistent-credential-profiles.md).

### Use two Claude subscriptions

Add a second native Claude provider under `providers:` in `squid.yaml`.

```yaml
clape:
  label: Claude Personal
  auth: {type: subscription, dedicated_login: true}
  supported_apis: [/v1/messages]
```

Assign `clape` to a Claude Code agent using **User Home**. Select that
agent in chat and run `/login`. Squid derives that provider's
`CLAUDE_CONFIG_DIR` and uses the one-shot Claude runner. On macOS, dedicated
Claude logins support fresh manual turns. On Linux, resume and automation
require the same verified credential.
[ADR-0059](docs/decisions/0059-dedicated-claude-subscription-providers.md)

## Couch Coding With Tailscale

Squid is most useful when your local machine can keep working while you are away from the desk.

Tailscale is a good fit for this. Its Personal plan is free for non-commercial personal use, and it creates a private WireGuard-based network across your own devices. Your phone, tablet, laptop, Mac mini, and workstation can talk inside the tailnet without opening a public port.

Squid always binds to `127.0.0.1`, it never exposes itself directly on the network. Starting squid automatically configures two `tailscale serve` rules if Tailscale is installed, and prints both URLs to the console:

```bash
agentsquid start   # run in the background and configure tailscale serve
agentsquid         # run in the foreground for debugging
```

```text
agentsquid is up -> http://127.0.0.1:8000
  https://<machine-name>.<tailnet>.ts.net/
```

For remote browsing, use the full HTTPS hostname on the default port
(443). Enable [MagicDNS](https://tailscale.com/kb/1081/magicdns) on your
tailnet so the hostname resolves. The Tailscale certificate covers the
full hostname. Squid may also print a raw Tailscale HTTP URL from its
legacy TCP forward. Browser pairing and dashboard access require HTTPS
or a localhost URL through an SSH tunnel.

### Pair a browser

1. Open the pairing link printed by Squid at startup in a browser on the host.
   Each link works once and expires after five minutes. To get a fresh link, run
   `agentsquid pair-browser` as the same OS user who runs Squid. From a source
   checkout, `./bin/pair-browser.sh` prints both the link and the key. The resulting
   browser session lasts up to 30 days.
2. To pair a phone or tablet, connect it to your tailnet. In the paired
   browser, type `/remote`, select **Tailscale**, and click **Generate pairing
   QR**. Scan the QR and open the resulting HTTPS link on the new device.
   You can also use **Copy link**. Treat the link as a credential until it
   is used or expires.

If all browser sessions expire while you are away, SSH in as the Squid OS
user and run `agentsquid pair-browser`. Verify that you are on your Squid
HTTPS page, then paste the full link or just the key after `#code=`.
The browser sends only the key to the current Squid address, even if the
link points to localhost.

If HTTPS is unavailable, forward the Squid port over SSH. For example,
if Squid listens on port 7010:

```sh
ssh -L 127.0.0.1:7010:127.0.0.1:7010 user@host
# In the SSH session:
agentsquid pair-browser
```

Keep SSH connected while opening the printed localhost link on your
computer. The new session belongs to that localhost URL. Use `/remote`
from that session to pair a browser at the Tailscale HTTPS URL. Substitute
your configured Squid port in both positions if it differs.

### Reaching other local services over the tailnet too

If this machine also runs other local servers — an [Ollama](https://ollama.com)
or oMLX instance for local model inference, for example — you can give each
of them the same one-tap, no-VPN-on-the-client remote access squid gets,
from your phone or any other device on the tailnet, without setting up
anything beyond Tailscale itself. `tailscale serve` supports multiple
concurrent rules at different ports on the same node, so this doesn't touch
or compete with squid's own rule at 443 — each service gets its own port.

**Example — Ollama**, which listens on `11434` by default:

```bash
ollama serve                                            # already running as a background service after install, usually
tailscale serve --bg --https=11434 127.0.0.1:11434
```

Now `https://<machine-name>.<tailnet>.ts.net:11434/` reaches Ollama's API
from any device on the tailnet, same as squid's URL reaches squid.

The pattern is the same for any other local server — substitute whatever
port it actually listens on:

```bash
tailscale serve --bg --https=<their-port> 127.0.0.1:<their-port>
```

```text
https://<machine-name>.<tailnet>.ts.net:<their-port>/
```

Useful for hitting a local model server from your phone or another machine
on the tailnet without exposing it to the public internet or opening a
router port.

### Linux desktop and headed Playwright

On a headless Linux host, run a persistent VNC desktop as the same user
as Squid. Squid connects only to `127.0.0.1:5901` (X display `:1`).
Every directly paired browser can attempt full control and see other
topics’ windows after sign-in. Use a dedicated account, require a VNC
password and keep the listener on loopback. Shore-only sessions cannot connect.

For example, on Debian with [TigerVNC](https://manpages.debian.org/trixie/tigervnc-standalone-server/tigervncserver.1.en.html)
and XFCE, use an unused display `:1`:

```sh
sudo apt install tigervnc-standalone-server tigervnc-tools xfce4 dbus-x11
tigervncpasswd
tigervncserver :1 -localhost yes -SecurityTypes VncAuth -- xfce
```

Set `desktop_control: true` under the existing `server:` section in
`~/.squid/squid.yaml` and restart Squid. Open **Status → Desktop** or
`/desk` in a paired browser and enter the VNC password. Viewing starts
in read-only mode. Switching to control can interfere with a running test.

Squid sets `DISPLAY=:1` for local agent processes and asks agents to run
browser tests headed. Try `npx playwright test --headed`. Headless tests
and separate `xvfb-run` displays stay invisible. If X authentication fails,
check that Squid uses the session’s X authority file (usually `~/.Xauthority`).

Squid does not start or stop TigerVNC. Start it before tests, even if the
viewer is closed. After a reboot, restart the session or use a service.
To disable access, set `desktop_control: false`, restart Squid and stop
the desktop separately with `tigervncserver -kill :1` when finished.

### Mac Screen Sharing

Desktop is available by default on macOS. It lets **every directly paired browser**
connect to the Mac’s Screen Sharing service and attempt full desktop control.
Only pair browsers you trust. Shore-only sessions cannot use it.

1. On the Mac, open **System Settings → General → Sharing → Screen Sharing**.
   Turn it on and limit access to the Mac accounts you intend to use.
   Use Mac account authentication. Leave the separate legacy VNC password disabled.
   Screen Sharing also listens outside Squid, so restrict network access and
   never forward port 5900 to the internet.
2. From a directly paired browser over HTTPS (or localhost), type `/desk`
   in chat or open **Status → Desktop**. Sign in with the Mac account’s
   short username and password. After sign-in, this browser remembers the
   username. Squid never saves the password.

On a multi-monitor Mac, choose **All** or a single display in the Desktop
toolbar. Squid remembers your choice and requests updates for the visible
region to reduce network traffic. If Squid can’t match the shared desktop
to the Mac’s display layout, it shows the full desktop.

On touch-first devices, Squid reduces the resolution of large Raw updates
before sending them to the browser. The live statistics show **Raw 1/2**,
**1/3** or **1/4** for sampled updates. Zoom in for finer detail. The Mac’s
display resolution and pointer coordinates stay unchanged.

Tap the live indicator for statistics. **WS payload** counts outgoing binary
bytes after WebSocket compression on the current connection, excluding
headers and TLS. Mbps averages the interval between readings. **Full refresh**
times the request until decoded updates cover the requested area. It excludes
superseded requests and does not measure when the phone paints the result.
Run `python -m benchmarks.desktop_stream` from the repository root to compare
compression and sampling on synthetic frames without accessing a desktop.

Sessions start in **view-only** mode. Drag with one finger to pan or use
the mouse wheel to zoom. In either mode, pinch to zoom, drag with two
fingers to pan, or tap **Reset zoom and position**.

In **Control** mode, drag one finger to position the pointer. Lift your
finger, then tap near the pointer to click or hold there for at least
0.6 seconds to right-click. To type, click in the Mac text field first,
then open the keyboard. Your draft stays on your device until you send it.

| Action | With a draft | With an empty draft |
| --- | --- | --- |
| Phone keyboard **Send** | Send text only | Press Enter on the Mac |
| Desktop **Enter** | Send text, then press Enter | Press Enter on the Mac |
| Desktop **Backspace** | Edit the draft | Press Backspace on the Mac |

**Expand** fills the window. **Pin** keeps Desktop above chat when you
dismiss the popup. Hiding Desktop or backgrounding the tab switches the
live session to view-only. Reopen it in the same tab within an hour to
resume while the connection stays live.

After a network drop, the tab retries automatically for up to 30 minutes.
After a reload or app restart, open **Desktop** within that window using
the same paired browser. Squid keeps only the most recently disconnected
session for that pairing and resumes in view-only mode. A Squid server
restart, expired session, or unusually large unfinished screen update
can require a new sign-in.

Use **Disconnect** (the unplug icon) to end the live session and clear
any saved connection for that pairing. Other active tabs stay connected.
If you’re offline, the server releases the connection when the 30-minute
window expires. Disconnecting does not lock the Mac.

If connection fails, check that the Mac is awake, Screen Sharing is enabled,
and your account has access, then select **Retry**. The Squid host must
already be running. Desktop cannot wake a sleeping host or unlock FileVault
before startup. Only the shared desktop is available, with no app picker.
To disable the bridge, set `desktop_control: false` under `server:` in
`~/.squid/squid.yaml` and restart Squid.
Turn off macOS Screen Sharing separately if you no longer use it.

The [noVNC 1.7.0 source](ui/vendor/novnc-1.7.0/core/rfb.js) ships unminified
with Squid under [its own licenses](ui/vendor/novnc-1.7.0/LICENSE.txt).

## How Squid Is Different

Squid is not another general AI chat app. Open WebUI and LibreChat are broad self-hosted chat platforms for many providers, RAG, plugins, users, memory, and web search.

Squid is narrower: it controls real local coding-agent CLIs and preserves their session behavior.

Most chat UIs send messages to a model API and render text back. Even when they support tools or agents, the chat app is usually the runtime. Squid is different: the runtime is still the local CLI agent. Claude Code, Codex, Cursor Agent, OpenCode, Pi, and Antigravity are the process doing the work on your machine. Squid is the interactive control layer around those processes.

That difference matters:

- **Real CLI sessions, not copied chat history:** Squid uses the agent’s native session instead of pretending to be the agent with a replayed transcript.
- **Working-directory awareness:** sessions are tied to the cwd where the CLI actually runs, which matters for local project context and resume behavior. You can change it to your local home to inherit all the settings. (note: this will burn a bit more tokens for additional context)
- **Process ownership:** Squid can show live processes, kill the exact running job, drain queued jobs, and recover after disconnects.
- **Topic and agent lanes:** `#topic@agent` is closer to a named terminal workspace than a chat room. You can easily filter it to look like a chat room.
- **Progress while work happens:** the thought bubble surfaces status, queued state, tool activity, and partial output before the final answer lands.
- **UI plus command control:** click to stop a specific run, or type commands like `/stop`, `/stopall`, `/clear`, and `/filter`.
- **Analytics attached to real work:** token usage is tied to each prompt and can be rolled up by topic, agent, or time.
- **Built-in context experiments:** compare a native resumed session against an adhoc turn with only selected recent context.
- **Local machine as the backend:** your Mac mini or workstation stays the execution environment, so the agent has the same filesystem, shell, credentials, and installed tools it would have in a terminal.

| Category | Examples | Squid's difference |
|---|---|---|
| Self-hosted AI chat | Open WebUI, LibreChat | Squid runs local CLI coding agents instead of replacing them with a provider chat UI. |
| Single-agent CLIs | Claude Code, Codex CLI, Cursor Agent, OpenCode, Pi, Antigravity | Squid gives them shared browser/mobile UI, topics, queues, history, controls, and analytics. |
| IDE agents | Cursor, Cline, VS Code Copilot | Squid is editor-agnostic and works even when the IDE is not open. |
| Terminal pair programmers | Aider, OpenCode | Squid is an orchestration layer, not a coding engine. |

Use the agent directly when one terminal is enough. Use Squid when you want several local agents, named sessions, mobile access, process control, recoverable long-running work, and analytics that explain what each lane is costing you.

## Architecture

```text
Browser / phone / tablet
        |
        | WebSocket (/ws/v1, versioned protocol) + HTTP
        v
FastAPI Squid server
        |
        +-- SQLite history, stats, topics, session handles
        |
        +-- TopicDispatcher
              |
              +-- FIFO worker per #topic@agent session lane
              +-- ephemeral worker per adhoc ! turn
        |
        +-- local CLI subprocesses
              claude / codex / cursor-agent / opencode / pi / agy
```

The CLI owns the real conversation context. Squid stores history, stats, topics, active session IDs, cwd locks, and UI state needed to make the workflow manageable. Session turns use native resume. Adhoc turns build an explicit limited-context prompt, which makes the two modes easy to compare.

Live updates (streamed responses, queue/process state, multi-device sync) run over one versioned WebSocket protocol by default. Bounded HTTP requests still handle static assets, auth, history/search, and config. The older SSE transport is still available (`realtime.transport: sse` in `squid.yaml`, or `auto` to let the client fall back) and shares the same underlying event producers, but it's a legacy path being phased out as WebSocket reaches full parity.

## Good Fit

Squid is a good fit if:

- You run multiple coding-agent terminals at once.
- You want to recover and operate sessions by name.
- You use a local Mac mini, workstation, or always-on machine for agent work.
- You want phone/tablet control without moving execution to the cloud.
- You compare or combine several agent CLIs.
- You want to compare full-session context against limited-history prompts.
- You care about token usage, cost, cache behavior, and per-topic or per-agent analytics.

It may be overkill if:

- You only ever use one agent in one terminal.
- You want a hosted team chat product.
- You want Squid to be the coding agent itself.

## A local file is missing during an agent turn

If a command works in your checkout but fails in chat, run `git check-ignore -v -- filename`
in the checkout to see whether Git ignores the file. Squid links ignored files
matching `.env`, `.env.*` and `*.env` (including `secrets.env`) into isolated turns
by default. Edits through these links change the original immediately and bypass
Squid’s diff and revert controls.

To share another ignored file such as `.dev.vars`, update the `worktree` section
in `~/.squid/squid.yaml` and restart Squid after active turns finish. The list
replaces the defaults. Use `[]` to disable individual file links.

```yaml
worktree:
  link_ignored_files: [".env", ".env.*", "*.env", ".dev.vars"]
```

## Turn worktree storage

For faster turn startup, keep both your code repositories and Squid’s temporary
worktrees on local SSD storage. Large repositories on HDDs or network mounts
can be slow to read. If you can move only one, prioritize the code repository
for read-heavy stalls. Squid reads Git objects and local changes there before
writing the turn files. On cloud VMs, check disk latency and IOPS limits even
on SSD-backed volumes.

To move temporary worktrees from `~/.squid/worktrees`, set `directory` under
`worktree` in `~/.squid/squid.yaml` and restart Squid after active turns finish.

```yaml
worktree:
  directory: /mnt/ssd/squid-worktrees
```

Use a dedicated, writable directory outside all repositories. Absolute paths
and paths starting with `~/` are supported. Existing worktrees stay in place.

## Diagnosing Linux VM freezes

While the server runs on Linux, a separate thread logs `vm_io` every five
seconds to the daily rotating server log. After a restart, check the UTC
timestamps around the incident, including rotated logs.

```sh
grep -h 'vm_io ' ~/.squid/logs/server.log* | sort | tail -100
```

Read and write rates cover the whole VM's block I/O, including other
processes. Dirty and writeback memory are in KiB. `blocked` counts tasks
waiting for I/O at sample time. Where Linux exposes I/O pressure,
`io_pressure` warns when at least one task stalled for 20% of the interval
or all non-idle tasks stalled for 5%. Missing counters are omitted.

`sample_gap` means at least ten seconds elapsed between samples. A gap
alone cannot identify the cause. A hard lockup or power loss can prevent
the final samples from reaching disk. Check the VM's kernel logs and host
storage metrics for the same time window.

## Releasing

See the [RC and stable release runbook](docs/release.md) for release preparation,
feature notes, publication lanes, and completion checks.

## Direct remote Squid agents

A local alias can send a human chat turn to an agent on another Squid.
The remote host runs the agent with its own login, working directory and
session. The local host records the transcript. Closing the laptop leaves
accepted work running. On reconnect or restart, local Squid retrieves the
missing events or the saved answer. Files stay on the remote host.

For direct shared chats, open the context cart and click **Topic memory**
to view or edit the selected host’s full `memory.md`, including its Squid
settings. Both hosts need remote memory support. The existing full pairing
allows edits. The last save wins across all agents and subtopics under that
root on that host. Local memory stays separate. If the host is offline,
retry when connected. Ad hoc and legacy remote chats skip topic memory.

With a remote alias selected, use `/login claude` or `/login codex` to sign in
on the execution host. Both hosts need remote login support. The same paired
key that lets you prompt the agent can change its subscription login, which
may also affect other agents using that account. The sign-in panel relays
terminal output and input (including one-time codes) over WSS. The CLI stores
credentials on the execution host. No login turn is added to chat history.
If the peer connection drops, start sign-in again.

**Stop** requests remote cancellation. If the host is offline, Squid
keeps retrying and shows the pending request. **Abandon locally** ends
tracking and stops cancellation retries. The remote agent may still run
and incur charges. Check the remote host before repeating the prompt.

**Give keys only to hosts you trust to run commands as the remote user.**
A key allows prompts to every current and future local agent across topics.
Agents can edit files, run commands and incur provider charges. Remote
aliases are excluded. A key can observe and cancel its own turns and
desktop turns in conversations shared with that key.

1. Keep Squid on loopback. Expose the remote host through a trusted HTTPS
   proxy such as Tailscale Serve. Forward WebSockets and the HTTPS scheme
   to `/ws/peer/v1`. The connecting machine must trust the certificate.
2. On the remote Squid, open **Agents → Remotes**. Name
   the key after the connecting machine, select **Generate API key** and
   copy it. Squid displays the key once and stores only its hash and ID.
   Copy the key before leaving the tab. Discarding the displayed secret
   leaves the key active until you revoke it.
3. In the same settings on the connecting Squid, enter a short host name
   like `desk`, the address (for example `desktop.example.ts.net`, default
   port 443), and the key. Leave **Providers** blank to import all agents,
   or enter comma-separated remote provider IDs such as `work, personal`.
   Select **Add host**. The client stores the key
   in its private instance credential database and discovers the remote
   agents. Leave **Alias prefix** blank for `desk_`, or enter a literal
   prefix like `r` for `@rcodex` or `r_` for `@r_codex`. No restart is required.
4. Send `#project@desk_codex review the tests`. Another topic starts a
   separate session. Returning to `#project@desk_codex` resumes it. Ad hoc
   turns are separate. Use **Refresh** to update the list after agents
   change. Agent definitions and provider logins stay on the remote host.

Under **Remotes**, choose providers on the host and select **Save**.
This updates the local list immediately and applies to future refreshes.
Select **All providers, including new ones** to follow every provider.
Discovery still fetches the full catalog. Import choices do not restrict the
remote API key or change quota mappings.

The **Agents** tab lists local and imported agents together. Choose
**✎** to edit a remote alias in the form at the bottom. Only the alias and
**Enabled** are editable. Turn off **Enabled** and save to
remove it from mentions. Disabled agents remain in the list.

Choose **✕** and confirm **Remove locally** to remove an agent from both the table
and mentions. This preserves the remote definition and past messages.
To restore it, expand the agent count under its provider in **Remotes**,
check the agent and select **Save**.

In **Remotes**,
expand **Alias prefix** on a connected host to change its default prefix.
Refresh keeps local overrides. Changing aliases leaves provider rules and
remote definitions intact. Update saved mentions that use the old names.

Renaming an alias or changing its prefix keeps the same remote sessions.
Stats groups identified turns under the current alias, while transcript
messages keep the name used when sent. Deleting and recreating an agent
on the execution host gives it a new identity, even with the same name.
Use **Agents → Remotes → Refresh** to discover its replacement. Earlier
usage remains separate under the old destination and identity. Turns from
older peers without verifiable IDs appear under a legacy destination label.

Keys remain valid until revoked. **Disconnect** removes the saved client
connection. **Revoke** on the issuing host invalidates the key for all
clients using it. Neither action stops work already launched. To rotate a
key, finish pending turns, generate a replacement, reconnect with it and
revoke the old key. A new key starts separate remote sessions.

Only select context you intend to share. Topic memory stays on its own host. Local attachments,
shell commands and shared checkouts are unsupported.
Existing file-based connections retain their original restrictions. Use
a distinct host name for new aliases and avoid collisions with local agents.


### Continue a conversation on either host

Start a new regular chat from the laptop with a discovered desktop agent,
for example `#squid@desk_codex`. With a desktop API key named `laptop`,
the desktop creates `#squid.laptop@codex`. An occupied name becomes
`#squid.1.laptop`, then `#squid.2.laptop`. Open the linked topic on the
desktop to continue the same session. Existing private chats stay separate.

The **Shared** line below the topic chip shows where prompts run, the
linked topic and the connection status. **Connected** means the two Squids
recently exchanged a sync request for this link. **Offline** can also mean
the alias is disabled or the link is no longer available. The desktop
shows **Revoked** when its key has been removed. Previously received
messages remain readable.

The desktop queues prompts from both sides and uses its own `#squid` memory,
code roots and provider rules. The laptop checks its own rules when sending.
Before sending a direct shared prompt, the laptop checks the desktop's root
topic. If it has no code root decision, choose folders on the desktop or
select **Not a code project**. The choice applies to all desktop subtopics
under that root. Cancel keeps the draft. A paired key can suggest desktop
folders and set an undecided root, but cannot replace an existing decision
through this setup form.

Receiving a desktop message requires no laptop provider approval. Both sides
can stop an active turn. Desktop prompts and replies, isolated follow-on
steps, filtered tool activity, status and usage sync back to the laptop,
including after a disconnect. Anything you put in a shared prompt or visible
answer can be read on the other machine.

Sharing requires two compatible versions and a named API key. Existing
one-way sessions, file-based connections, ad hoc turns, loops, Flows and
Watches keep their previous behavior. Use a fresh topic for a new link.
Files, native session IDs and provider credentials stay on the execution host.

### Remote follow-on steps

When both hosts support continuations, a one-shot agent on the execution
host can declare up to 30 ordered, isolated steps with `agentsquid continue`.
That host must have worktree isolation enabled. Each step starts after
the preceding turn succeeds and syncs. Each prompt and answer appears
in the initiating transcript with its own tool activity, status and usage.
Reconnecting recovers missed steps. Stop the active turn to cancel the
remaining sequence. A failed step stops the sequence.

The execution host checks the pairing, agent, provider and repository scope
again before each step. Peer credentials cannot schedule future runs,
request host Git or publication steps, route work or search host history.
The initiating host only records the transcript.

### Sequential prompt loops

Use `#squid@cope*2 review and fix` for up to two passes in the regular
session. Use `#squid@cope!*2 review and fix` for a fresh review on each
pass. Each pass waits for the previous pass to succeed and sync, so the
next review sees the updated files. Fresh passes receive the original
prompt and any selected starting context without the previous answers.
The same rules apply to remote aliases. A failure, cancellation, or explicit
early stop ends the loop.

### Remote loops, Flows and Watches

Prompt loops, Flow members and Watch agents can use remote aliases. The
execution host runs each turn and owns its loop passes. The initiating host
owns the Flow or Watch and records the transcript and usage. Remote loops
require a one-shot agent on the execution host. Refresh the host before
scheduling work. Squid pins the remote agent identity, provider and
settings when it plans a Flow step or saves a Watch grant. If any of these
change, the step fails or the Watch stops. It does not run on the new agent.

A Watch rechecks its grant before it starts a remote turn and while the turn
is running. Revoking the grant requests cancellation on the execution host.
A remote Flow or Watch step finishes only after the execution host commits
its sync result. A failed sync fails the step. Remote members cannot declare
follow-on steps or publish local tasks.

### Remote provider policies and usage

For a topic with provider rules, qualify each remote provider with its
host name. For example, this topic allows the local personal provider
and a differently named provider on the desktop.

```yaml
squid:
  allow_providers: [openai_pers, desk/personal]
  deny_providers: [desk/work]
```

A bare provider name applies locally. A restricted topic prompts for
one-time approval for unlisted remote providers, including topics with
only a deny list. A qualified denial always wins. Existing restricted
topics may need qualified entries. A replacement host with a different
database identity needs a new name and its own permissions. File-based
connections use the configured `host:port` in place of the short name.

**Stats → Execution host** filters recorded turns by the machine that
ran them. The filter appears after a remote turn is recorded. The
initiating Squid includes its own remote requests alongside local work.
It does not import unrelated work from the other machine. Avoid adding
the two hosts' totals together because both retain the same execution.

### Sharing quota across hosts

In **Agents → Remotes**, select **Refresh** to review agent changes and
quota sharing by provider. Expand the selected agent count under a provider
to choose individual agents. New agents are selected by default for enabled
providers. Previously excluded agents stay unchecked. One quota choice
covers all eligible agents under that provider.

For a new provider group without a remote fingerprint, Squid
suggests sharing with a compatible local provider of the same ID. Verify
that both use the same quota. Existing groups keep their current choices.
After **Refresh**, **Save** rechecks the host and saves the changes and
available meter readings. You can also edit saved selections offline. **Cancel** leaves the saved settings untouched.

Squid compares pairing-specific account fingerprints for identifiable Codex
and dedicated Claude logins with the same gauge type. A match groups new
usage under the local provider and lets Squid refresh its meter. If the
remote sends a fingerprint that has no local match, usage stays separate.

When the remote reports a gauge without an account fingerprint, choose
**Keep separate** or **Share with** a local provider. One choice applies to
all agents on that host using the same remote provider and gauge. The menu
matches native subscription harnesses across gauges. For example, enterprise
Claude using `squid` can share with personal Claude using `claude`. Older
peers that omit the harness still use gauge matching.

Only share usage if both providers draw on the same quota. Enterprise
providers for different services can all use the generic `squid` gauge.
Review manual choices after changing logins. Sharing leaves provider
permissions and past turns unchanged. New turns retain the reporting prefix
from dispatch. Per-turn statistics preserve the execution host, original
provider, reporting provider and model across reconnects and mapping changes.
Squid rejects a second local turn claiming the same remote execution.

Peers without provider profiles remain separate.

**Chat gauge for remote agents**

- An automatic account match or **Share with** selection uses the local
  provider’s gauge and color.
- For a separate Claude or Codex account, Squid asks the remote host for
  quota usage. Hover over the gauge to see the host. Older hosts may
  return only a percentage. Update the remote host to also share its
  provider color, reset times, and weekly usage when available.
- If the separate provider has no supported meter or the host is offline,
  the chart shows seven days of token usage recorded by this Squid for
  the selected agent on that host.
