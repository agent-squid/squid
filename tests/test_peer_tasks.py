"""Peer task integration with disposable databases and no Git or network mutations."""
import asyncio
import json
import hashlib
import httpx
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from agent import (continuations as c, peer_conversations as shared, peer_sequences, peer_settings,
                   peer_tasks, remote_squid as peer, server, stats_db as db, task_publication as publication,
                   task_workspaces as tasks, watch_publication, worktree)


@pytest.fixture
def host(tmp_path, monkeypatch):
    monkeypatch.setattr(db, '_DB_PATH', tmp_path / 'db')
    db.init_db()
    monkeypatch.setattr(tasks, 'TASKS_HOME', tmp_path / 'tasks')
    monkeypatch.setattr(c, '_enabled', True)
    monkeypatch.setattr(server, 'WORKTREE_ISOLATION_ENABLED', True)
    monkeypatch.setattr(server.app.state, 'watch_control_digest', hashlib.sha256(b'control').digest(), raising=False)
    monkeypatch.setattr(peer, 'aliases', lambda: {})
    repo = str(tmp_path.resolve())
    db.upsert_agent('worker', 'codex', 'openai', None, cwd=repo)
    uid = db.peer_agent('worker')['uid']
    token = json.loads(peer_settings.generate({'name':'desktop'}).body)['token']
    key = peer_settings.authenticate(token)
    memory = lambda topic: dict(code_roots=[repo], code_roots_missing=False)
    monkeypatch.setattr('agent.memory.topic_memory_squid_config', memory)
    monkeypatch.setattr(server, 'topic_memory_squid_config', memory)
    monkeypatch.setattr(server, 'read_topic_memory', lambda topic: {'content':''})
    runtime = SimpleNamespace(provider=SimpleNamespace(id='provider'), fingerprint='runtime')
    monkeypatch.setattr(server, '_resolve_agent_runtime', lambda config: ('test', 'provider', 'test', runtime))
    monkeypatch.setattr(peer, '_profile', AsyncMock(return_value=dict(provider='provider')))
    monkeypatch.setattr(worktree, 'repo_root_for', lambda root: Path(root))
    monkeypatch.setattr(tasks, '_git', lambda *args: 'fixture')
    monkeypatch.setattr(tasks, 'validate', lambda task, **kwargs: task)
    monkeypatch.setattr(worktree, '_snapshot_tree', lambda *args: 'tree')
    monkeypatch.setattr(watch_publication, 'capture', lambda body, *_: dict(body, fetch_url='url', push_url='url'))
    monkeypatch.setattr(watch_publication, 'matches', lambda *_: True)
    payload = dict(request_id='a'*32, agent='worker', agent_uid=uid, topic='project', message='edit and review',
                   provider='provider', adhoc=True, origin_epoch='b'*64,
                   task=dict(workspace=dict(repository=repo, base_ref='main')))
    return key, token, payload


