import asyncio
import sys

import pytest

from agent.watch_config import load_watch_configuration


def test_defaults_and_disabled_registry_are_unavailable():
    assert not load_watch_configuration({}).enabled
    assert load_watch_configuration({}).adapters == {}
    loaded = load_watch_configuration({'watches': {'registry': {
        'probes': {'local': {'argv': ['/does/not/exist']}}}}})
    assert not loaded.enabled
    assert loaded.adapters == {}


@pytest.mark.parametrize('section', [
    [], {'enabled': 'false'}, {'enabled': 1}, {'publish': True},
    {'registry': None}, {'registry': {'unexpected': {}}},
    {'registry': {'probes': {'bad': {'argv': 'shell text'}}}},
    {'registry': {'probes': {'bad': {'server': 'missing', 'tool': 'read'}}}},
])
def test_invalid_configuration_fails_even_when_disabled(section):
    with pytest.raises(ValueError):
        load_watch_configuration({'watches': section})


def test_enabled_registry_is_lazy_and_uses_existing_probe_contract():
    config = {'watches': {'enabled': True, 'registry': {'probes': {
        'local': {'argv': [sys.executable, '-c',
                           'print(\'{"revision":"v1"}\')']},
        'missing': {'argv': ['/does/not/exist']},
    }}}}
    loaded = load_watch_configuration(config)
    assert loaded.enabled
    config['watches']['registry']['probes']['local']['argv'].clear()
    result = asyncio.run(loaded.adapters['local'].poll({'target': 'task', 'cursor': None}))
    assert result.cursor == 'v1'
    assert not result.events


def test_legacy_watch_configuration_stays_inactive_on_startup(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from agent import continuations, server, stats_db

    monkeypatch.setattr(stats_db, '_DB_PATH', tmp_path / 'scheduler.db')
    stats_db.init_db()
    monkeypatch.setattr(server, 'WORKTREE_ISOLATION_ENABLED', True)
    monkeypatch.setitem(server._cfg, 'watches', {'enabled': True, 'registry': {'unknown': {}}})
    monkeypatch.setitem(server._cfg, 'shore', {'enabled': False})
    monkeypatch.setattr(server, '_sync_pi_agents_models_store', lambda: None)
    with TestClient(server.app) as client:
        assert client.get('/health').status_code == 200
        assert continuations._enabled
        assert not server.app.state.watch_configuration.enabled
        assert server.app.state.watch_configuration.adapters == {}
        assert not server.app.state.watch_service.monitoring_enabled
        assert not server.app.state.watch_service.dispatch_enabled


def test_config_editor_preserves_legacy_registry():
    from agent.server import _validate_config_content

    content = '''
server: {host: 127.0.0.1, port: 8000}
agent: {first_byte_timeout: 600, response_timeout: 3600}
watches: {enabled: false, registry: {unknown: {}}}
'''
    assert _validate_config_content(content)['watches']['registry'] == {'unknown': {}}


def test_topic_policy_cannot_expand_global_scope():
    config = load_watch_configuration({'watches': {'enabled': True,
        'registry': {'probes': {'local': {'argv': ['/missing']}}},
        'policy': {'operations': ['list', 'show'], 'min_poll_seconds': 60,
                   'max_lifetime_seconds': 3600},
        'topics': {'squid': {'operations': ['list', 'create'], 'min_poll_seconds': 30,
                             'max_lifetime_seconds': 86400},
                   'disabled': {'enabled': False}}}})
    policy = config.effective_policy('squid')
    assert policy.operations == {'list'}
    assert policy.min_poll_seconds == 60
    assert policy.max_lifetime_seconds == 3600
    assert not config.effective_policy('disabled').enabled
    assert config.effective_policy('other').operations == {'list', 'show'}


@pytest.mark.parametrize('extra', [
    {'policy': {'publish': True}}, {'policy': {'enabled': 1}},
    {'policy': {'operations': ['publish']}}, {'policy': {'operations': 'list'}},
    {'policy': {'adapters': ['missing']}}, {'policy': {'min_poll_seconds': 29}},
    {'policy': {'max_lifetime_seconds': True}}, {'topics': []},
    {'topics': {'squid': {'unknown': 1}}},
])
def test_invalid_policy_rejected(extra):
    with pytest.raises(ValueError):
        load_watch_configuration({'watches': extra})


def test_empty_yaml_watch_section_is_disabled():
    assert not load_watch_configuration({'watches': None}).enabled


def test_idle_poll_cap_is_configurable_and_topics_only_lower_it():
    config = load_watch_configuration({'watches': {
        'policy': {'max_idle_poll_seconds': 600},
        'topics': {'fast': {'max_idle_poll_seconds': 180},
                   'slow': {'max_idle_poll_seconds': 1800}}}})
    assert config.effective_policy('fast').max_idle_poll_seconds == 180
    assert config.effective_policy('slow').max_idle_poll_seconds == 600
    assert config.effective_policy('other').max_idle_poll_seconds == 600
