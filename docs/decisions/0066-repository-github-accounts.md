# 0066 Repository GitHub accounts

This supersedes the topic selection in [0065](0065-github-accounts.md).
Login, device authorization and CLI credential storage stay unchanged.

Different repositories in one turn may need different accounts. The host
resolves configured roots to backing repositories and passes a path map
including each repository's isolated worktree directory to the PATH wrapper.
The closest mapped ancestor wins. Each invocation reads local
`github.account` there, so changes apply across topics sharing that checkout.
New roots require a new runner. Host PR calls use the publication repository
regardless of process directory. Target flags and API URLs never change
credentials. Unmapped directories and unpinned repositories follow the
host CLI default, with ambient tokens removed in routed processes.

The picker verifies the account before writing its login. The wrapper uses
`gh auth token --hostname github.com --user LOGIN` and passes the result
only to the real CLI. Failed lookups stop execution. There is no account
switch, credential retry or credential broker. Provider HOME overrides
retain the host CLI configuration path. This guards against accidental
mixing. An unrestricted same-user process can bypass PATH or read credentials.

Standalone gh ignores this key. Git author name and email, SSH keys, remotes
and Git credential helpers are unchanged. Push uses Git transport credentials.

Legacy topic gh_account values never select accounts. The picker warns and
unpinned commands stop until the user removes the old key. Explicitly pin
only intended repositories first. Squid never automatically migrates files.