@pytest.mark.asyncio
@pytest.mark.parametrize('revoke', [True, False])
async def test_peer_task_review_and_host_grant(host, monkeypatch, revoke):
    key, token, payload = host
    launch = AsyncMock()
    monkeypatch.setattr(server, '_run_realtime_chat', launch)
    intent = dict(repository=payload['task']['workspace']['repository'], remote='origin',
                  base_branch='main', push=True, pull_request=True)
    expires = time.time()+3600
    payload['task'].update(publication=intent, expires=expires)
    mid = await peer._start(key, payload, None, token=token, sequence=True)
    await asyncio.sleep(0)
    approval, = peer_tasks.pending()
    assert not launch.called
    task = tasks.for_turn(mid)
    link = shared.lookup(task['topic'])
    handle = dict(id='remote-' + payload['request_id'])
    assert peer_tasks.target(handle, link) == dict(task_id=task['id'])
    for changed in [dict(id='other'), dict(peer='other')]:
        with pytest.raises(ValueError):
            peer_tasks.target(handle, link | changed)
    shared.check_launch(task['topic'], 'worker', mid, [task['worktree_path']])
    with pytest.raises(ValueError):
        shared.check_launch(task['topic'], 'worker', mid, [task['repo_root']])
    grant = dict(request_id=approval['request_id'], expires_at=expires, audit='authenticated host')
    with pytest.raises(PermissionError):
        publication.record_grant(task['id'], publication=intent | dict(remote='other'), **grant)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url='http://test') as client:
        path = '/task-workspaces/peer-approvals'
        assert (await client.get(path, headers={'Authorization': 'Bearer ' + token})).status_code == 403
        headers = {'Authorization': 'Bearer control'}
        assert (await client.get(path, headers=headers)).json() == [approval]
        body = {k: approval[k] for k in ('request_id','publication','expires_at')}
        response = await client.post('/task-workspaces/' + task['id'] + '/publication-grant',
                                     headers=headers, json=body)
        assert response.status_code == 200, response.text
    await asyncio.wait_for(asyncio.gather(*list(server._realtime_chat_tasks)), 3)
    launch.assert_awaited_once()
    assert 'task_review followed by terminal task_publication' in launch.await_args.args[0]['effective_message']
    assert not peer_tasks.pending()
    credential = c.mint(mid)
    assert credential
    review = dict(mode='task_review', prompt='Review')
    publish = dict(mode='task_publication', prompt='Publish')
    for mode in ['task_publication','backing_git']:
        with pytest.raises(PermissionError):
            c.create(credential, dict(request_key='bad', mode=mode, prompt='skip review'))
    c.create(credential, dict(request_key='publish', steps=[review, publish]))
    db.update_assistant_message(mid, 'edited', None, 'done')
    c.complete(mid, True, 'completed_and_synced')

    class Reviewer:
        async def dispatch(self, *, msg_id, **kwargs):
            assert tasks.for_turn(msg_id)['id'] == task['id']
            assert c.read_only(msg_id)
            c.result(c.mint(msg_id), dict(success=True))
            db.update_assistant_message(msg_id, 'reviewed', None, 'done')
            c.complete(msg_id, True, 'completed_and_synced')
            queue = asyncio.Queue()
            queue.put_nowait(None)
            return queue, None, None

    await c.dispatch(c.claim(set()), Reviewer())
    step = c.claim(set())
    assert step['mode'] == 'task_publication'
    assert peer_sequences.select_turn(mid, step['parent_id']) == step['parent_id']
    with db._connection() as conn:
        assert c.authorization_error(conn, step) is None
        if revoke:
            conn.execute('UPDATE task_publication_grants SET revoked=1')
            assert c.authorization_error(conn, step) == 'publication_not_authorized'
            return

    from tests.test_task_publication import FakeGitHub
    transport = SimpleNamespace(head='fixture', remote=None)

    def fake_git(path, command, *args, **kwargs):
        assert path == task['worktree_path']
        if command == 'rev-parse':
            return transport.head if args[0] == 'HEAD' else 'old-tree'
        if command == 'update-ref':
            transport.head = args[1]
        if command == 'push':
            assert args[-1] == 'commit:refs/heads/' + task['branch']
            transport.remote = transport.head
        return {'commit-tree': 'commit', 'write-tree': 'tree'}.get(command, '')

    monkeypatch.setattr(publication, 'git', fake_git)
    monkeypatch.setattr(publication, 'remote_head', lambda *_: transport.remote)
    monkeypatch.setattr(publication, 'subprocess', SimpleNamespace(run=lambda *_a, **_kw: SimpleNamespace(returncode=1)))
    github = FakeGitHub()
    publication.execute(step, github=github)
    record = publication.get(step['id'])
    assert record['state'] == 'completed', record['error']
    assert github.creates == 1
    result = peer.snapshot(step['parent_id'], 0)
    peer_sequences.advance(mid, step['parent_id'], result)
    child = peer_sequences.select_turn(mid, result['next']['id'])
    assert json.loads(peer.snapshot(child, 0)['final']['content'])['pr'] == record['pr_url']


@pytest.mark.asyncio
async def test_task_rejects_automation_and_unshared_requests(host):
    key, token, payload = host
    for change in [dict(automation='flow'), dict(automation='watch'), dict(adhoc=False)]:
        with pytest.raises(PermissionError):
            await peer._start(key, payload | change, None, token=token, sequence=True)
    payload.pop('origin_epoch')
    with pytest.raises(PermissionError):
        await peer._start(key, payload, None, token=token, sequence=True)


