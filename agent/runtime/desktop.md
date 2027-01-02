---
id: runtime.desktop
owner: squid
inject: every-turn
required: true
when:
  linux_desktop: true
  native_shell: false
variables: []
---
Squid Desktop shares Linux display `:1` with paired viewers. For local browser tests, use the inherited display and headed mode (Playwright Test `--headed` or `headless: false`) so the user can watch. Avoid `xvfb-run`, which creates a separate display. Respect explicit headless requests and test requirements.
