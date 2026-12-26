"""Execution-host continuation authority and transcript-only peer mirrors."""
import hashlib
import json

from . import stats_db as db


def grant_digest(grant):
    return hashlib.sha256(json.dumps(grant, sort_keys=True).encode()).hexdigest()


def owner(conn, parent):
    from . import peer_settings, remote_squid, server
    row = conn.execute("""SELECT g.*,r.peer FROM peer_sequence_grants g
        JOIN peer_requests r USING(msg_id) WHERE g.msg_id=?""", (parent['id'],)).fetchone()
    execution = conn.execute('SELECT profile FROM peer_execution WHERE msg_id=?', (parent['id'],)).fetchone()
    uid = json.loads(execution[0]).get('agent_uid') if execution else None
    if uid and db.peer_agent(parent['agent']).get('uid') != uid:
        return None
    shared = conn.execute('SELECT 1 FROM peer_conversation_turns WHERE msg_id=?', (parent['id'],)).fetchone()
    if not row or not (shared or remote_squid.peer_lane(parent['topic'])):
        return None
    agent = parent['agent']
    roots = []
    try:
        if row['name'] is None:
            if shared:
                from .peer_conversations import execution_roots
                roots = execution_roots(parent['topic'], agent)
            with peer_settings.store() as keys:
                if not keys.execute('SELECT 1 FROM peer_keys WHERE id=?', (row['peer'],)).fetchone():
                    return None
        else:
            grant = remote_squid.pairing('incoming', row['name'])
            if grant_digest(grant) != row['digest'] or agent not in grant['agents']:
                return None
            roots = grant.get('roots', {}).get(agent, [])
        config = db.get_agent(agent)
        if not config or config['harness'] == 'squid' or agent in remote_squid.aliases():
            return None
        runtime = server._resolve_agent_runtime(config)[3]
        if runtime.provider.id != row['provider']:
            return None
        if row['flow_pin'] and json.loads(row['flow_pin']) != remote_squid.loop_pin(config, runtime):
            return None
    except (PermissionError, KeyError, ValueError, OSError):
        return None
    result = dict(kind='peer', parent_id=parent['id'], topic=parent['topic'], agent=agent,
                  provider=row['provider'], roots=roots, peer=row['peer'])
    task = conn.execute("SELECT task_id FROM turn_task_workspaces WHERE msg_id=?", (parent['id'],)).fetchone()
    if task:
        request = conn.execute("SELECT * FROM chat_messages WHERE id=?", (parent['reply_to'],)).fetchone()
        if (not shared or not request or request['source'] != 'peer' or request['status'] != 'done'
                or request['role'] != 'user' or request['topic'] != parent['topic']
                or request['agent'] != agent or row['flow_pin'] or row['name'] is not None):
            return None
        result.update(task_id=task['task_id'], request_id=request['id'],
                      request_digest=hashlib.sha256(request['content'].encode()).hexdigest())
    if row['flow_pin']:
        result['flow_runtime'] = runtime.fingerprint
    return result


def select_turn(root, child):
    if child is None:
        return root
    if type(child) is not int or not 0 < child < 2**63:
        raise PermissionError
    with db._connection() as conn:
        if not conn.execute("""SELECT 1 FROM continuations WHERE origin_parent_id=? AND child_id=?
                AND mode IN ('isolated','backing_git','dependency_sync','task_review','task_publication') AND json_extract(owner_json,'$.kind')='peer'""", (root, child)).fetchone():
            raise PermissionError
    return child


def cancel(root):
    from .continuations import cancel_sequence
    with db._connection() as conn:
        cancel_sequence(conn, root, 'peer_cancelled')


def advance(root, mid, result):
    """Hold the final frame through sync until the next link or terminal outcome is durable."""
    if 'final' not in result:
        return
    with db._connection() as conn:
        rows = conn.execute("""SELECT parent_id,child_id,state,prompt,cancel_requested,reason,run_at,
            1+json_array_length(remaining_json) AS total FROM continuations
            WHERE origin_parent_id=? AND mode IN ('isolated','backing_git','dependency_sync','task_review','task_publication') AND json_extract(owner_json,'$.kind')='peer'
            AND (parent_id=? OR child_id=?)""", (root, mid, mid)).fetchall()
    previous = next((r for r in rows if r['child_id'] == mid), None)
    successor = next((r for r in rows if r['parent_id'] == mid), None)
    if previous and previous['state'] == 'running':
        result.pop('final')
    elif successor and successor['child_id']:
        result['next'] = dict(id=successor['child_id'], prompt=successor['prompt'])
    elif successor and successor['state'] in ('waiting', 'eligible', 'claimed'):
        result.pop('final')
        if successor['run_at'] is not None and successor['state'] in ('waiting', 'eligible'):
            result['schedule'] = dict(run_at=successor['run_at'], prompt=successor['prompt'][:200],
                                      total=successor['total'])
    elif (successor and successor['run_at'] is not None and successor['state'] == 'cancelled'
          and successor['reason'] == 'cancelled_by_parent'):
        # Cancelling future work leaves the already completed answer intact.
        if result['final']['status'] == 'done':
            result['final']['content'] += '\nRemote schedule cancelled.'
    elif (previous and previous['state'] != 'successful') or (successor and successor['state'] != 'successful'):
        failed = successor or previous
        if result['final']['status'] == 'done':
            result['final']['status'] = 'cancelled' if failed['cancel_requested'] else 'error'
            result['final']['content'] += '\nRemote continuation ' + failed['state'] + '.'


