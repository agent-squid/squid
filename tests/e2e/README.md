# Squid — End-to-End Tests

The default Playwright suite for `ui/` mocks backend endpoints. The separate
[web upgrade test](#fresh-install-and-web-upgrade) runs a real server in Docker.

## Setup

```bash
cd tests/e2e
npm install
npx playwright install chromium
```

The browser pairing tests render the Python-generated page using the
repository's `.venv/bin/python`. Set `PYTHON` to another interpreter with
Squid's dependencies installed if needed.

## Running

```bash
# Headless (CI)
npm test

# Headed with slow motion — watch tests execute in a real browser
SLOWMO=700 npx playwright test --headed

# Interactive UI — step through tests, inspect DOM snapshots, view timelines
npm run test:ui

# Single test by name
npx playwright test --headed -g "does not appear in DOM before done"
```

## Test coverage

| Test | What it verifies |
|---|---|
| `does not appear in DOM before done` | Core invariant: response bubble is withheld from the DOM until the `done` SSE event. Holds the stream open mid-flight and asserts the bubble is absent, then releases. |
| `appears at bottom of #messages on done` | The stats line is the last child of `#messages`, confirming the bubble landed at the bottom. |
| `content is markdown-rendered in final bubble` | `marked.parse()` runs at `done`, not during streaming — bold and inline code render correctly. |
| `thinking bubble collapses to toggle when status events present` | Status events produce a collapsible `▸` toggle; the thinking bubble is not removed. |
| `thinking bubble removed when no status events` | Pure content stream — thinking bubble is cleaned up on `done`. |
| `error appears at bottom in bubble` | Error event puts a bubble with error text at the bottom, not mid-list. |
| `two concurrent responses both land at bottom without early bubble insertion` | Two parallel streams held open; neither bubble appears until its own `done` fires, and they appear in completion order. |
| `completed response moves to bottom instead of replacing its status bubble` | A pending response recovered from history completes after a newer response and is appended at the bottom rather than rendered at the old status position. |
| `tracker discovers a process after refresh and clears when it finishes` | Startup detects an already-running backend process and keeps polling until the tracker clears automatically. |
| `opening the tracker restarts polling until an external process finishes` | Clicking an idle tracker restarts continuous polling rather than performing a one-time refresh. |
| `an empty pre-chat poll does not stop tracking the newly started process` | The initial empty process result before `/chat` registration cannot prematurely stop the polling interval. |
| `an older running poll cannot overwrite a newer completed state` | Out-of-order process responses cannot restore stale blinking after a newer poll reports completion. |

## Architecture

- `mockBackend(page)` — stubs all non-chat endpoints (`/health`, `/history`, `/quota`, etc.)
- `holdChat(page)` — captures the `/chat` route without fulfilling it, returning a `fulfill(body)` function the test controls. Used to assert mid-stream state.
- `sse(...events)` — builds a valid SSE body string from an array of `{ event, data }` objects.
- `look(page, ms)` — `waitForTimeout` pause so you can observe the current state when running headed.

## SLOWMO

`SLOWMO` (ms per action) scales the per-test timeout automatically
(`SLOWMO * 20`). Use `700` for comfortable viewing, `2000+` to read each step.

## Fresh install and web upgrade

Run both checks for installer or updater changes. The first tests the website
installer against a published package. The second tests the current Squid UI
and server together, including changes that have not shipped yet.

From the **agentsquid.ai** repository, choose a version available on PyPI:

```bash
bash scripts/test-install-linux.sh debian:bookworm-slim 0.1.8rc1
# Optional installer upgrade from a running older version
bash scripts/test-install-linux.sh debian:bookworm-slim 0.1.8rc1 0.1.7
```

From the **Squid** repository root, after the Playwright setup above:

```bash
bash tests/e2e/web-upgrade.sh
```

Use a local Docker daemon with a native Linux image, network access, Bash,
Python 3 and uv. The web test builds two disposable wheels from this checkout
inside Debian. Their synthetic versions (9999.0.0rc1 and 9999.0.0) keep them
distinct from published releases. Nothing is uploaded. Chromium intercepts only
the PyPI latest-version response. The paired browser uses Settings to remove
the pin and upgrade through the real server and uv.

The test checks the spinner, hidden Update button, automatic reload, green
confirmation, changed boot time, installed version and removed pin. It prints
the temporary directory containing screenshots and removes the container on
exit. This checks the update mechanism, not compatibility between different
revisions. The shell installer upgrade cannot substitute for the browser test.
