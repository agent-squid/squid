"""Single-recipient delegation from an explicit human request."""
import re

from . import continuations, stats_db
from .flow import _parse_atom
from .resolve import resolve_agent
from .topic_provider_policy import InvalidPolicy, rule_for
from .watch_runs import agent_revision


MENTION = re.compile(r'(?<![\w.@#-])(?:#[\w.-]+)?@[\w.-]*[\w-]!?(?![\w!-]|\.\w)', re.ASCII)
TOPIC_REFERENCE = re.compile(r'(?<![\w.#-])#([\w.-]+)', re.ASCII)
AGENT_REFERENCE = re.compile(r'(?<![\w.@#-])(?:#[\w.-]+)?@[\w.-]', re.ASCII)
ADHOC = re.compile(r'\b(?:ad[ -]?hoc|fresh (?:session|turn))\b', re.I)


def has_dispatch_hint(text):
    return bool(ADHOC.search(text) or MENTION.search(text))


def destination(text, owner):
    if not isinstance(text, str) or len(text) > 512 or '\n' in text:
        raise ValueError('unsupported_destination')
    if text == '!':
        return owner['topic'], owner['agent'], True
    atom = _parse_atom(text)
    if not atom or not atom['agent']:
        raise ValueError('unsupported_destination')
    return atom['topic'] or owner['topic'], atom['agent'], atom['fresh']


def compile_dispatch(conn, text, owner):
    topic, agent, fresh = destination(text, owner)
    request = conn.execute('SELECT content FROM chat_messages WHERE id=?',
                           (owner['request_id'],)).fetchone()['content']
    # Resolve shorthand against the issuing turn. Generated prompts, history
    # and quoted context supplied by the runner cannot select a new recipient.
    mentions = MENTION.findall(request)
    # A separate topic or unsupported lookback must never silently redirect
    # the task to the issuing lane. Leave numeric issue references alone.
    other_topic = any(
        name.lower() != owner['topic'] and not name.isdigit()
        for token in TOPIC_REFERENCE.findall(request)
        if (name := token.rstrip('.'))
    )
    requested = {destination(token, owner) for token in mentions
                 if len(token) <= 512 and (token.startswith('#') or not other_topic)}
    if ADHOC.search(request):
        requested = {(t, a, True) for t, a, _ in requested}
        if not mentions and not other_topic and not AGENT_REFERENCE.search(request):
            requested.add((owner['topic'], owner['agent'], True))
    if (topic, agent, fresh) not in requested:
        raise PermissionError('destination_not_requested')
    if topic != owner['topic'] and not conn.execute(
        "SELECT 1 FROM topics WHERE topic=? AND agent=''", (topic,)
    ).fetchone():
        raise ValueError('unknown_topic')
    config = stats_db.get_agent(agent)
    if not config:
        raise ValueError('unknown_agent')
    provider = resolve_agent(config['harness'], config.get('provider')).provider.id
    try:
        for name in {owner['topic'], topic}:
            rule = rule_for(name)
            if rule and rule.decision(provider):
                raise PermissionError('dispatch_provider_blocked')
    except InvalidPolicy as exc:
        raise PermissionError('dispatch_provider_blocked') from exc
    route = f'#{topic}@{agent}' + ('!' if fresh else '')
    step = dict(step_id='origin:0', branch_index=-1, leg='origin', topic=topic,
                agent=agent, fresh=fresh, dispatch_key='origin:0')
    member = dict(revision=agent_revision(agent, topic), home_mode=config['home_mode'])
    return route, [step], {agent: continuations.current_scope(topic, agent)}, {agent: member}