def validate_step(step):
    if (not isinstance(step, dict) or type(step.get('id')) is not int or not 0 < step['id'] < 2**63
            or not isinstance(step.get('prompt'), str) or not step['prompt'].strip()
            or len(step['prompt']) > 16000):
        raise ValueError


def mirror(parent, step):
    """Insert a prompt, pending answer, parent link and replay binding in one transaction."""
    from .continuations import MAX_STEPS
    validate_step(step)
    with db._connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        prior = conn.execute('SELECT msg_id,remote_id FROM remote_turns WHERE parent_id=?', (parent,)).fetchone()
        if prior:
            if prior['remote_id'] != step['id']:
                raise PermissionError
            return prior['msg_id']
        row = conn.execute("""SELECT r.*,m.topic,m.agent FROM remote_turns r JOIN chat_messages m ON m.id=r.msg_id
            WHERE r.msg_id=? AND m.status='pending'""", (parent,)).fetchone()
        if (not row or row['depth'] >= MAX_STEPS or conn.execute(
                'SELECT 1 FROM remote_turns WHERE epoch=? AND remote_id=?', (row['epoch'], step['id'])).fetchone()):
            raise PermissionError
        lane = row['topic'], row['agent']
        payload = json.loads(row['payload'])
        adhoc = payload['adhoc'] if payload.get('loop_passes') else True
        uid = conn.execute("""INSERT INTO chat_messages(topic,agent,role,source,content,status,reply_to,adhoc)
            VALUES(?,?,'user','continuation',?,'done',?,?)""", (*lane, step['prompt'], parent, adhoc)).lastrowid
        mid = conn.execute("""INSERT INTO chat_messages(topic,agent,role,source,status,reply_to,adhoc)
            VALUES(?,?,'assistant','continuation','pending',?,?)""", (*lane, uid, adhoc)).lastrowid
        conn.execute("""INSERT INTO remote_turns(msg_id,endpoint,principal,payload,remote_id,epoch,
            reporting_prefix,parent_id,depth,cancel,agent_uid) SELECT ?,endpoint,principal,payload,?,epoch,
            reporting_prefix,msg_id,depth+1,cancel,agent_uid FROM remote_turns WHERE msg_id=?""", (mid, step['id'], parent))
        conn.execute("""INSERT INTO remote_progress(msg_id,cursor,account,local_provider)
            SELECT ?,0,account,local_provider FROM remote_progress WHERE msg_id=?""", (mid, parent))
        for message, role, status, reply, content in ((uid, 'user', 'done', parent, step['prompt']),
                                                      (mid, 'assistant', 'pending', uid, '')):
            event = db._insert_realtime_event_row(conn, 'message.changed', *lane, message, None,
                dict(id=message, role=role, status=status, reply_to=reply, content=content, source='continuation'))
    db._notify_realtime_commit(event)
    return mid


def schedules(conn, topic=None):
    return [dict(row) for row in conn.execute("""SELECT 'remote-' || s.msg_id AS id,
        s.msg_id AS parent_id, s.msg_id AS jump_msg_id, m.topic, m.agent, s.run_at,
        'eligible' AS state, s.prompt AS prompt_preview, 1 AS current_step, s.total AS total_steps,
        s.cancel AS cancel_requested, NULL AS child_id
        FROM remote_schedules s JOIN chat_messages m ON m.id=s.msg_id
        WHERE m.status='pending' AND (? IS NULL OR m.topic=?) ORDER BY s.run_at""", (topic, topic))]


def request_schedule_cancel(conn, identifier):
    return bool(conn.execute("""UPDATE remote_schedules SET cancel=1
        WHERE 'remote-' || msg_id=? AND cancel=0 AND EXISTS
        (SELECT 1 FROM chat_messages WHERE id=remote_schedules.msg_id AND status='pending')""",
        (identifier,)).rowcount)


def cancel_scheduled_root(root):
    from .continuations import cancel_sequence
    with db._connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if conn.execute("""SELECT 1 FROM continuations WHERE parent_id=? AND origin_parent_id=?
                AND run_at IS NOT NULL AND state IN ('waiting','eligible')
                AND json_extract(owner_json,'$.kind')='peer'""", (root, root)).fetchone():
            cancel_sequence(conn, root, 'cancelled_by_parent')


def remember_schedule(mid, schedule):
    with db._connection() as conn:
        conn.execute("""INSERT OR IGNORE INTO remote_schedules(msg_id,run_at,prompt,total)
            VALUES(?,?,?,?)""", (mid, schedule['run_at'], schedule['prompt'], schedule['total']))
