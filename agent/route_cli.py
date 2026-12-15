"""Small JSON CLI for bounded routes, with no server-config imports."""
import argparse
import json
from pathlib import Path
import sys

import httpx

from .shared_tools import request


def dispatch(argv):
    parser = argparse.ArgumentParser(prog='agentsquid dispatch', description=(
        'Queue one explicitly requested local task after this human turn succeeds and syncs. '
        'Use ! for this agent in a fresh session, @agent for this topic, or #topic@agent for an '
        'existing topic. Append ! for a fresh session. Use only destinations requested by the user. '
        'Send a self-contained prompt without private history. No further delegation, Git writes '
        'or external actions. Shares the one successor slot with routes and continuations. '
        'Report the returned ID as queued. Use agentsquid route show ID or route cancel ID.'),
        epilog="Example: agentsquid dispatch '@clarev!' --prompt 'Review the pending changes'")
    parser.add_argument('destination')
    parser.add_argument('--prompt', required=True, help='Task text, or - to read stdin')
    parser.add_argument('--request-key', default='dispatch')
    parser.add_argument('--api-url')
    args = parser.parse_args(argv)
    prompt = sys.stdin.read() if args.prompt == '-' else args.prompt
    return send('dispatch', dict(destination=args.destination, prompt=prompt,
                                 request_key=args.request_key), args.api_url)


def main(argv):
    parser = argparse.ArgumentParser(prog='agentsquid route', description=
        'Validate or schedule a bounded local-work route after successful completion and sync. '
        'Requires routes.enabled and worktree.enabled. Same-topic immediate routes only; '
        'watch, ordinary Flow, task and continuation origins cannot launch routes. '
        'Generated route members may launch nested routes or local continuations within shared root limits. '
        'launch input: {"request_key":"review","route":"#topic@agent>@review","prompt":"Review this change"}. '
        'validate input: {"route":"#topic@agent>@review"}. Scheduling does not wait for completion.')
    parser.add_argument('action', choices=['validate', 'launch', 'list', 'show', 'cancel', 'capabilities'])
    parser.add_argument('identifier', nargs='?')
    parser.add_argument('--input', help='JSON file, or - for stdin')
    parser.add_argument('--api-url')
    args = parser.parse_args(argv)
    try:
        body = {}
        if args.action in {'validate', 'launch'}:
            if not args.input:
                raise ValueError()
            body = json.loads(sys.stdin.read() if args.input == '-' else Path(args.input).read_text())
        elif args.action in {'show', 'cancel'}:
            body = dict(identifier=args.identifier)
        operation = 'capabilities' if args.action == 'capabilities' else 'route_' + args.action
        return send(operation, body, args.api_url)
    except (ValueError, OSError):
        print('{"error":"shared_client_error"}', file=sys.stderr)
        return 1


def send(operation, body, api_url):
    try:
        result = request(operation, body, api_url=api_url)
        print(json.dumps(result), file=sys.stderr if isinstance(result, dict) and 'error' in result else sys.stdout)
        return int(isinstance(result, dict) and 'error' in result)
    except (ValueError, OSError, httpx.HTTPError):
        print('{"error":"shared_client_error"}', file=sys.stderr)
        return 1