@pytest.mark.asyncio
async def test_outgoing_task_handle_and_resume(host, monkeypatch):
    key, token, payload = host
    endpoint = 'desk:443/worker'
    monkeypatch.setattr(peer, 'aliases', lambda: {'desk_worker': dict(harness='squid', destination=endpoint)})
    monkeypatch.setattr(peer, 'launch', lambda mid: None)
    record = dict(token=token, epoch='e'*64, providers={'worker':'provider'},
                  profiles={'worker':dict(agent_uid=payload['agent_uid'])})
    monkeypatch.setattr(peer, 'pairing', lambda *_: record)
    args = dict(topic='project', agent='desk_worker', message='edit')
    prepared = await server._prepare_chat_turn(**args, task_workspace=payload['task']['workspace'])
    assert isinstance(prepared, dict), prepared.body
    with db._connection() as conn:
        outgoing = json.loads(conn.execute('SELECT payload FROM remote_turns').fetchone()[0])
    assert prepared['task_id'] == 'remote-' + outgoing['request_id']
    assert not tasks.for_turn(prepared['asst_msg_id'])
    assert outgoing['task'] == payload['task']
    launch = AsyncMock()
    monkeypatch.setattr(server, '_run_realtime_chat', launch)
    mid = await peer._start(key, outgoing, None, token=token, sequence=True)
    await asyncio.sleep(0)
    resumed = await server._prepare_chat_turn(**args, task_id=prepared['task_id'])
    with db._connection() as conn:
        follow = json.loads(conn.execute('SELECT payload FROM remote_turns WHERE msg_id=?',
                                         (resumed['asst_msg_id'],)).fetchone()[0])
    second = await peer._start(key, follow, None, token=token, sequence=True)
    await asyncio.sleep(0)
    assert tasks.for_turn(second)['id'] == tasks.for_turn(mid)['id']
    assert launch.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize('action', ['cancel', 'expire', 'revoke'])
async def test_unapproved_task_never_launches(host, monkeypatch, action):
    key, token, payload = host
    launch = AsyncMock()
    monkeypatch.setattr(server, '_run_realtime_chat', launch)
    expires = time.time() + 600
    payload['task'].update(publication=dict(repository=payload['task']['workspace']['repository']),
                           expires=expires)
    mid = await peer._start(key, payload, None, token=token, sequence=True)
    await asyncio.sleep(0)
    assert peer_tasks.pending()
    if action == 'revoke':
        approval, = peer_tasks.pending()
        peer_settings.revoke(key)
        with pytest.raises(PermissionError):
            publication.record_grant(approval['task_id'], request_id=approval['request_id'],
                                     publication=approval['publication'], expires_at=expires,
                                     audit='authenticated host')
    elif action == 'cancel':
        db.mark_assistant_cancelled(mid, 'Cancelled')
    else:
        monkeypatch.setattr(peer_tasks, 'time', SimpleNamespace(time=lambda: expires + 1))
    await asyncio.wait_for(asyncio.gather(*list(server._realtime_chat_tasks)), 3)
    assert not launch.called
    assert not peer_tasks.pending()
    assert db.get_message(mid)['status'] == ('cancelled' if action == 'cancel' else 'error')


@pytest.mark.asyncio
async def test_cancel_during_publication_scope_capture_rejects_grant(host, monkeypatch):
    key, token, payload = host
    launch = AsyncMock()
    monkeypatch.setattr(server, '_run_realtime_chat', launch)
    intent = dict(repository=payload['task']['workspace']['repository'])
    expires = time.time() + 600
    payload['task'].update(publication=intent, expires=expires)
    mid = await peer._start(key, payload, None, token=token, sequence=True)
    await asyncio.sleep(0)
    approval, = peer_tasks.pending()
    capture = watch_publication.capture

    def cancel_during_capture(*args):
        db.mark_assistant_cancelled(mid, 'Cancelled during scope capture')
        return capture(*args)

    monkeypatch.setattr(watch_publication, 'capture', cancel_during_capture)
    with pytest.raises(PermissionError):
        publication.record_grant(approval['task_id'], request_id=approval['request_id'],
                                 publication=intent, expires_at=expires, audit='authenticated host')
    await asyncio.wait_for(asyncio.gather(*list(server._realtime_chat_tasks)), 3)
    assert not launch.called
    with db._connection() as conn:
        assert not conn.execute('SELECT 1 FROM task_publication_grants').fetchone()
