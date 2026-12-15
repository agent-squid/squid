"""Dispatch client commands before importing server configuration or UI state."""
import sys


def main():
    if len(sys.argv) > 1 and sys.argv[1] == 'pair-browser':
        from .instance_auth import pair_browser_cli
        return pair_browser_cli(sys.argv[2:])
    if len(sys.argv) > 1 and sys.argv[1] == 'search':
        from .history_cli import main as search_main
        raise SystemExit(search_main(sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] == 'dispatch':
        from .route_cli import dispatch
        raise SystemExit(dispatch(sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] == 'route':
        from .route_cli import main as route_main
        raise SystemExit(route_main(sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] == 'mcp':
        from .shared_mcp import main as mcp_main
        raise SystemExit(mcp_main(sys.argv[2:]))
    if len(sys.argv) > 1 and sys.argv[1] in {'continue', 'schedule', 'watch'}:
        from .continuation_cli import main as continue_main
        raise SystemExit(continue_main(sys.argv[2:], command=sys.argv[1]))
    if len(sys.argv) > 1 and sys.argv[1] == 'tools':
        from .watch_cli import main as watch_main
        raise SystemExit(watch_main(sys.argv[1:]))
    from .server import main as server_main
    return server_main()
