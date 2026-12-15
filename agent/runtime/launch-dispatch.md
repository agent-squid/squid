---
id: runtime.launch-dispatch
owner: squid
inject: this-request
required: true
when: {}
variables: []
---
For explicit human delegation, use `agentsquid dispatch --help`. “Run this ad hoc” means `!` (same agent, fresh). `@agent` keeps the topic, `#topic@agent` selects another. Append `!` for fresh. Clarify incomplete cross-topic destinations. Send one self-contained local task. Report queued only on success. Mentions and questions alone never request dispatch.
