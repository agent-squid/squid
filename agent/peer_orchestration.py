"""Admission and completion boundaries for remote Flow and Watch members."""
import asyncio
import hashlib
import json

from . import remote_squid as remote, stats_db as db


def revision(endpoint, record):
    agent = endpoint.split('/')[1]
    profile = record.get('profiles', {}).get(agent, {})
    uid = profile.get('agent_uid')
    provider = record.get('providers', {}).get(agent)
    if not uid or not provider or not profile.get('revision'):
        raise ValueError('Refresh the remote host before scheduling this agent.')
    scope = [endpoint, remote.identity(record), uid, provider, profile['revision']]
    return hashlib.sha256(json.dumps(scope).encode()).hexdigest()


def target(alias):
    entry = remote.aliases().get(alias)
    if not entry:
        return None
    endpoint = entry['destination']
    try:
        return revision(endpoint, remote.pairing('outgoing', endpoint.split('/')[0]))
    except PermissionError as exc:
        raise ValueError('Remote pairing unavailable') from exc


def start(prepared, *, prompt=None):
    endpoint, expected, mode = prepared['peer_dispatch']
    record = remote.pairing('outgoing', endpoint.split('/')[0])
    if revision(endpoint, record) != expected or target(prepared['agent']) != expected:
        raise ValueError('Remote destination changed before dispatch')
    remote.register(prepared['asst_msg_id'], prepared['agent'], endpoint, prepared['topic'],
                    prompt if prompt is not None else prepared['effective_message'],
                    prepared['adhoc'], [] if prompt is not None else prepared['context_history'],
                    record, automation=mode)


async def watch(runtime, run_id, prepared):
    """Consume the grant once, after the fresh observation and before disclosure."""
    from . import watch_runs
    from .watch_async import call
    prompt = await runtime.before_execute(run_id)
    if prompt is None:
        return True
    if not runtime.accepting or not await call(watch_runs.begin, runtime.service, run_id):
        await runtime.reject(run_id, 'authorization_changed')
        return True
    mid = prepared['asst_msg_id']
    start(prepared, prompt=prompt)
    try:
        while True:
            message = await call(db.get_message, mid)
            if not message or message['status'] != 'pending':
                return not message or message['status'] != 'done'
            if not runtime.accepting or not await call(runtime.authorized, run_id):
                remote.cancel(mid)
                await runtime.reject(run_id, 'authorization_changed')
                return True
            await asyncio.sleep(.25)
    except asyncio.CancelledError:
        remote.cancel(mid)
        raise


async def finish_flow(mid):
    from .flow import complete_durable_step
    # A mirrored child can be the last turn to finish the Flow member.
    with db._connection() as conn:
        while parent := conn.execute('SELECT parent_id FROM remote_turns WHERE msg_id=? AND parent_id IS NOT NULL',
                                     (mid,)).fetchone():
            mid = parent[0]
    message = db.get_message(mid)
    if message and message['flow_run_id'] and message['source'] != 'watch' and message['status'] != 'pending':
        await complete_durable_step(mid, error=None if message['status'] == 'done' else 'Remote turn failed')


def completion(mid, result):
    """A transcript can finish before the execution host commits its sync result."""
    final = result.get('final')
    if not final or final['status'] != 'done':
        return
    with db._connection() as conn:
        gate = conn.execute('SELECT success FROM turn_completion_gates WHERE parent_id=?', (mid,)).fetchone()
    if gate is None:
        result.pop('final')
    elif not gate[0]:
        final['status'] = 'error'
        final['content'] += '\nRemote execution or sync failed.'
