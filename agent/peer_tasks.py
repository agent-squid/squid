"""Named-peer tasks live on the execution host. Only its human control can grant publication."""
import asyncio
import json
import re
import sqlite3
import time
from pathlib import Path

from . import peer_conversations, stats_db as db


def validate(task):
    if not isinstance(task, dict) or set(task) - {'workspace', 'id', 'publication', 'expires'}:
        raise ValueError('invalid remote task')
    if ('workspace' in task) == ('id' in task):
        raise ValueError('select one remote task')
    if 'workspace' in task:
        spec = task['workspace']
        if (not isinstance(spec, dict) or set(spec) != {'repository', 'base_ref'}
                or not all(isinstance(v, str) and v.strip() for v in spec.values())):
            raise ValueError('invalid remote workspace')
    elif not isinstance(task['id'], str) or not re.fullmatch('remote-[0-9a-f]{32}', task['id']):
        raise ValueError('invalid remote task handle')
    if 'publication' in task or 'expires' in task:
        if (not isinstance(task.get('publication'), dict) or type(task.get('expires')) not in (int, float)
                or not time.time() < task['expires'] <= time.time() + 86400):
            raise ValueError('invalid remote publication request')


def target(task, link):
    validate(task)
    if 'workspace' in task:
        return dict(task_workspace=task['workspace'])
    with db._connection() as conn:
        row = conn.execute("""SELECT b.task_id FROM peer_requests r
            JOIN peer_conversation_turns t USING(msg_id)
            JOIN turn_task_workspaces b USING(msg_id)
            WHERE r.peer=? AND r.request_id=? AND t.conversation_id=?""",
            (link['peer'], task['id'][7:], link['id'])).fetchone()
    if not row:
        raise ValueError('remote task unavailable in this conversation')
    return dict(task_id=row[0])


def check_destination(task, args, topic, agent):
    from . import task_workspaces, watch_publication
    scope = watch_publication.capture(task['publication'], topic, agent)
    repository = (task_workspaces.get(args['task_id'])['repo_root'] if 'task_id' in args
                  else str(Path(args['task_workspace']['repository']).expanduser().resolve()))
    if scope['repository'] != repository:
        raise ValueError('publication_repository_mismatch')


def pending():
    with db._connection() as conn:
        return [dict(row, publication=json.loads(row['publication'])) for row in conn.execute("""
            SELECT a.request_id,a.task_id,a.publication,a.expires AS expires_at,m.topic,m.agent,u.content AS message
            FROM peer_task_approvals a JOIN chat_messages m ON m.id=a.msg_id
            JOIN chat_messages u ON u.id=a.request_id
            WHERE m.status='pending' AND a.expires>? AND NOT EXISTS
            (SELECT 1 FROM task_publication_grants g WHERE g.task_id=a.task_id AND g.request_id=a.request_id)
            """, (time.time(),))]


async def run(prepared, task, launch):
    mid = prepared['asst_msg_id']
    if 'publication' in task:
        try:
            approved = await _wait_for_grant(mid, prepared, task)
        except (sqlite3.Error, ValueError, PermissionError):
            db.update_assistant_message(mid, 'Remote publication approval unavailable', None,
                                        'error', only_if_pending=True)
            return
        if not approved:
            return
        prepared['effective_message'] += (
            '\n\nThe execution host recorded a publication grant for this saved task. '
            'For the requested publication, queue task_review followed by terminal task_publication. '
            'The host performs Git and PR operations after successful review.'
        )
    await launch(prepared)


async def _wait_for_grant(mid, prepared, task):
    with db._connection() as conn:
        conn.execute('INSERT INTO peer_task_approvals VALUES (?,?,?,?,?)',
                     (mid, prepared['user_msg_id'], prepared['task_id'],
                      json.dumps(task['publication'], sort_keys=True), task['expires']))
    while True:
        with db._connection() as conn:
            row = conn.execute("""SELECT m.status,g.revoked,g.expires,r.peer FROM peer_task_approvals a
                LEFT JOIN peer_requests r USING(msg_id)
                JOIN chat_messages m ON m.id=a.msg_id LEFT JOIN task_publication_grants g
                ON g.task_id=a.task_id AND g.request_id=a.request_id WHERE a.msg_id=?""", (mid,)).fetchone()
        if not row or row['status'] != 'pending':
            return
        # A request can outlive its socket while awaiting human approval.
        # Resolve the live key by ID without retaining the pairing secret.
        peer_conversations.peer_label(row['peer'])
        if row['revoked'] or time.time() >= (row['expires'] or task['expires']):
            db.update_assistant_message(mid, 'Remote publication approval expired or revoked', None,
                                        'error', only_if_pending=True)
            return
        if row['expires']:
            return True
        await asyncio.sleep(1)
