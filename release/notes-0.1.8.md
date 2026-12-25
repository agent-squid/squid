# AgentSquid 0.1.8

Highlights since 0.1.7, including RC1.

- Run prompts on paired Squid hosts, share conversations, and check usage and quotas across hosts. You can also review and edit a paired host’s topic memory.
- Follow queued prompts, active Flows, and multi-step work in chat and Status. Cancel a queued or running prompt to edit it in the composer.
- Paste images into chat, preview PDFs on mobile, and keep favorite files and folders handy across sessions.
- Choose light, dark, or system appearance and customize topic tag colors. WebSocket is now the default transport.
- Watch update progress in Settings. After the server restarts, Squid returns to Settings and confirms the running version.

This release updates the Python package only. The Shore browser client is unchanged.

## Upgrading

Finish active prompts before updating. The update restarts the server and stops any remaining prompts. If you installed an exact version with uv, the web updater asks before removing that pin and switching to stable releases.

To install the stable release from the terminal, run:

```sh
curl -fsSL https://agentsquid.ai/install.sh | bash
```
