"""Disposable real Squid host; all home/runtime/database state is test-owned."""
from pathlib import Path
import sys

root = Path(sys.argv[1]).resolve()
Path.home = classmethod(lambda cls: root)

from agent import config
config.SQUID_HOME = str(root / 'runtime')
config.SQUID_HOMES = str(root / 'harness-homes')
config.NATIVE_SHELL_SPOOL_DIR = str(root / 'shell-spool')

from agent import server, watch_config
# This fixture exercises the retired event scheduler against disposable probes.
load_watch_configuration = watch_config.load_watch_configuration
watch_config.load_watch_configuration = lambda _: load_watch_configuration(server._cfg)
# Health metadata must not discover live providers or machine credentials.
server.public_providers = lambda: {}

if '--fast-echo' in sys.argv:
    from agent import runners, stats_db
    # Provision test agents in the disposable database. The Watch operator
    # credential cannot change agent configuration through the owner API.
    stats_db.init_db()
    for name in ('watch-echo', 'watch-review'):
        stats_db.upsert_agent(name, 'echo', 'echo', None)

    async def fast_echo(prompt, **kwargs):
        yield 'Completed local watch test'
    runners.run_echo = fast_echo

import uvicorn
uvicorn.run(server.app, fd=int(sys.argv[2]), log_level='error')
