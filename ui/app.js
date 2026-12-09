let shoreEnabled = false;
let instanceAccessCheck = null;
function checkInstanceAccess() {
  if (!instanceAccessCheck) {
    instanceAccessCheck = fetch('/config/features', {
      cache: 'no-store', signal: AbortSignal.timeout(2000),
    }).then(response => {
      if (response.status === 401) location.replace('/instance/pair');
      return response.ok ? response.json() : {};
    }).catch(() => ({})).finally(() => { instanceAccessCheck = null; });
  }
  return instanceAccessCheck;
}
const featureFlags = checkInstanceAccess()
  .then(flags => { shoreEnabled = flags.shore === true; });


const messages     = document.getElementById('messages');
const form         = document.getElementById('form');
const input        = document.getElementById('input');
const scrollBtn    = document.getElementById('scroll-btn');
const statsContent = document.getElementById('stats-content');
const helpBtn      = document.getElementById('help-btn');
const helpPanel    = document.getElementById('help-panel');
const acEl         = document.getElementById('autocomplete');
const pinBtn          = document.getElementById('pin-btn');
const pinPanel        = document.getElementById('pin-panel');
const pinCountEl      = document.getElementById('pin-count');
const bookmarkBtn     = document.getElementById('chip-bookmark-btn');

// Startup-only guard for the post-bootstrap final realignment further down
// this file: if the user starts interacting with the transcript before that
// realignment runs, it must not override an in-progress manual scroll.
// `scroll` itself isn't used here — Squid's own programmatic scrollTop
// assignments during bootstrap fire `scroll` events too and would produce
// false positives; wheel/touchstart/pointerdown only fire for genuine input.
let _transcriptTouchedDuringBoot = false;
(() => {
  const markTouched = () => { _transcriptTouchedDuringBoot = true; };
  messages.addEventListener('wheel', markTouched, { once: true, passive: true });
  messages.addEventListener('touchstart', markTouched, { once: true, passive: true });
  messages.addEventListener('pointerdown', markTouched, { once: true });
})();

const realtimeTransportMode = fetch('/config/realtime', { cache: 'no-store' })
  .then(response => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
  .then(config => ['auto', 'websocket', 'sse'].includes(config.transport) ? config.transport : 'sse')
  .catch(() => 'sse');

// history.scrollRestoration is set as early as possible in index.html's
// <head> instead of here — see the comment there.
window.scrollTo(0, 0);

// Android PWA: dvh can be wrong after location.reload(); override with actual visual height
(function() {
  function setVh() {
    const h = window.visualViewport?.height ?? window.innerHeight;
    document.body.style.height = h + 'px';
    document.body.style.setProperty('--visual-height', `${h}px`);
    document.body.classList.toggle('short-viewport', h <= 240);
    document.body.style.setProperty('--composer-max-height', `${h * 0.34}px`);
  }
  setVh();
  (window.visualViewport || window).addEventListener('resize', setVh);
}());

let clientRefreshInProgress = false;
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then(reg => {
      // Mobile PWAs (esp. iOS standalone) rarely re-check for SW updates on relaunch,
      // so force a check on load and whenever the app regains foreground.
      reg.update();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update();
      });
    }).catch(() => {});
  });
  let swRefreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swRefreshing || clientRefreshInProgress) return;
    swRefreshing = true;
    if (sessionStorage.getItem('squid_skip_sw_reload')) {
      sessionStorage.removeItem('squid_skip_sw_reload');
      return;
    }
    window.location.reload();
  });
}

// isAtBottom() is strict, so a shrinking viewport (keyboard, composer growth)
// would otherwise unpin a reader who was at the bottom.
let messagesPinnedToBottom = true;
messages.addEventListener('scroll', () => {
  messagesPinnedToBottom = isAtBottom();
  updateScrollButtonVisibility();
});
// Follow the transcript edge as search, panels, and the composer change height.
const scrollButtonLayoutObserver = new ResizeObserver(() => {
  if (messagesPinnedToBottom) messages.scrollTop = messages.scrollHeight;
  const chat = scrollBtn.parentElement;
  if (!chat.clientHeight) return;
  scrollBtn.style.bottom = `${chat.clientHeight - messages.offsetTop - messages.offsetHeight + 12}px`;
});
scrollButtonLayoutObserver.observe(messages);
scrollButtonLayoutObserver.observe(scrollBtn.parentElement);

// The scroller's box does not resize when a response, footer, or image grows.
// Observe its rows too so delayed layout keeps a following reader at the edge.
// Never infer following from the new bottom gap: growth itself creates that gap.
const transcriptRowResizeObserver = new ResizeObserver(() => {
  if (messagesPinnedToBottom) scrollToBottom(true);
  updateScrollButtonVisibility();
});
const transcriptRowsObserver = new MutationObserver(records => {
  for (const record of records) {
    for (const node of record.removedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) transcriptRowResizeObserver.unobserve(node);
    }
    for (const node of record.addedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) transcriptRowResizeObserver.observe(node);
    }
  }
});
transcriptRowsObserver.observe(messages, { childList: true });
for (const row of messages.children) transcriptRowResizeObserver.observe(row);


scrollBtn.addEventListener('click', () => {
  if (historyWindowMode) {
    resetHistoryToLatest();
    return;
  }
  messages.scrollTop = messages.scrollHeight;
  updateScrollButtonVisibility();
});
scrollBtn.addEventListener('mouseenter', () => {
  scrollBtn.style.background = '#3a3a45';
  scrollBtn.style.borderColor = '#666';
  scrollBtn.style.opacity = '1';
});
scrollBtn.addEventListener('mouseleave', () => {
  scrollBtn.style.background = '';
  scrollBtn.style.borderColor = '';
  scrollBtn.style.opacity = '';
});

marked.setOptions({ breaks: true });

const VISUALIZATION_REFERENCE = /^[ \t]{0,3}visualize(\{[^\n]*\})[ \t]*(?:\n|$)/;

function escapeMarkdownTildes(text) {
  const src = String(text || '');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let out = '';

  for (const line of src.match(/[^\n]*(?:\n|$)/g) || []) {
    if (!line) continue;
    const fence = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    const isFenceLine = !!fence && (!inFence || (fence[1][0] === fenceChar && fence[1].length >= fenceLen));
    const protectLine = inFence || isFenceLine;

    if (isFenceLine) {
      if (inFence) {
        inFence = false;
      } else {
        inFence = true;
        fenceChar = fence[1][0];
        fenceLen = fence[1].length;
      }
    }

    if (protectLine || VISUALIZATION_REFERENCE.test(line)) {
      out += line;
      continue;
    }

    let i = 0;
    let inlineTicks = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '`') {
        let j = i + 1;
        while (line[j] === '`') j++;
        const runLen = j - i;
        if (!inlineTicks) inlineTicks = runLen;
        else if (runLen === inlineTicks) inlineTicks = 0;
        out += line.slice(i, j);
        i = j;
      } else {
        out += ch === '~' && !inlineTicks ? '\\~' : ch;
        i++;
      }
    }
  }

  return out;
}

function renderAssistantMarkdown(content) {
  return marked.parse(escapeMarkdownTildes(content));
}

function setAssistantMarkdown(container, content) {
  container.innerHTML = renderAssistantMarkdown(content);
  _enableResponseImageViewer(container);
  // History and completed live bubbles can still be detached at this point.
  requestAnimationFrame(() => {
    if (container.isConnected) void _renderMarkdownDiagrams(container);
  });
}

const HARNESS_MODEL_HINTS = Object.freeze({
  claudecode: 'e.g. claude-haiku-4-5, claude-sonnet-4-6, claude-opus-4-7',
  codex:      'e.g. o4-mini, o3',
  cursor:     'model (optional)',
  opencode:   'e.g. opencode/big-pickle, anthropic/claude-sonnet-4-6',
});

const AGENT_THEME_COLORS = Object.freeze({
  claude: '#AE5332',
  codex: '#7070a0',
  cursor: '#FFFFFF',
  opencode: '#CFCECD',
  deepseek: '#4d9de0',
  kimi: '#4d6bfe',
  antigravity: '#4ea1ff',
  copilot: '#ff5db1',
  default: '#888888',
});

let _backendMetadata = {};
let _harnessMetadata = {};
let _providerMetadata = {};

// ── update notice (ADR-0030) ─────────────────────────────────────────────────
const UPDATE_CHECK_URL = 'https://pypi.org/pypi/agentsquid/json';
const UPDATE_CACHE_KEY = 'squid_update_check_cache';
const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const UPDATE_RECHECK_INTERVAL_MS = 60 * 60 * 1000;
const UPDATE_DISMISS_KEY = 'squid_update_dismissed_version';
let _updateInfo = null; // { current, latest } once a newer version is confirmed available
let _updatesInstallOnRestart = 'ask';
let _canInstallOnRestart = false;
let _squidVersion = null;

function _parseVersion(v) {
  const match = String(v).trim().match(/^v?(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?(?:\.post(\d+))?/i);
  if (!match) return null;
  return {
    release: match[1].split('.').map(n => parseInt(n, 10) || 0),
    preType: match[2]?.toLowerCase() || null,
    preNum: match[3] ? parseInt(match[3], 10) || 0 : null,
    postNum: match[4] ? parseInt(match[4], 10) || 0 : null,
  };
}

function _isNewerVersion(latest, current) {
  const a = _parseVersion(latest), b = _parseVersion(current);
  if (!a || !b) return false;
  if (a.preType && !b.preType) return false;
  for (let i = 0; i < Math.max(a.release.length, b.release.length); i++) {
    const x = a.release[i] || 0, y = b.release[i] || 0;
    if (x !== y) return x > y;
  }
  const preRank = { a: 0, b: 1, rc: 2 };
  if (a.preType || b.preType) {
    if (!a.preType) return true;
    if (!b.preType) return false;
    if (preRank[a.preType] !== preRank[b.preType]) return preRank[a.preType] > preRank[b.preType];
    if (a.preNum !== b.preNum) return a.preNum > b.preNum;
  }
  if (a.postNum !== b.postNum) return (a.postNum ?? -1) > (b.postNum ?? -1);
  return false;
}

async function _fetchLatestSquidVersion({ force = false } = {}) {
  try {
    const cached = JSON.parse(localStorage.getItem(UPDATE_CACHE_KEY) || 'null');
    if (!force && cached && Date.now() - cached.checkedAt < UPDATE_CACHE_TTL_MS) return cached.version;
  } catch {}
  try {
    const res = await fetch(UPDATE_CHECK_URL);
    if (!res.ok) return null;
    const data = await res.json();
    const version = data?.info?.version;
    if (!version) return null;
    localStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify({ version, checkedAt: Date.now() }));
    return version;
  } catch {
    return null;
  }
}

function setUpdateAvailable(info) {
  _updateInfo = info;
  const hasUpdate = !!info;
  document.getElementById('hamburger-btn')?.classList.toggle('has-update', hasUpdate);
  document.querySelector('.hmenu-item[data-view="settings"]')?.classList.toggle('has-update', hasUpdate);
  document.getElementById('hmenu-restart')?.classList.toggle('has-update', hasUpdate && _canInstallOnRestart);
  renderSettingsUpdateNotice();
}

function renderSettingsUpdateNotice() {
  const el = document.getElementById('settings-update-notice');
  if (!el) return;
  if (!_updateInfo) { el.hidden = true; return; }
  el.hidden = false;
  document.getElementById('settings-update-text').textContent =
    _canInstallOnRestart
      ? `AgentSquid v${_updateInfo.current} → v${_updateInfo.latest} available — Restart Server can upgrade before restarting`
      : `AgentSquid v${_updateInfo.current} → v${_updateInfo.latest} available`;
  document.getElementById('settings-update-cmd').textContent = 'pipx upgrade agentsquid';
}

function renderSettingsVersion(version) {
  const el = document.getElementById('settings-version-info');
  if (!el) return;
  el.textContent = version ? `v${version}` : '';
}

function updateSettingsFromHealth(health) {
  _squidVersion = health?.version || null;
  renderSettingsVersion(_squidVersion);
  const updates = health?.updates || {};
  const mode = updates.install_on_restart;
  _updatesInstallOnRestart = ['ask', 'always', 'never'].includes(mode) ? mode : 'ask';
  _canInstallOnRestart = updates.can_install_on_restart === true;
  document.getElementById('hmenu-restart')?.classList.toggle('has-update', !!_updateInfo && _canInstallOnRestart);
  renderSettingsUpdateNotice();
}

async function refreshSettingsHealth() {
  try {
    const res = await fetch('/health', { cache: 'no-store' });
    if (!res.ok) return;
    const health = await res.json();
    updateSettingsFromHealth(health);
    void checkForSquidUpdate(health.version);
  } catch {
    // Keep the last known version visible while the restarted server reconnects.
  }
}

async function checkForSquidUpdate(currentVersion, { force = false } = {}) {
  if (!currentVersion) return { checked: false };
  const latest = await _fetchLatestSquidVersion({ force });
  // A failed request says nothing about a previously confirmed update.
  if (!latest) return { checked: false };
  if (!_isNewerVersion(latest, currentVersion)) {
    setUpdateAvailable(null);
    return { checked: true, latest, hasUpdate: false };
  }
  if (!force && localStorage.getItem(UPDATE_DISMISS_KEY) === latest) {
    setUpdateAvailable(null);
    return { checked: true, latest, hasUpdate: false, dismissed: true };
  }
  setUpdateAvailable({ current: currentVersion, latest });
  return { checked: true, latest, hasUpdate: true };
}

// Reuse the cached result until its TTL expires, including in long-lived tabs.
setInterval(() => {
  if (!document.hidden) void checkForSquidUpdate(_squidVersion);
}, UPDATE_RECHECK_INTERVAL_MS);

function setUpdateCheckButtonText(btn, text) {
  const label = btn.querySelector('.settings-update-check-label');
  if (label) label.textContent = text;
  else btn.textContent = text;
  btn.title = text;
  btn.setAttribute('aria-label', text);
}

function setUpdateCheckButtonIcon(btn, icon) {
  const el = btn.querySelector('.material-symbols-outlined');
  if (el) el.textContent = icon;
}

async function forceCheckForSquidUpdate() {
  const btn = document.getElementById('settings-update-check');
  if (!btn) return;
  const original = btn.querySelector('.settings-update-check-label')?.textContent || btn.textContent || 'Check Updates';
  const originalIcon = btn.querySelector('.material-symbols-outlined')?.textContent || 'deployed_code_update';
  btn.disabled = true;
  btn.classList.remove('is-success');
  setUpdateCheckButtonText(btn, 'Checking...');
  setUpdateCheckButtonIcon(btn, originalIcon);
  try {
    const result = await checkForSquidUpdate(_squidVersion, { force: true });
    if (!result.checked) {
      setUpdateCheckButtonText(btn, 'Check Failed');
      return;
    }
    setUpdateCheckButtonText(btn, result.hasUpdate ? 'Update Found' : 'Up to Date');
    btn.classList.add('is-success');
    setUpdateCheckButtonIcon(btn, 'check_circle');
  } catch {
    setUpdateCheckButtonText(btn, 'Check Failed');
  } finally {
    setTimeout(() => {
      setUpdateCheckButtonText(btn, original || 'Check Updates');
      setUpdateCheckButtonIcon(btn, originalIcon);
      btn.classList.remove('is-success');
      btn.disabled = false;
    }, 1500);
  }
}

function splitAgentRef(ref, provider = null) {
  if (provider) return { harness: ref || '', provider };
  const raw = String(ref || '');
  const idx = raw.indexOf(':');
  if (idx >= 0) return { harness: raw.slice(0, idx), provider: raw.slice(idx + 1) || null };
  const aliases = { claude: 'claudecode' };
  return { harness: aliases[raw] || raw, provider: null };
}

function agentBackendRef(agent) {
  if (!agent) return null;
  if (agent.backend) return agent.backend;
  const harness = agent.harness || '';
  return agent.provider ? `${harness}:${agent.provider}` : harness;
}

function runtimeRef(harness, provider = null) {
  return provider ? `${harness}:${provider}` : harness;
}

function providerMetadataForBackend(backend) {
  if (_providerMetadata[backend]) return _providerMetadata[backend]; // backend is already a bare provider id
  const provider = _backendMetadata[backend]?.provider || splitAgentRef(backend).provider;
  return provider ? _providerMetadata[provider] : null;
}

function agentThemeColor(backend) {
  const configured = _backendMetadata[backend]?.color || providerMetadataForBackend(backend)?.color;
  if (configured) return configured;
  return AGENT_THEME_COLORS[(backend || '').toLowerCase()] || AGENT_THEME_COLORS.default;
}

function agentSlugColor(agent, backendFallback = null) {
  const config = (_agentsCache || []).find(a => a.name === agent);
  if (config?.color) return config.color;
  if (config?.provider_color) return config.provider_color;
  if (config?.provider && _providerMetadata[config.provider]?.color) return _providerMetadata[config.provider].color;
  return agentThemeColor(config?.backend || backendFallback || agent);
}

function setAgentSlugColor(el, agent, backendFallback = null) {
  el.dataset.agentName = agent || '';
  if (backendFallback) el.dataset.backendFallback = backendFallback;
  el.style.setProperty('--agent-color', agentSlugColor(agent, backendFallback));
  if (agent && !backendFallback && !_agentsCache) _acAgents().catch(() => {});
}

function refreshAgentSlugColors() {
  document.querySelectorAll('[data-agent-name]').forEach(el => {
    setAgentSlugColor(el, el.dataset.agentName, el.dataset.backendFallback || null);
  });
}

function mergeAgentCache(agents) {
  if (!Array.isArray(agents)) return _agentsCache || [];
  const merged = new Map((_agentsCache || []).map(agent => [agent.name, agent]));
  for (const agent of agents) {
    if (!agent?.name) continue;
    const normalized = { ...agent, backend: agentBackendRef(agent) };
    merged.set(agent.name, { ...(merged.get(agent.name) || {}), ...normalized });
  }
  _agentsCache = Array.from(merged.values());
  refreshAgentSlugColors();
  return _agentsCache;
}

function quotaGaugeColor(backend) {
  return agentThemeColor(backend);
}

function backendDisplayName(backend) {
  return _backendMetadata[backend]?.label || providerMetadataForBackend(backend)?.label || backend || 'Agent';
}

function backendModelHint(backend) {
  const harness = _backendMetadata[backend]?.harness || backend;
  return HARNESS_MODEL_HINTS[harness] || 'model (optional)';
}

// Suggestions only — provider.models is a UI convenience list, never
// enforced server-side, so any model string a user types is accepted.
function backendModelSuggestions(backend) {
  return providerMetadataForBackend(backend)?.models || [];
}


// Populates the compact "pick a known model" <select> next to a freeform
// model <input>. Choosing an option fills the input; the picker itself
// always resets to its placeholder so it never becomes the source of truth.
function populateModelPicker(pickerId, inputId, backend) {
  const picker = document.getElementById(pickerId);
  const input = document.getElementById(inputId);
  if (!picker) return;
  const models = backendModelSuggestions(backend);
  if (!models.length) {
    picker.hidden = true;
    picker.innerHTML = '';
    return;
  }
  picker.hidden = false;
  picker.innerHTML = '<option value="" selected disabled hidden></option>' +
    models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
  picker.onchange = () => {
    if (picker.value && input) {
      input.value = picker.value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    picker.value = '';
  };
}

// Rewrite file:// links and images to /localfile?path= so local paths are served.
(function () {
  function extractLine(path) {
    const m = path.match(/:(\d+)(?:-(\d+))?(?::\d+)?$/);
    if (!m) return { line: null, endLine: null };
    return { line: parseInt(m[1], 10), endLine: m[2] ? parseInt(m[2], 10) : null };
  }

  function stripLineSuffix(path) {
    return path.replace(/:\d+(?:-\d+)?(?::\d+)?$/, '');
  }

  function isLocalFilePath(path) {
    return /^(\/(?!\/)|~\/)/.test(path) && /\.\w{1,16}$/.test(path);
  }

  function localFileUrl(path, line, endLine) {
    const params = new URLSearchParams({ path });
    const base = '/localfile?' + params.toString();
    if (!line) return base;
    return base + '#L' + line + (endLine && endLine !== line ? '-L' + endLine : '');
  }

  function htmlPreviewLink(url, label, title) {
    return `<a href="${escapeHtml(url)}" data-document-preview title="${escapeHtml(title || 'Preview')}">${label}</a>`;
  }

  function fileToLocal(url) {
    if (!url) return url;
    const hashIndex = url.indexOf('#');
    let rawPath = hashIndex < 0 ? url : url.slice(0, hashIndex);
    const fragment = hashIndex < 0 ? '' : url.slice(hashIndex);
    if (rawPath.startsWith('file://')) rawPath = _decodeFileLink(rawPath.slice('file://'.length));
    const { line, endLine } = extractLine(rawPath);
    const path = stripLineSuffix(rawPath);
    if (_isSquidWorktreePath(path)) return '#';
    if (isLocalFilePath(path)) return localFileUrl(path, line, endLine) + (line ? '' : fragment);
    return url;
  }
  // marked v5+ passes a token object; override href while forwarding everything else.
  marked.use({
    extensions: [{
      name: 'visualizationReference',
      level: 'block',
      start(src) {
        return src.search(/^[ \t]{0,3}visualize/m);
      },
      tokenizer(src) {
        const match = VISUALIZATION_REFERENCE.exec(src);
        if (!match) return;
        try {
          const { path, title } = JSON.parse(match[1]);
          if (typeof path !== 'string' || !/^\/(?!\/)[^\x00-\x1f]+\.html$/i.test(path)
              || _isSquidWorktreePath(path)) return;
          return {
            type: 'visualizationReference',
            raw: match[0],
            path,
            title: typeof title === 'string' && title.trim() ? title.trim() : 'Visualization',
          };
        } catch {
          // Leave malformed references visible as text.
        }
      },
      renderer({ path, title }) {
        return `<p>${htmlPreviewLink(localFileUrl(path), escapeHtml(title))}</p>\n`;
      },
    }],
    renderer: {
      table(token) {
        return `<div class="md-table-wrap markdown-table-scroll" tabindex="0" role="region" aria-label="Scrollable table">${marked.Renderer.prototype.table.call(this, token)}</div>`;
      },
      link({ href, title, tokens }) {
        const url = fileToLocal(href);
        if (url !== href && url.startsWith('/localfile?') && !url.includes('#')) {
          const path = new URLSearchParams(url.slice('/localfile?'.length)).get('path');
          if (_isHtmlPreviewPath(path)) return htmlPreviewLink(url, this.parser.parseInline(tokens), title);
        }
        return marked.Renderer.prototype.link.call(this, { href: url, title, tokens });
      },
      image({ href, title, text }) {
        return marked.Renderer.prototype.image.call(this, { href: fileToLocal(href), title, text });
      },
    },
  });
})();

// ── navigation ────────────────────────────────────────────────────────────────

let currentView = 'chat';
const MOBILE_VIEW_ORDER = ['chat', 'files', 'topics', 'agents', 'stats', 'community', 'settings', 'flow'];
const VIEW_LABELS = {
  chat: 'Chat',
  files: 'Files',
  topics: 'Topics',
  agents: 'Agents',
  stats: 'Stats',
  community: 'Community',
  settings: 'Settings',
  flow: 'Squid Flow',
};
let _activeMediaViewer = null;
let _closingMediaViewerHistory = false;
let _closingDocumentViewerHistory = false;
let _mobileViewHistoryDepth = 0;
let _mobileViewHistorySkip = 0;

function isMobileViewport() {
  return window.matchMedia?.('(max-width: 768px)').matches || window.innerWidth <= 768;
}

function switchView(name) {
  if (!MOBILE_VIEW_ORDER.includes(name)) return;
  if (currentView === 'files' && name !== 'files') {
    fileViewerLoads.get(document.querySelector('#view-files > #file-modal-box'))?.abort();
  }
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-' + name).classList.add('active');
  document.querySelectorAll('.nav-tab, .hmenu-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === name);
  });
  const mobileTitle = document.getElementById('mobile-view-title');
  if (mobileTitle) mobileTitle.textContent = VIEW_LABELS[name] || name;
  currentView = name;
  updateLoadErrorVisibility();
  if (name === 'chat') resizeComposer();
  document.getElementById('right-rail')?.classList.toggle('quota-chat-hidden', name !== 'chat');
  if (name !== 'chat') {
    document.querySelectorAll('#quota-creds-popup, #codex-creds-popup, #cursor-creds-popup, #balance-max-popup')
      .forEach(popup => popup.classList.remove('open'));
  }
  if (name === 'files') openFilesTabView();
  if (name === 'topics') loadTopicsView();
  if (name === 'stats') loadStats();
  if (name === 'agents') loadAgents();
  if (name === 'settings') {
    void refreshSettingsHealth();
    loadConfigYaml();
  }
  if (name === 'flow') initFlowView();
  // Check reachability even when the selected view serves cached data.
  setTimeout(() => { void checkConnectionHealth(); }, 0);
}

function mobileViewDepthToChat() {
  const state = history.state;
  const inlinePreview = currentView === 'files' && state?.squidView === 'files'
    && state.squidFilePreview && !state.squidFileViewer;
  return _mobileViewHistoryDepth + (inlinePreview ? 1 : 0);
}

function navigateView(name, { recordHistory = true } = {}) {
  if (name === currentView) return;
  if (recordHistory && name === 'chat' && isMobileViewport() && _mobileViewHistoryDepth > 0 && history.go) {
    const depth = mobileViewDepthToChat();
    _mobileViewHistorySkip = depth;
    _mobileViewHistoryDepth = 0;
    switchView(name);
    history.go(-depth);
    return;
  }
  switchView(name);
  if (recordHistory && isMobileViewport() && history.pushState) {
    history.pushState({ squidView: name }, '', location.href);
    _mobileViewHistoryDepth += 1;
  }
}

function navigateViewFromHistoryAnchor(anchorName, name) {
  if (name === currentView) return;
  if (name === 'chat' && isMobileViewport() && _mobileViewHistoryDepth > 0 && history.go) {
    const depth = mobileViewDepthToChat();
    _mobileViewHistorySkip = depth;
    _mobileViewHistoryDepth = 0;
    switchView(name);
    history.go(-depth);
    return;
  }
  if (history.replaceState && history.pushState) {
    const state = (history.state && typeof history.state === 'object') ? history.state : {};
    if (state.squidView !== anchorName) {
      history.replaceState({ ...state, squidView: anchorName }, '', location.href);
    }
    switchView(name);
    history.pushState({ squidView: name }, '', location.href);
    if (isMobileViewport()) _mobileViewHistoryDepth += 1;
    return;
  }
  switchView(name);
}

function initMobileViewNavigation() {
  if (history.replaceState) history.replaceState({ squidView: currentView }, '', location.href);

  window.addEventListener('popstate', e => {
    if (_closingDocumentViewerHistory) {
      _closingDocumentViewerHistory = false;
      return;
    }
    if (_closingMediaViewerHistory) {
      _closingMediaViewerHistory = false;
      return;
    }
    if (_activeMediaViewer?.open) {
      _activeMediaViewer.close();
      return;
    }
    if (e.state?.squidMediaViewer) return;
    const name = e.state?.squidView || 'chat';
    if (_mobileViewHistorySkip > 0) {
      _mobileViewHistorySkip = 0;
    } else {
      if (_fvHandlePopState?.(e)) return;
      _mobileViewHistoryDepth = Math.max(0, _mobileViewHistoryDepth - 1);
    }
    switchView(name);
  });

  const app = document.getElementById('app');
  if (!app) return;

  let swipeStart = null;
  const EDGE_EXCLUSION = 24; // px from screen edge reserved for OS back-gesture; don't start our swipe there
  const ignoredSwipeTarget = target => !!target.closest(
    'input, textarea, select, button, a, [contenteditable="true"], .cm-editor, #input-area, #stats-content, #file-modal-breadcrumb, #file-modal-body, iframe'
  );

  app.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    if (!isMobileViewport() || ignoredSwipeTarget(e.target)) return;
    if (e.clientX < EDGE_EXCLUSION || e.clientX > window.innerWidth - EDGE_EXCLUSION) return;
    swipeStart = { x: e.clientX, y: e.clientY, id: e.pointerId };
  });

  app.addEventListener('pointerup', e => {
    if (!swipeStart || (e.pointerId != null && e.pointerId !== swipeStart.id)) return;
    const dx = e.clientX - swipeStart.x;
    const dy = e.clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5) return;

    if (dx > 0) {
      if (_mobileViewHistoryDepth > 0) history.back();
    }
  });

  app.addEventListener('pointercancel', () => { swipeStart = null; });
}

async function doRefresh() {
  if (clientRefreshInProgress) return;
  clientRefreshInProgress = true;
  // Keep the installed shell available if the update fails or Squid is offline.
  try {
    if ('serviceWorker' in navigator) {
      const workers = navigator.serviceWorker;
      const previous = workers.controller;
      const reg = await workers.getRegistration();
      if (reg) {
        await reg.update();
        const updating = reg.installing || reg.waiting || reg.active;
        if (updating && updating !== previous && workers.controller === previous) {
          await new Promise(resolve => {
            const finish = () => {
              clearTimeout(timeout);
              workers.removeEventListener('controllerchange', finish);
              updating.removeEventListener('statechange', checkFailure);
              resolve();
            };
            const checkFailure = () => {
              if (updating.state === 'redundant') finish();
            };
            const timeout = setTimeout(finish, 5000);
            workers.addEventListener('controllerchange', finish);
            updating.addEventListener('statechange', checkFailure);
            checkFailure();
          });
        }
      }
    }
  } catch (_) { /* Offline: reload through the existing worker and shell. */ }
  window.location.reload();
}

function initSettings() {
  document.querySelectorAll('.nav-tab').forEach(btn =>
    btn.addEventListener('click', () => {
      hamburgerMenu.classList.remove('open');
      hamburgerBtn.classList.remove('active');
      navigateView(btn.dataset.view);
    })
  );
  const hamburgerBtn  = document.getElementById('hamburger-btn');
  const hamburgerMenu = document.getElementById('hamburger-menu');
  hamburgerBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (helpPanel.classList.contains('open')) closeHelp();
    const open = hamburgerMenu.classList.toggle('open');
    hamburgerBtn.classList.toggle('active', open);
  });
  document.querySelectorAll('.hmenu-item').forEach(btn =>
    btn.addEventListener('click', () => {
      if (btn.id === 'hmenu-refresh' || btn.id === 'hmenu-restart') return;
      hamburgerMenu.classList.remove('open');
      hamburgerBtn.classList.remove('active');
      navigateView(btn.dataset.view);
    })
  );
  document.getElementById('hmenu-refresh')?.addEventListener('click', e => {
    e.stopPropagation();
    hamburgerMenu.classList.remove('open');
    hamburgerBtn.classList.remove('active');
    doRefresh()
  });
  document.getElementById('hmenu-restart')?.addEventListener('click', e => {
    e.stopPropagation();
    hamburgerMenu.classList.remove('open');
    hamburgerBtn.classList.remove('active');
    restartServer();
  });
  document.getElementById('settings-update-copy')?.addEventListener('click', e => {
    const btn = e.currentTarget;
    const cmd = document.getElementById('settings-update-cmd').textContent;
    navigator.clipboard.writeText(cmd).then(() => {
      btn.textContent = 'copied';
      setTimeout(() => { btn.textContent = 'copy'; }, 1500);
    });
  });
  document.getElementById('settings-update-check')?.addEventListener('click', forceCheckForSquidUpdate);
  document.getElementById('settings-update-dismiss')?.addEventListener('click', () => {
    if (_updateInfo) localStorage.setItem(UPDATE_DISMISS_KEY, _updateInfo.latest);
    setUpdateAvailable(null);
  });
  document.addEventListener('click', e => {
    if (!hamburgerMenu.contains(e.target) && !hamburgerBtn.contains(e.target)) {
      hamburgerMenu.classList.remove('open');
      hamburgerBtn.classList.remove('active');
    }
  });
}

/** 'configured' | 'host_only' (Shore endpoints are loopback-only, so a
 * tailnet/LAN browser can't pair or list devices) | 'unavailable'. */
async function _shoreStatus() {
  await featureFlags;
  if (!shoreEnabled) return 'unavailable';
  try {
    const res = await fetch('/shore/devices');
    if (res.ok) return 'configured';
    const body = await res.json().catch(() => ({}));
    return body.error === 'loopback_required' ? 'host_only' : 'unavailable';
  } catch { return 'unavailable'; }
}

const SHORE_HOST_ONLY_MSG = 'AgentSquid.AI pairing is only available on the host computer.\nOpen squid there (127.0.0.1) and run /pair.';

/* ---- Browser pairing requests (AgentSquid.AI) ----
 * A browser signed in at agentsquid.ai can ask this host to pair. The request
 * waits in memory on the host for two minutes, so surface it wherever the
 * user is instead of only inside /pair. The host API is loopback-only; any
 * other client gets 403 and stops watching. The server never sends the real
 * code: the user must pick the one their browser shows. */
const PAIRING_REQUEST_POLL_MS = 3000;
const PAIRING_REQUEST_IDLE_POLL_MS = 30000;
let _pairingRequests = [];
let _pairingDismissed = new Set();
let _pairingShownId = null;
let _pairingBusy = false;
let _pairingWatchTimer = null;
let _pairingCountdownTimer = null;

function _formatPairingCode(code) {
  return String(code).match(/.{1,4}/g).join('-');
}

async function _pollPairingRequests() {
  _pairingWatchTimer = null;
  let delay = PAIRING_REQUEST_POLL_MS;
  try {
    const res = await fetch('/shore/pairing/requests', { cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (res.status === 403) return; // not the host's own browser: never approves
    if (!res.ok) delay = PAIRING_REQUEST_IDLE_POLL_MS; // e.g. Shore not configured yet
    else _setPairingRequests(body.requests || []);
  } catch { delay = PAIRING_REQUEST_IDLE_POLL_MS; }
  if (document.visibilityState === 'visible') _pairingWatchTimer = setTimeout(_pollPairingRequests, delay);
}

async function startPairingRequestWatcher() {
  await featureFlags;
  if (!shoreEnabled) return;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !_pairingWatchTimer) _pollPairingRequests();
  });
  _pollPairingRequests();
}

function _setPairingRequests(requests) {
  _pairingRequests = requests;
  const live = new Set(requests.map(r => r.request_id));
  _pairingDismissed = new Set([..._pairingDismissed].filter(id => live.has(id)));
  if (_pairingBusy) return;
  if (_pairingShownId && live.has(_pairingShownId)) return;
  if (_pairingShownId) _closePairingPrompt('This request expired or was handled elsewhere.');
  const next = requests.find(r => !_pairingDismissed.has(r.request_id));
  if (next) openPairingPrompt(next);
}

function openPairingPrompt(request) {
  const modal = document.getElementById('pairing-request-modal');
  _pairingDismissed.delete(request.request_id);
  _pairingShownId = request.request_id;
  document.getElementById('pairing-request-device').textContent = `Device ${request.device_id.slice(0, 8)}…`;
  const error = document.getElementById('pairing-request-error');
  error.textContent = '';
  const choices = document.getElementById('pairing-request-choices');
  choices.replaceChildren();
  for (const code of request.choices || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pairing-request-choice';
    btn.textContent = _formatPairingCode(code);
    btn.addEventListener('click', () => _approvePairingRequest(request, code));
    choices.appendChild(btn);
  }
  const expires = document.getElementById('pairing-request-expires');
  const tick = () => {
    const remaining = Math.max(0, Math.ceil(Number(request.expires_at) - Date.now() / 1000));
    expires.textContent = `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
    if (remaining === 0 && !_pairingBusy) _closePairingPrompt('This request expired. Ask the browser to request again.');
  };
  if (_pairingCountdownTimer) clearInterval(_pairingCountdownTimer);
  tick();
  _pairingCountdownTimer = setInterval(tick, 1000);
  modal.classList.add('open');
  // Focus the dialog, not a code: a pre-focused code would read as the
  // suggested answer and Enter would pick it without comparing.
  document.getElementById('pairing-request-box').focus();
}

function _closePairingPrompt(feedback) {
  if (_pairingCountdownTimer) clearInterval(_pairingCountdownTimer);
  _pairingCountdownTimer = null;
  _pairingShownId = null;
  document.getElementById('pairing-request-modal').classList.remove('open');
  if (feedback) showCmdFeedback(feedback);
}

/** "Later": hide without deciding. The request stays pending (and listed in
 * /pair) until it expires. */
function dismissPairingPrompt() {
  if (_pairingBusy || !_pairingShownId) return;
  _pairingDismissed.add(_pairingShownId);
  _closePairingPrompt();
}

async function _pairingAction(path, payload) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, error: body.error };
}

async function _approvePairingRequest(request, code) {
  if (_pairingBusy) return;
  _pairingBusy = true;
  const buttons = document.querySelectorAll('#pairing-request-modal button');
  buttons.forEach(b => { b.disabled = true; });
  let result;
  try { result = await _pairingAction('/shore/pairing/requests/approve', { request_id: request.request_id, verification_code: code }); }
  catch { result = { ok: false, error: 'network_error' }; }
  _pairingBusy = false;
  buttons.forEach(b => { b.disabled = false; });
  _pairingRequests = _pairingRequests.filter(r => r.request_id !== request.request_id);
  if (result.ok) { _closePairingPrompt('Approved — confirm the host fingerprints in your browser to finish pairing.'); return; }
  const messages = {
    pairing_code_mismatch: 'That code did not match, so the request was cancelled. If you picked the wrong one by mistake, request again from the browser.',
    pairing_request_expired: 'This request expired. Ask the browser to request again.',
    shore_not_connected: 'This host is not connected to AgentSquid.AI right now. Try again once it reconnects.',
  };
  if (result.error === 'shore_not_connected' || result.error === 'pairing_rate_limited' || result.error === 'network_error') {
    // Still pending on the host: keep the prompt so the user can retry.
    _pairingRequests.push(request);
    document.getElementById('pairing-request-error').textContent = messages[result.error] || 'Approval failed — try again.';
    return;
  }
  _closePairingPrompt(messages[result.error] || 'Pairing approval failed.');
}

async function rejectPairingPrompt() {
  const requestId = _pairingShownId;
  if (_pairingBusy || !requestId) return;
  _pairingBusy = true;
  try { await _pairingAction('/shore/pairing/requests/reject', { request_id: requestId }); } catch { /* expires on its own */ }
  _pairingBusy = false;
  _pairingRequests = _pairingRequests.filter(r => r.request_id !== requestId);
  _closePairingPrompt('Pairing request rejected.');
}

/** Remote access through Tailscale, AgentSquid.AI, or an SSH tunnel.
 * SSH instructions are always available, including on standalone hosts. */
async function openConnectModal(preferredTab) {
  if (document.getElementById('connect-modal')) return;

  const [remoteData, shoreStatus] = await Promise.all([
    fetch('/remote').then(res => res.json()).catch(() => ({})),
    _shoreStatus(),
  ]);
  const shoreConfigured = shoreStatus === 'configured';
  const shoreHostOnly = shoreStatus === 'host_only';
  const tailscaleUrl = remoteData.url || null;
  const tailscaleReason = remoteData.reason || null;

  const modal = document.createElement('div');
  modal.id = 'connect-modal';
  const box = document.createElement('div');
  box.id = 'connect-modal-box';
  const title = document.createElement('div');
  title.id = 'connect-modal-title';
  title.textContent = 'Connect';

  let pollTimer = null, requestPollTimer = null, countdownTimer = null;
  const onEsc = e => { if (e.key === 'Escape') close(); };
  const close = () => {
    if (pollTimer) clearInterval(pollTimer);
    if (requestPollTimer) clearInterval(requestPollTimer);
    if (countdownTimer) clearInterval(countdownTimer);
    document.removeEventListener('keydown', onEsc);
    modal.remove();
  };
  const closeBtn = document.createElement('button');
  closeBtn.id = 'connect-modal-close';
  closeBtn.innerHTML = '<span class="close-desktop">Esc</span><span class="close-mobile">✕</span>';
  closeBtn.addEventListener('click', close);
  modal.addEventListener('click', e => { if (e.target === modal) close(); });
  document.addEventListener('keydown', onEsc);

  box.appendChild(closeBtn);
  box.appendChild(title);

  let unavailablePanel = null;
  if (!tailscaleUrl && !shoreConfigured) {
    const msgs = {
      not_installed: 'Tailscale is not installed.\nInstall from tailscale.com, then restart squid to configure remote access automatically.',
      not_running:   'Tailscale is installed but not running.\nStart the Tailscale app, then restart squid.',
      no_dns:        'Tailscale is running but has no DNS name.\nEnable MagicDNS in your Tailscale admin console (tailscale.com/kb/1081).',
      error:         'Could not reach Tailscale. Check that the Tailscale app is running.',
    };
    const neither = document.createElement('div');
    neither.id = 'connect-neither';
    const tsOption = document.createElement('div');
    tsOption.className = 'connect-neither-option';
    tsOption.textContent = msgs[tailscaleReason] || 'Tailscale unavailable (tailscale.com).';
    const asOption = document.createElement('div');
    asOption.className = 'connect-neither-option';
    asOption.textContent = shoreHostOnly ? SHORE_HOST_ONLY_MSG
      : "AgentSquid isn't set up on this host yet.\nRun `agentsquid login` in a terminal, then restart squid.";
    neither.appendChild(tsOption);
    if (shoreEnabled) neither.appendChild(asOption);
    box.appendChild(neither);
    unavailablePanel = neither;
  }

  const copyRow = (url, displayUrl = url) => {
    const row = document.createElement('div');
    row.className = 'connect-link-row';
    const urlEl = document.createElement('div');
    urlEl.className = 'connect-link-url';
    urlEl.textContent = displayUrl.length > 48 ? `${displayUrl.slice(0, 48)}…` : displayUrl;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-ghost connect-copy-btn';
    copyBtn.textContent = 'Copy link';
    copyBtn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(url); copyBtn.textContent = 'Copied'; }
      catch { copyBtn.textContent = 'Copy failed'; }
      setTimeout(() => { copyBtn.textContent = 'Copy link'; }, 1500);
    });
    row.appendChild(urlEl);
    row.appendChild(copyBtn);
    return row;
  };

  const pendingRequests = document.createElement('div');
  pendingRequests.id = 'shore-pair-requests';
  const devicesTitle = document.createElement('div');
  devicesTitle.className = 'shore-devices-title';
  devicesTitle.textContent = 'Trusted devices';
  const devicesList = document.createElement('div');
  devicesList.id = 'shore-devices-list';
  const shoreDetails = document.createElement('div');
  shoreDetails.id = 'connect-agentsquid-details';
  shoreDetails.appendChild(pendingRequests);
  shoreDetails.appendChild(devicesTitle);
  shoreDetails.appendChild(devicesList);

  const tailscalePanel = document.createElement('div');
  tailscalePanel.id = 'connect-tailscale-panel';
  if (tailscaleUrl) {
    const offer = document.createElement('div');
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    const generate = document.createElement('button');
    generate.type = 'button';
    generate.className = 'btn-ghost';
    generate.textContent = 'Generate pairing QR';
    let expiresAt = null;
    generate.addEventListener('click', async () => {
      generate.disabled = true;
      try {
        const res = await fetch('/remote', { method: 'POST' });
        if (res.status === 401) {
          status.textContent = 'Pair this browser first. Run agentsquid pair-browser on the host and open the link it prints.';
          return;
        }
        if (!res.ok) throw new Error('pairing_failed');
        const { pair_url, expires_in } = await res.json();
        const qrDiv = document.createElement('div');
        qrDiv.className = 'connect-qr';
        offer.replaceChildren(qrDiv, copyRow(pair_url, tailscaleUrl));
        new QRCode(qrDiv, { text: pair_url, width: 220, height: 220,
                            colorDark: '#0f0f13', colorLight: '#f5f0e8',
                            correctLevel: QRCode.CorrectLevel.L });
        const expiry = Date.now() + expires_in * 1000;
        expiresAt = expiry;
        status.textContent = 'Scan once within five minutes.';
        setTimeout(() => {
          if (expiresAt !== expiry || !offer.isConnected) return;
          offer.replaceChildren();
          status.textContent = 'Pairing link expired.';
        }, expires_in * 1000);
      } catch {
        status.textContent = 'Could not generate a pairing link. Try again.';
      } finally {
        generate.disabled = false;
      }
    });
    tailscalePanel.append(offer, status, generate);
    box.appendChild(tailscalePanel);
  }

  const agentsquidPanel = document.createElement('div');
  agentsquidPanel.id = 'connect-agentsquid-panel';
  let agentsquidStarted = false;
  const showExpired = statusEl => {
    statusEl.textContent = 'Pairing code expired';
    if (document.getElementById('shore-pair-refresh')) return;
    const refreshBtn = document.createElement('button');
    refreshBtn.id = 'shore-pair-refresh';
    refreshBtn.type = 'button';
    refreshBtn.className = 'btn-ghost shore-pair-refresh';
    refreshBtn.textContent = 'Generate new code';
    refreshBtn.addEventListener('click', () => {
      agentsquidStarted = false;
      void startAgentSquid();
    });
    statusEl.insertAdjacentElement('afterend', refreshBtn);
  };
  const startAgentSquid = async () => {
    if (agentsquidStarted) return;
    agentsquidStarted = true;
    if (pollTimer) clearInterval(pollTimer);
    if (countdownTimer) clearInterval(countdownTimer);
    pollTimer = null; countdownTimer = null;
    agentsquidPanel.innerHTML = '<div class="connect-loading">Generating pairing code…</div>';
    let body;
    try {
      const res = await fetch('/shore/pairing/begin', { method: 'POST' });
      body = await res.json();
      if (!res.ok) throw new Error(body.error || 'shore_pairing_failed');
    } catch (err) {
      agentsquidPanel.innerHTML = `<div class="shore-pair-error">${err.message === 'shore_not_configured'
        ? "Shore isn't set up on this host yet — run `agentsquid login` in a terminal first."
        : 'Could not start pairing.'}</div>`;
      return;
    }
    agentsquidPanel.innerHTML = '';
    const qrDiv = document.createElement('div');
    qrDiv.className = 'connect-qr';
    const codeEl = document.createElement('div');
    codeEl.id = 'shore-pair-code';
    codeEl.textContent = body.code;
    const statusEl = document.createElement('div');
    statusEl.id = 'shore-pair-status';
    agentsquidPanel.appendChild(qrDiv);
    agentsquidPanel.appendChild(codeEl);
    agentsquidPanel.appendChild(copyRow(body.pair_url));
    agentsquidPanel.appendChild(statusEl);
    new QRCode(qrDiv, { text: body.pair_url, width: 300, height: 300,
                         colorDark: '#0f0f13', colorLight: '#f5f0e8',
                         correctLevel: QRCode.CorrectLevel.L });
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.ceil((Number(body.expires_at) * 1000 - Date.now()) / 1000));
      if (!Number.isFinite(remaining)) {
        statusEl.textContent = 'Waiting for the other device…';
        return;
      }
      if (remaining === 0) {
        showExpired(statusEl);
        if (countdownTimer) clearInterval(countdownTimer);
        countdownTimer = null;
        return;
      }
      const minutes = Math.floor(remaining / 60);
      const seconds = String(remaining % 60).padStart(2, '0');
      statusEl.textContent = `Waiting for the other device… Expires in ${minutes}:${seconds}`;
    };
    updateCountdown();
    countdownTimer = setInterval(updateCountdown, 1000);
    pollTimer = setInterval(async () => {
      let statusBody;
      try {
        const res = await fetch(`/shore/pairing/status?ceremony_id=${encodeURIComponent(body.ceremony_id)}`);
        statusBody = await res.json();
      } catch { return; }
      if (statusBody.status === 'pending') return;
      clearInterval(pollTimer); pollTimer = null;
      if (countdownTimer) clearInterval(countdownTimer);
      countdownTimer = null;
      const labels = { paired: 'Paired ✓', failed: 'Pairing failed', unknown: 'Pairing failed' };
      if (statusBody.status === 'expired') showExpired(statusEl);
      else statusEl.textContent = labels[statusBody.status] || statusBody.status;
      if (statusBody.status === 'paired') _shoreRenderDeviceList(devicesList);
    }, 2000);
  };
  if (shoreHostOnly) {
    const note = document.createElement('div');
    note.id = 'connect-shore-host-only';
    note.className = 'connect-neither-option';
    note.textContent = SHORE_HOST_ONLY_MSG;
    agentsquidPanel.appendChild(note);
  }
  if (shoreConfigured || shoreHostOnly) box.appendChild(agentsquidPanel);

  const sshPanel = document.createElement('div');
  sshPanel.id = 'connect-ssh-panel';
  sshPanel.className = 'connect-neither-option';
  const sshDescription = document.createElement('p');
  sshDescription.textContent = 'Connect through an encrypted SSH tunnel to your Squid host. No Shore account or Tailscale required; you need SSH access to the host.';
  const sshCommand = document.createElement('code');
  sshCommand.textContent = 'ssh -N -L 127.0.0.1:8000:127.0.0.1:8000 user@host';
  const sshInstructions = document.createElement('p');
  sshInstructions.textContent = 'Run this on your other computer, replacing user@host with your SSH login. Keep it running, then open http://127.0.0.1:8000 there. Replace the final 8000 if Squid uses a different port.';
  const sshGuide = document.createElement('a');
  sshGuide.href = '/ssh-port-forwarding.html';
  sshGuide.target = '_blank';
  sshGuide.rel = 'noopener noreferrer';
  sshGuide.textContent = 'Full SSH port-forwarding guide ↗';
  sshPanel.append(sshDescription, sshCommand, sshInstructions, sshGuide);
  box.appendChild(sshPanel);

  const tabs = document.createElement('div');
  tabs.id = 'connect-tabs';
  const panels = new Map([['ssh', sshPanel]]);
  if (tailscaleUrl) panels.set('tailscale', tailscalePanel);
  if (shoreConfigured || shoreHostOnly) panels.set('agentsquid', agentsquidPanel);
  const tabButtons = new Map();
  const activate = which => {
    for (const [name, panel] of panels) {
      panel.style.display = name === which ? '' : 'none';
      tabButtons.get(name).classList.toggle('active', name === which);
      tabButtons.get(name).setAttribute('aria-pressed', String(name === which));
    }
    if (unavailablePanel) unavailablePanel.style.display = which === 'ssh' ? 'none' : '';
    shoreDetails.style.display = which === 'agentsquid' ? '' : 'none';
    if (which === 'agentsquid' && shoreConfigured) startAgentSquid();
  };
  for (const [name, label] of [['tailscale', 'Tailscale'], ['agentsquid', 'AgentSquid.AI'], ['ssh', 'SSH']]) {
    if (!panels.has(name)) continue;
    const tab = document.createElement('button');
    tab.type = 'button'; tab.className = 'connect-tab'; tab.textContent = label;
    tab.addEventListener('click', () => activate(name));
    tabButtons.set(name, tab);
    tabs.appendChild(tab);
  }
  box.insertBefore(tabs, title.nextSibling);
  activate(panels.has(preferredTab) ? preferredTab
    : tailscaleUrl ? 'tailscale' : shoreConfigured ? 'agentsquid' : 'ssh');

  if (shoreConfigured) {
    box.appendChild(shoreDetails);
    const refreshPairingRequests = async () => {
      let requests;
      try {
        const res = await fetch('/shore/pairing/requests');
        const reqBody = await res.json();
        if (!res.ok) return;
        requests = reqBody.requests || [];
      } catch { return; }
      pendingRequests.replaceChildren();
      for (const request of requests) {
        const review = document.createElement('button');
        review.type = 'button'; review.className = 'btn-ghost';
        review.textContent = `Review browser ${request.device_id.slice(0, 8)}… pairing request`;
        review.addEventListener('click', () => { close(); openPairingPrompt(request); });
        pendingRequests.appendChild(review);
      }
    };
    refreshPairingRequests();
    requestPollTimer = setInterval(refreshPairingRequests, 2000);
    _shoreRenderDeviceList(devicesList);
  }

  modal.appendChild(box);
  document.body.appendChild(modal);
}

async function _shoreFetchDevices() {
  try {
    const res = await fetch('/shore/devices');
    const data = await res.json();
    return data.devices || [];
  } catch { return []; }
}

function _shoreRenderDeviceList(container) {
  container.innerHTML = '<div class="shore-devices-loading">Loading devices…</div>';
  _shoreFetchDevices().then(devices => {
    container.innerHTML = '';
    if (!devices.length) {
      container.innerHTML = '<div class="shore-devices-empty">No paired devices yet.</div>';
      return;
    }
    devices.forEach(device => {
      const row = document.createElement('div');
      row.className = 'shore-device-row';
      const label = document.createElement('span');
      label.className = 'shore-device-label';
      // Devices have no names yet: when each was paired is what tells them apart.
      const paired = device.approved_at ? new Date(device.approved_at) : null;
      label.textContent = `${paired ? `Paired ${_fmtMtime(device.approved_at / 1000)}` : 'Paired'} · ${device.device_id.slice(0, 8)}… · ${device.capabilities.join(', ') || 'no capabilities'}`;
      if (paired) label.title = paired.toLocaleString();
      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn-ghost shore-device-revoke';
      revokeBtn.textContent = 'Revoke';
      revokeBtn.addEventListener('click', () => {
        if (revokeBtn.dataset.confirming !== '1') {
          revokeBtn.dataset.confirming = '1';
          revokeBtn.textContent = 'Confirm?';
          setTimeout(() => {
            if (revokeBtn.dataset.confirming === '1') {
              revokeBtn.dataset.confirming = '0';
              revokeBtn.textContent = 'Revoke';
            }
          }, 3000);
          return;
        }
        revokeBtn.disabled = true;
        fetch('/shore/devices/revoke', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_id: device.device_id }),
        }).finally(() => _shoreRenderDeviceList(container));
      });
      row.appendChild(label);
      row.appendChild(revokeBtn);
      container.appendChild(row);
    });
  });
}

function openHelp() {
  helpPanel.classList.add('open');
  helpBtn.classList.add('active');
  // position below topbar (same pattern as stats panel)
  helpPanel.style.top = (document.getElementById('topbar').offsetHeight + 4) + 'px';
}

function closeHelp() {
  helpPanel.classList.remove('open');
  helpBtn.classList.remove('active');
}

helpBtn.addEventListener('click', () => {
  if (helpPanel.classList.contains('open')) { closeHelp(); } else { openHelp(); }
});
document.getElementById('help-close').addEventListener('click', closeHelp);

// ── prompt parsing ────────────────────────────────────────────────────────────

// ── per-topic session tracking ────────────────────────────────────────────────
const _sessionIds = {}; // `${topic}@${agent|_}` → most recent session_id
const _sessionTurnCounts = {}; // session_id → turn count
const _sessionTurnCountsByRoute = {}; // `${topic}@${agent}` → known turn count, including cleared 0
const _routeTurnCountRefreshAt = {}; // `${topic}@${agent}` → last refresh timestamp
const sessionAdvisoryEl    = document.getElementById('session-advisory');
const sessionAdvisoryMsgEl = document.getElementById('session-advisory-msg');
let _advisoryTurnCount = 0;
let _advisoryDismissKey = null;
const _memoryInjectedInto = {}; // `${topic}@${agent|_}` → topic memory revision sent to the current session
let _agentsCache = null;
let _agentsCachePromise = null;
let _squidHome = '/tmp/squid'; // updated from /health on first loadAgents()
let agentTableSort = { key: 'runtime', dir: 'asc' };
let agentFilterQuery = '';
let _activePollImmediate = null; // fn to trigger an immediate status poll for the active stream

function clearCachedSessionId(topic, agent) {
  const taKey = `${topic}@${agent || '_'}`;
  const sid = _sessionIds[taKey];
  if (sid) {
    const inj = getInjectedInto();
    delete inj[sid];
    setInjectedInto(inj);
    delete _sessionTurnCounts[sid];
  }
  delete _sessionIds[taKey];
  delete _memoryInjectedInto[taKey];
  pendingCartContextByRoute.delete(contextCartRouteKey({ topic, agent, adhoc: false }));
  delete _sessionLookupCache[taKey];
  if (agent) delete _sessionLookupCache[`${topic}@${agent}`];
  if (agent) delete _sessionTurnCountsByRoute[`${topic}@${agent}`];
  delete _memorySelectionOverrides[_memoryOverrideKey(topic, agent, false)];
}

function _setKnownSessionTurnCount(topic, agent, count, sessionId = null) {
  if (!agent || count == null) return false;
  const n = parseInt(count, 10) || 0;
  const routeKey = `${topic}@${agent}`;
  if (sessionId) {
    const sessionCount = _sessionTurnCounts[sessionId];
    if (sessionCount == null || n >= sessionCount) _sessionTurnCounts[sessionId] = n;
    // Historical/global transcript rows may belong to an older session for
    // this route. Keep their per-session metadata without changing the
    // composer count until the route is authoritatively bound to that SID.
    if ((_sessionIds[routeKey] || null) !== sessionId) return true;
  }
  const currentCount = _sessionTurnCountsByRoute[routeKey];
  if (sessionId && sessionId === (_sessionIds[routeKey] || null) && currentCount != null && n < currentCount) return false;
  _sessionTurnCountsByRoute[routeKey] = n;
  return true;
}

// ── topic chip ────────────────────────────────────────────────────────────────

const topicChipEl = document.getElementById('topic-chip');
const chipRow = document.getElementById('chip-row');
const chipFilterBtn = document.getElementById('chip-filter-btn');
const chipSearchBtn = document.getElementById('chip-search-btn');
const chipClearBtn = document.getElementById('chip-clear-btn');
const chipStashBtn = document.getElementById('chip-stash-btn');
let stickyChip = null; // { topic, agent, adhoc, chainTarget?, chainTargetFresh?, route? } | null
let editingExpandedSlug = false;
let originalExpandedRoute = null;
let expandedSlugEditToken = 0;
let composerActionTitleSeq = 0;
let lastCommittedComposerScope = null;
const TOPIC_SLUG_SRC = '[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)*';
const TOPIC_SLUG_PARTIAL_SRC = '[A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]*)*';
const AGENT_SLUG_SRC = '\\w+';
const AGENT_SLUG_PARTIAL_SRC = '\\w*';

function _chainRouteText(topic, originAgent, targetAgent, targetFresh = false, originFresh = false, operator = '>', targetTopic = null) {
  const targetPrefix = targetTopic && targetTopic !== topic ? `#${targetTopic}` : '';
  return `#${topic}@${originAgent}${originFresh ? '!' : ''}${operator}${targetPrefix}@${targetAgent}${targetFresh ? '!' : ''}`;
}

function _parseSquidFlow(route) {
  const text = String(route || '').trim().replace(/\s+/g, '');
  if (!text || !window.SquidFlow || typeof window.SquidFlow.parse !== 'function') return null;
  const result = window.SquidFlow.parse(text);
  return result && result.ok ? result : null;
}

function _isLiveFlowChain(result) {
  if (!result || !Array.isArray(result.branches) || !result.branches.length) return false;
  return result.branches.every(branch => {
    const steps = branch.steps || [];
    if (steps.length !== 2) return false;
    const origin = steps[0];
    const next = steps[1];
    if (origin.kind !== 'atom' && origin.kind !== 'join') return false;
    if (next.kind === 'roundtrip') return next.rounds >= 1;
    // 'oneway' isn't a separate op.type — '>'/'=>' are the count=1/wait=null
    // case of 'scheduled' (see ADR-0032, "Edge types").
    return next.kind === 'atom' && next.via && next.via.type === 'scheduled' && !next.via.unbounded && next.via.count >= 1;
  });
}

function parseRouteChain(route) {
  const result = _parseSquidFlow(route);
  if (!result || !_isLiveFlowChain(result)) return null;
  const firstBranch = result.branches[0];
  const originStep = firstBranch.steps[0];
  const nextStep = firstBranch.steps[1];
  const origins = originStep.kind === 'join'
    ? originStep.atoms
    : result.branches.map(b => b.steps[0].atom);
  // A round-trip step's target is always an array (its own joined group for
  // a target-side join, or a single-atom array otherwise) — flatten same as
  // origin-side join already does via originStep.atoms above.
  const targets = result.branches.flatMap(b => {
    const step = b.steps[1];
    return step.kind === 'roundtrip' ? step.target : [step.atom];
  });
  const origin = origins[0];
  const target = targets[0];
  let operator = '>';
  let rounds = 0;
  if (nextStep.kind === 'roundtrip') {
    rounds = nextStep.rounds || 1;
    operator = rounds === 1 && !nextStep.wait ? '<>' : `<${rounds}${nextStep.wait ? ':' + nextStep.wait : ''}>`;
  } else if (nextStep.via?.type === 'scheduled') {
    // Shortest spelling for the (count, wait) pair — '>' when both are
    // default, mirroring roundtrip's '<>' preference over '<1>' above.
    const { count, wait } = nextStep.via;
    operator = count === 1 && !wait ? '>' : `=${count === 1 ? '' : count}${wait ? ':' + wait : ''}>`;
  }
  const routeText = result.key || String(route || '').trim().replace(/\s+/g, '');
  // Deliberately raw counts, not deduped by resolved value: a rolling-anchor
  // bare atom (e.g. `#t@a!,@a!`) can resolve to the exact same
  // (topic, agent, fresh) as its sibling while still being two independent
  // dispatches (two separate turns/sessions) — the send path fans out on
  // origins.length/targets.length (see the flowOrigins.length > 1 check),
  // so the chip must call it "multi" on the same basis or the two disagree.
  return {
    topic: origin.topic,
    origin: origin.agent,
    originFresh: !!origin.fresh,
    operator,
    rounds,
    targetTopic: target.topic,
    target: target.agent,
    targetFresh: !!target.fresh,
    origins,
    targets,
    join: originStep.kind === 'join',
    targetJoin: nextStep.kind === 'roundtrip' && !!nextStep.join,
    fanout: targets.length > 1,
    multiOrigin: origins.length > 1,
    complex: originStep.kind === 'join' || targets.length > 1 || origins.length > 1 || /^=\d/.test(operator) || rounds > 1 || operator.includes(':'),
    route: routeText,
  };
}

// Origin Broadcast (ADR-0032): a bare, comma-separated origin list with no
// operator. Each listed origin receives the literal prompt independently —
// no chain envelope, no downstream step. `#topic@a,@b` == sending `#topic@a`
// and `#topic@b` separately, grouped under one flow_run_id for display only.
//
// Atoms may each be a full `#topic@agent`, a bare `@agent`, or a bare
// `#topic` — whichever half an atom omits is inherited from its nearest
// fully-explicit ancestor, not a single anchor fixed for the whole list: the
// first fully-explicit atom seeds the root, but every later atom that is
// itself fully explicit supersedes it for everything after (see ADR-0032,
// "Within an origin list...").
//
// Stored/displayed in *reduced* form, not fully-explicit: greedy max-coverage
// dominating-set grouping, ported from ui/flow-lang.js's minimalGroupedText
// (see ADR-0032, "Canonical Key (Storage/Dedup Identity)"). Repeatedly pick
// whichever remaining agent would "cover" the most other remaining ones (two
// atoms cover each other if they share a topic or an agent); that atom
// anchors a run, written in full, and every atom it covers joins the run,
// each dropping whichever one field it shares with the anchor. This beats a
// single fixed sort axis (e.g. topic-only) whenever agents repeat more than
// topics do, or vice versa, and can mix which field drops within one run —
// something a single-axis sort can never do. Ties break on ascending
// (topic, agent) so the result is a pure function of the resolved agent set,
// same set in, same text out — this doesn't reorder the *dispatch*, only the
// stored/displayed route text (each independent /chat send still goes out in
// `agents`' original order).
function _broadcastRouteText(agents) {
  let remaining = agents.slice();
  const runs = [];
  while (remaining.length) {
    let anchor = null;
    let anchorCover = null;
    for (const cand of remaining) {
      const cover = remaining.filter(a => a.topic === cand.topic || a.agent === cand.agent);
      const better = !anchor || cover.length > anchorCover.length ||
        (cover.length === anchorCover.length &&
          (cand.topic < anchor.topic ||
            (cand.topic === anchor.topic && cand.agent < anchor.agent)));
      if (better) { anchor = cand; anchorCover = cover; }
    }
    runs.push({ anchor, members: anchorCover });
    const covered = new Set(anchorCover);
    remaining = remaining.filter(a => !covered.has(a));
  }
  runs.sort((r1, r2) =>
    r1.anchor.topic < r2.anchor.topic ? -1 : r1.anchor.topic > r2.anchor.topic ? 1
      : r1.anchor.agent < r2.anchor.agent ? -1 : r1.anchor.agent > r2.anchor.agent ? 1 : 0);
  const parts = [];
  for (const run of runs) {
    const a0 = run.anchor;
    parts.push(`#${a0.topic}@${a0.agent}${a0.fresh ? '!' : ''}`);
    for (const a of run.members) {
      if (a === a0) continue;
      const fresh = a.fresh ? '!' : '';
      parts.push(a.topic === a0.topic ? `@${a.agent}${fresh}` : `#${a.topic}${fresh}`);
    }
  }
  return parts.join(',');
}

const _BROADCAST_ATOM_RE = new RegExp(`^(?:#(${TOPIC_SLUG_SRC}))?(?:@(${AGENT_SLUG_SRC}))?(!?)$`);
// Loose detector for "does this text look like a broadcast route" — the
// first atom must be a full #topic@agent, later atoms may each drop either
// half (or both stay, or a bare topic switch, etc.); parseOriginBroadcast
// does the real validation. Shared so every call site that needs to peel a
// broadcast route off the front of raw composer text stays in sync.
const _BROADCAST_ROUTE_DETECT_SRC = `#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:,(?:#${TOPIC_SLUG_SRC})?(?:@${AGENT_SLUG_SRC})?!?)+`;

// Core rolling-anchor resolver, shared by parseOriginBroadcast (full-route
// validation) and the composer autocomplete (which wants the same walk over
// however many atoms are typed so far, even just one, to know what an
// about-to-be-typed trailing atom would currently inherit).
function _resolveBroadcastAtoms(rawAtoms) {
  const parsedAtoms = [];
  for (const raw of rawAtoms) {
    const m = raw.match(_BROADCAST_ATOM_RE);
    if (!m || (!m[1] && !m[2])) return null; // each atom needs at least a topic or an agent
    parsedAtoms.push({ topic: m[1] ? m[1].toLowerCase() : null, agent: m[2] || null, fresh: !!m[3] });
  }
  const firstExplicit = parsedAtoms.find(a => a.topic && a.agent);
  if (!firstExplicit) return null; // at least one atom must be a full #topic@agent

  let root = { topic: firstExplicit.topic, agent: firstExplicit.agent };
  return parsedAtoms.map(a => {
    if (a.topic && a.agent) root = { topic: a.topic, agent: a.agent }; // supersedes root from here on
    return { topic: a.topic || root.topic, agent: a.agent || root.agent, fresh: a.fresh };
  });
}

function parseOriginBroadcast(route) {
  const text = String(route || '').trim();
  if (!text.startsWith('#')) return null;
  if (_parseSquidFlow(text)?.branches?.some(b => (b.steps || []).length > 1)) return null;
  const rawAtoms = text.split(',');
  if (rawAtoms.length < 2) return null;
  const agents = _resolveBroadcastAtoms(rawAtoms);
  if (!agents) return null;
  return { topic: agents[0].topic, agents, route: _broadcastRouteText(agents) };
}

function setTopicChip(topic, agent, adhoc = false, lookback = 0, opts = {}) {
  editingExpandedSlug = false;
  expandedSlugEditToken++;
  const chainTarget = opts.chainTarget || null;
  const chainTargetFresh = !!opts.chainTargetFresh;
  const chainOperator = opts.chainOperator || '>';
  const chainRounds = opts.chainRounds || (chainOperator === '<>' ? 1 : 0);
  const chainTargetTopic = opts.chainTargetTopic || null;
  const broadcastAgents = opts.broadcastAgents || null;
  const flowOrigins = opts.flowOrigins || null;
  const loop = parseLoopRoute(opts.loopRoute);
  const suppressTurnCount = !!opts.suppressTurnCount || !!loop;
  const route = broadcastAgents
    ? (opts.route || _broadcastRouteText(broadcastAgents))
    : (chainTarget && agent
      ? (opts.route || _chainRouteText(topic, agent, chainTarget, chainTargetFresh, adhoc, chainOperator, chainTargetTopic))
      : null);
  const parsedRoute = route ? parseRouteChain(route) : null;
  stickyChip = {
    topic, agent, adhoc, lookback, suppressTurnCount,
    ...(loop ? { loopRoute: loop.loopRoute } : {}),
    ...(route
      ? (broadcastAgents ? { route, broadcastAgents } : { route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, flowOrigins })
      : {}),
  };
  _advisoryTurnCount = 0;
  // Don't persist a sessioned default chip — #default is adhoc-first; session there is ephemeral
  if (opts.persist !== false && (topic !== 'default' || adhoc)) {
    const { suppressTurnCount: _omit, ...storedChip } = stickyChip;
    localStorage.setItem('squid_sticky_chip', JSON.stringify(storedChip));
  }

  topicChipEl.innerHTML = '';
  topicChipEl.classList.toggle('route-chain', !!route && !broadcastAgents);
  topicChipEl.classList.toggle('origin-broadcast', !!broadcastAgents);
  if (!broadcastAgents && !(route && parsedRoute?.complex)) {
    const tSpan = document.createElement('span');
    tSpan.className = 'chip-topic';
    tSpan.textContent = '#' + topic;
    topicChipEl.appendChild(tSpan);
  }
  if (broadcastAgents) {
    // Origin Broadcast (ADR-0032): N independent origins, no chain envelope —
    // just a comma-joined origin list, no arrow, no single "agent" identity,
    // and (unlike a single-topic broadcast) no single "topic" identity
    // either — each origin shows its own #topic when it differs from the
    // one before it, and its own @agent when it differs from the one before
    // it (rolling-anchor resolution already filled in every origin's
    // topic/agent, this just avoids repeating an unchanged field — matching
    // the literal typed shorthand, e.g. `#t1@echo,#t2` stays that way
    // instead of spelling out as `#t1@echo,#t2@echo`).
    let lastTopic = null;
    let lastAgent = null;
    broadcastAgents.forEach((a, i) => {
      if (i > 0) {
        const sepSpan = document.createElement('span');
        sepSpan.className = 'chip-broadcast-sep';
        sepSpan.textContent = ',';
        topicChipEl.appendChild(sepSpan);
      }
      const topicChanged = a.topic !== lastTopic;
      if (topicChanged) {
        const tSpan2 = document.createElement('span');
        tSpan2.className = 'chip-topic';
        tSpan2.textContent = '#' + a.topic;
        topicChipEl.appendChild(tSpan2);
        lastTopic = a.topic;
      }
      // Drop @agent only when the #topic just rendered already identifies
      // this atom — if neither field changed (e.g. a repeated `!` for
      // freshness), the agent must still render or the atom is left with no
      // identifying token at all (see _broadcastRouteText/minimalGroupedText,
      // which never drop both fields for the same reason).
      if (a.agent !== lastAgent || !topicChanged) {
        const aSpan = document.createElement('span');
        aSpan.className = 'chip-agent chip-broadcast-agent';
        aSpan.textContent = '@' + a.agent;
        setAgentSlugColor(aSpan, a.agent);
        topicChipEl.appendChild(aSpan);
        lastAgent = a.agent;
      }
      if (a.fresh) {
        const freshSpan = document.createElement('span');
        freshSpan.className = 'chip-adhoc';
        freshSpan.textContent = '!';
        setAgentSlugColor(freshSpan, a.agent);
        topicChipEl.appendChild(freshSpan);
      }
    });
  } else if (route && parsedRoute?.complex) {
    appendColoredRouteTokens(topicChipEl, route);
  } else {
    if (agent) {
      const aSpan = document.createElement('span');
      aSpan.className = 'chip-agent';
      aSpan.textContent = '@' + agent;
      setAgentSlugColor(aSpan, agent);
      topicChipEl.appendChild(aSpan);
    }
    if (route) {
      if (adhoc) {
        const originFreshSpan = document.createElement('span');
        originFreshSpan.className = 'chip-adhoc chip-chain-origin-fresh';
        originFreshSpan.textContent = '!';
        if (agent) setAgentSlugColor(originFreshSpan, agent);
        topicChipEl.appendChild(originFreshSpan);
      }
      const arrowSpan = document.createElement('span');
      arrowSpan.className = 'chip-route-arrow';
      arrowSpan.textContent = chainOperator;
      topicChipEl.appendChild(arrowSpan);
      if (chainTargetTopic && chainTargetTopic !== topic) {
        const targetTopicSpan = document.createElement('span');
        targetTopicSpan.className = 'chip-topic chip-chain-target-topic';
        targetTopicSpan.textContent = '#' + chainTargetTopic;
        topicChipEl.appendChild(targetTopicSpan);
      }
      const targetSpan = document.createElement('span');
      targetSpan.className = 'chip-agent chip-chain-target';
      targetSpan.textContent = '@' + chainTarget;
      setAgentSlugColor(targetSpan, chainTarget);
      topicChipEl.appendChild(targetSpan);
      if (chainTargetFresh) {
        const freshSpan = document.createElement('span');
        freshSpan.className = 'chip-adhoc chip-chain-fresh';
        freshSpan.textContent = '!';
        setAgentSlugColor(freshSpan, chainTarget);
        topicChipEl.appendChild(freshSpan);
      }
    } else if (adhoc) {
      const adSpan = document.createElement('span');
      adSpan.className = 'chip-adhoc';
      adSpan.textContent = lookback > 0 ? `!${lookback}` : '!';
      if (agent) setAgentSlugColor(adSpan, agent);
      topicChipEl.appendChild(adSpan);
    } else if (!suppressTurnCount) {
      clearTimeout(_chipTurnCountTimer);
      _chipTurnCountTimer = null;
      const count = _knownSessionTurnCount(topic, agent);
      if (count != null) {
        _renderChipTurnCount(count, { allowZero: true });
      } else {
        _scheduleChipTurnCountUpdate(topic, agent);
      }
      refreshComposerSessionCount(topic, agent);
    } else {
      clearTimeout(_chipTurnCountTimer);
      _chipTurnCountTimer = null;
      _renderChipTurnCount(0);
    }
  }
  if (loop) {
    const suffix = document.createElement('span');
    suffix.className = 'chip-adhoc';
    suffix.textContent = `*${loop.loopPasses}`;
    topicChipEl.appendChild(suffix);
  }
  topicChipEl.classList.add('visible');
  topicChipEl.classList.remove('needs-agent');
  chipRow.hidden = false;
  if (route && !broadcastAgents) {
    refreshRouteTurnCounts(route, { force: true });
  }
  input.placeholder = 'message…';
  updateRouteHistoryFilter(stickyChip, opts.followHistoryFilter !== false);
  updateComposerActionTitles();
  updateActiveQuotaGauge();
  clearAttachmentsForTreeSwitch(topic);
  refreshContextIndicators({ force: true });
  evaluateAdvisory();
}

function clearTopicChip() {
  stickyChip = null;
  localStorage.removeItem('squid_sticky_chip');
  topicChipEl.classList.remove('visible', 'needs-agent', 'route-chain', 'origin-broadcast');
  input.placeholder = '#topic or #topic@agent message…';
  updateComposerActionTitles();
  updateActiveQuotaGauge();
  _lastContextIndicatorKey = '';
  hideAdvisory();
}

function _renderChipTurnCount(count, opts = {}) {
  let tcSpan = topicChipEl.querySelector('.chip-turn-count');
  if (stickyChip?.suppressTurnCount || stickyChip?.route) count = 0;
  if (count < 0 || (count === 0 && !opts.allowZero)) { tcSpan?.remove(); return; }
  if (!tcSpan) {
    tcSpan = document.createElement('span');
    tcSpan.className = 'chip-turn-count';
    topicChipEl.appendChild(tcSpan);
  }
  tcSpan.textContent = `·${count}t`;
  tcSpan.classList.toggle('mid', count > 10 && count <= 20);
  tcSpan.classList.toggle('high', count > 20);
}

function _updateChipTurnCount(topic, agent, sessionId, count) {
  const accepted = _setKnownSessionTurnCount(topic, agent, count, sessionId);
  if (!accepted || sessionId && (_sessionIds[`${topic}@${agent}`] || null) !== sessionId) return;
  if (!stickyChip || stickyChip.adhoc || stickyChip.suppressTurnCount || stickyChip.route || stickyChip.topic !== topic || (stickyChip.agent || null) !== (agent || null)) return;
  _renderChipTurnCount(_knownSessionTurnCount(topic, agent) ?? count, { allowZero: true });
}

let _chipTurnCountTimer = null;

function _scheduleChipTurnCountUpdate(topic, agent) {
  clearTimeout(_chipTurnCountTimer);
  _chipTurnCountTimer = setTimeout(() => {
    _chipTurnCountTimer = null;
    if (!stickyChip || stickyChip.adhoc || stickyChip.suppressTurnCount || stickyChip.route || stickyChip.topic !== topic || (stickyChip.agent || null) !== (agent || null)) return;
    const count = _knownSessionTurnCount(topic, agent);
    if (count != null) _renderChipTurnCount(count, { allowZero: true });
  }, 700);
}

function _knownSessionTurnCount(topic, agent) {
  if (!agent) return null;
  const routeKey = `${topic}@${agent}`;
  if (Object.prototype.hasOwnProperty.call(_sessionTurnCountsByRoute, routeKey)) return _sessionTurnCountsByRoute[routeKey] || 0;
  const sid = _sessionIds[routeKey];
  if (!sid || !Object.prototype.hasOwnProperty.call(_sessionTurnCounts, sid)) return null;
  return _sessionTurnCounts[sid] || 0;
}

function _sessionTurnCountForRouteStep(topic, agent, fresh = false) {
  if (!agent || fresh) return null;
  return _knownSessionTurnCount(topic, agent);
}

function _routeChainTurnCounts(topic, originAgent, originFresh, targetAgent, targetFresh, targetTopic) {
  return {
    origin: _sessionTurnCountForRouteStep(topic, originAgent, originFresh),
    target: _sessionTurnCountForRouteStep(targetTopic || topic, targetAgent, targetFresh),
  };
}

function _routePersistentSessionTargets(route) {
  const chain = parseRouteChain(route);
  // Broadcast routes (`@a,@b`) have no chain operator, so parseRouteChain
  // always returns null for them — fall back to the broadcast parser instead
  // of reporting zero persistent targets for every broadcast /clear.
  const steps = chain
    ? [...(chain.origins || []), ...(chain.targets || [])]
    : (parseOriginBroadcast(route)?.agents || []);
  const seen = new Set();
  const targets = [];
  steps.forEach(step => {
    if (!step?.topic || !step?.agent || step.fresh) return;
    const key = `${step.topic}@${step.agent}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ topic: step.topic, agent: step.agent });
  });
  return targets;
}

function expandTopicChip() {
  if (!stickyChip) return;
  const prompt = input.value;
  const lookback = stickyChip.lookback;
  let tag = stickyChip.loopRoute || stickyChip.route || `#${stickyChip.topic}`;
  if (!stickyChip.loopRoute && !stickyChip.route) {
    if (stickyChip.agent) tag += `@${stickyChip.agent}`;
    if (stickyChip.adhoc) tag += `!${stickyChip.lookback || ''}`;
  }
  clearTopicChip();
  editingExpandedSlug = true;
  originalExpandedRoute = { tag, lookback };
  expandedSlugEditToken++;
  input.value = prompt ? `${tag} ${prompt}` : tag;
  input.setSelectionRange(tag.length, tag.length);
  handleComposerInput(() => openRouteHistoryAutocomplete(null, tag, lookback));
  input.focus();
}

topicChipEl.addEventListener('click', expandTopicChip);

function routeScopeText(route) {
  if (route?.route) return route.route;
  const topic = route?.topic || 'default';
  let scope = `#${topic}`;
  if (route?.agent) {
    scope += `@${route.agent}`;
    if (route.adhoc) scope += '!';
  }
  return scope;
}

function canonicalFlowRoute(route) {
  const text = String(route || '').trim().replace(/\s+/g, '');
  if (!text) return '';
  const parsed = _parseSquidFlow(text);
  if (parsed?.key) return parsed.key;
  // Fallback for legacy/non-flow strings.
  return text.split(',').filter(Boolean).join(',');
}

function searchScopeText(state) {
  if (!state) return '';
  if (state.flow_route) return state.flow_route;
  let scope = '';
  if (state.explicitAll) scope = '#all';
  else if (state.topic) scope = `#${state.topic}${state.topicSubtree ? '*' : ''}`;
  if (state.agent) {
    scope += `@${state.agent}`;
    if (state.adhoc === true) scope += '!';
    else if (state.adhoc === null) scope += '*';
  }
  return scope;
}

function activeHistoryFilterScope() {
  return (historyFilter.flow_route || historyFilter.topic || historyFilter.agent) ? searchScopeText(historyFilter) : '';
}

async function resolveEffectiveComposerRoute() {
  if (input.value.trimStart().startsWith('#')) {
    const parsed = parseInput(input.value);
    return {
      topic: parsed.topic || 'default',
      agent: parsed.agent || null,
      adhoc: !!parsed.adhoc,
      lookback: parsed.lookback || 0,
      ...(parsed.route ? {
        route: parsed.route,
        chainTarget: parsed.chainTarget,
        chainTargetFresh: parsed.chainTargetFresh,
        chainOperator: parsed.chainOperator || '>',
        chainRounds: parsed.chainRounds || 0,
        chainTargetTopic: parsed.chainTargetTopic,
      } : {}),
    };
  }
  if (stickyChip) return { ...stickyChip };

  let topic = 'default';
  let agent = null;
  let adhoc = true;
  try {
    const topics = await _acTopics();
    const defaultTopic = topics.find(t => t.name === 'default');
    if (defaultTopic?.agent) {
      agent = defaultTopic.agent;
      adhoc = !!defaultTopic.sticky_adhoc;
    }
  } catch { /* ignore */ }
  if (!agent) {
    try {
      const agents = await _acAgents();
      if (agents[0]?.name) agent = agents[0].name;
    } catch { /* ignore */ }
  }
  return { topic, agent, adhoc, lookback: 0 };
}

async function updateComposerActionTitles() {
  const seq = ++composerActionTitleSeq;
  const route = await resolveEffectiveComposerRoute();
  if (seq !== composerActionTitleSeq) return;
  const scope = routeScopeText(route);
  chipFilterBtn.title = `filter topic: /f ${scope}`;
  chipSearchBtn.title = `search: /s ${scope} kw1 kw2…`;
  chipClearBtn.title = 'clear context: /clear';
  chipStashBtn.title = `Stash prompt for autocomplete (${scope})`;
}

chipFilterBtn.addEventListener('click', async e => {
  e.stopPropagation();
  if (acOpen) hideAutocomplete();
  const active = historyFilter;
  if (active?.flow_route || active?.topic || active?.agent) {
    clearFilter();
    syncHistoryPanel();
    return;
  }
  const route = await resolveEffectiveComposerRoute();
  if (route.route) filterByFlowRoute(route.route, route);
  else if (route.agent) filterByAgent(route.topic, route.agent, route.adhoc, route.lookback || 0);
  else filterByTopic(route.topic);
});

function openHistoryPanel(suppressFocus = false) {
  const keywords = document.getElementById('search-bar-keywords');
  if (!suppressFocus && acOpen) {
    hideAutocomplete();
    if (searchPanelOpen) {
      keywords.focus();
      return;
    }
  }
  searchPanelOpen = true;
  if (!searchState?.explicitAll || !searchScopeContext) searchScopeContext = { ...historyFilter };
  closeSearchScopes();
  document.getElementById('search-bar-scope').value = searchScopeText(historyFilter) || '#all';
  keywords.value = searchActive ? searchState.keywords : '';
  setSearchOperator(searchState?.operator);
  updateHistoryToggleButtons();
  document.getElementById('search-bar').classList.add('active');
  updateSearchButton();
  if (!suppressFocus) keywords.focus();
}

function syncHistoryPanel() {
  if (searchActive || hasHistoryFilterScope() || hasResponseOnlyFilter()) openHistoryPanel(true);
  else closeHistoryPanel();
}

function closeHistoryPanel() {
  searchPanelOpen = false;
  closeSearchScopes();
  document.getElementById('search-bar').classList.remove('active');
  updateSearchButton();
}

chipSearchBtn.addEventListener('click', e => {
  e.stopPropagation();
  if (acOpen) openHistoryPanel();
  else if (searchActive) {
    clearSearch();
    syncHistoryPanel();
  }
  else if (searchPanelOpen) closeHistoryPanel();
  else openHistoryPanel();
});

chipClearBtn.addEventListener('click', e => {
  e.stopPropagation();
  stashComposerAndEdit('/clear');
});

chipStashBtn.addEventListener('click', async e => {
  e.stopPropagation();
  const text = input.value;
  const parsed = parseInput(text);
  const message = parsed.message.trim();
  if (!message) {
    renderPromptStash();
    input.focus();
    return;
  }
  const route = await resolveEffectiveComposerRoute();
  const entry = route.route ? `${route.route} ${message}` : formatPromptHistoryEntry(route.topic, route.agent, route.adhoc, route.lookback || 0, message);
  recordPrompt(entry, { shareStash: true });
  input.value = '';
  saveComposerDraft();
  resizeComposer();
  renderPromptStash();
  input.focus();
});

function parseLoopRoute(route) {
  const match = String(route || '').match(/^(#[^\s*><=,+]+)\*(\d+)$/);
  if (!match) return null;
  const target = match[1].match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(?:!(\\d*))?$`));
  const count = Number(match[2]);
  if (!target || count < 1 || count > 31) return null;
  const lookback = Math.min(Number(target[3] || 0), 20);
  return {
    topic: target[1].toLowerCase(), agent: target[2] || null, adhoc: target[3] !== undefined,
    lookback, loopPasses: count,
    loopRoute: `#${target[1].toLowerCase()}${target[2] ? '@' + target[2] : ''}${target[3] !== undefined ? '!' + (lookback || '') : ''}*${count}`,
  };
}

function parseInput(text) {
  const loopInput = String(text || '').trimStart().match(/^(#[^\s*]*\*\S*)(?:\s+([\s\S]*))?$/);
  if (loopInput) {
    const loop = parseLoopRoute(loopInput[1]);
    const message = (loopInput[2] || '').trim();
    if (!loop || message.startsWith('!')) {
      return {
        ...(loop || { topic: 'default', agent: null, adhoc: false, lookback: 0 }),
        message,
        loopError: 'Use #topic@agent!5*5 followed by a prompt. Loops take 1–31 passes.',
      };
    }
    return { ...loop, message };
  }
  if (stickyChip) {
    const explicit = String(text || '').trimStart();
    if (explicit.startsWith('#')) {
      const activeChip = stickyChip;
      stickyChip = null;
      try {
        const parsed = parseInput(text);
        if (parseCommand(parsed.message)) return parsed;
      } finally {
        stickyChip = activeChip;
      }
    }
    const loop = parseLoopRoute(stickyChip.loopRoute);
    if (loop) {
      const message = text.trim();
      return { ...loop, message, ...(message.startsWith('!') ? { loopError: 'Loops require an agent prompt.' } : {}) };
    }
    const adhoc = !!stickyChip.adhoc;
    return {
      topic: stickyChip.topic,
      agent: stickyChip.agent,
      adhoc,
      lookback: stickyChip.lookback || 0,
      ...(stickyChip.route ? {
        route: stickyChip.route,
        chainTarget: stickyChip.chainTarget,
        chainTargetFresh: stickyChip.chainTargetFresh,
        chainOperator: stickyChip.chainOperator || '>',
        chainRounds: stickyChip.chainRounds || 0,
        chainTargetTopic: stickyChip.chainTargetTopic || null,
        broadcastAgents: stickyChip.broadcastAgents || null,
        flowOrigins: stickyChip.flowOrigins || null,
      } : {}),
      message: text.trim() || text,
    };
  }
  const broadcastWithMessage = text.match(new RegExp(`^(${_BROADCAST_ROUTE_DETECT_SRC})(?:\\s+([\\s\\S]*))?$`));
  const parsedBroadcastWithMessage = broadcastWithMessage ? parseOriginBroadcast(broadcastWithMessage[1]) : null;
  if (parsedBroadcastWithMessage && broadcastWithMessage[2] && broadcastWithMessage[2].trim()) {
    return {
      topic: parsedBroadcastWithMessage.topic,
      agent: null,
      adhoc: false,
      lookback: 0,
      route: broadcastWithMessage[1],
      broadcastAgents: parsedBroadcastWithMessage.agents,
      message: broadcastWithMessage[2].trim(),
    };
  }
  const routeTokenWithMessage = text.match(/^(\S+)\s+([\s\S]*)$/);
  const parsedChainWithMessage = routeTokenWithMessage ? parseRouteChain(routeTokenWithMessage[1]) : null;
  if (parsedChainWithMessage && routeTokenWithMessage[2].trim()) {
    return {
      topic: parsedChainWithMessage.topic,
      agent: parsedChainWithMessage.origin,
      adhoc: parsedChainWithMessage.originFresh,
      lookback: 0,
      // Preserve the literal typed token here, not parsedChainWithMessage.route
      // (the canonicalized/reduced spelling) — canonicalization is for
      // backend storage/dedup (flow_route), not for what the composer/chip
      // and prompt-history recall should echo back to the user.
      route: routeTokenWithMessage[1],
      chainTarget: parsedChainWithMessage.target,
      chainTargetFresh: parsedChainWithMessage.targetFresh,
      chainOperator: parsedChainWithMessage.operator,
      chainRounds: parsedChainWithMessage.rounds,
      chainTargetTopic: parsedChainWithMessage.targetTopic,
      flowOrigins: parsedChainWithMessage.origins,
      message: routeTokenWithMessage[2].trim(),
    };
  }
  // adhoc: #topic!N or #topic@agent!N (N optional, defaults to 0 = no lookback)
  const ma = text.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?!(\\d*)\\s+([\\s\\S]*)$`));
  if (ma && ma[4].trim()) {
    return { topic: ma[1].toLowerCase(), agent: ma[2] || null, adhoc: true, lookback: ma[3] ? Math.min(parseInt(ma[3]), 20) : 0, message: ma[4].trim() };
  }
  // session: #topic or #topic@agent
  const ms = text.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?\\s+([\\s\\S]*)$`));
  if (ms && ms[3].trim()) {
    return { topic: ms[1].toLowerCase(), agent: ms[2] || null, adhoc: false, lookback: 0, message: ms[3].trim() };
  }
  // bare topic switch: #topic, #topic@agent, #topic!N, or #topic@agent!N with no message
  // switches chip only.
  const parsedChainBare = parseRouteChain(text.trim());
  if (parsedChainBare) {
    return {
      topic: parsedChainBare.topic,
      agent: parsedChainBare.origin,
      adhoc: parsedChainBare.originFresh,
      lookback: 0,
      route: text.trim(),
      chainTarget: parsedChainBare.target,
      chainTargetFresh: parsedChainBare.targetFresh,
      chainOperator: parsedChainBare.operator,
      chainRounds: parsedChainBare.rounds,
      chainTargetTopic: parsedChainBare.targetTopic,
      flowOrigins: parsedChainBare.origins,
      message: '',
    };
  }
  const parsedBroadcastBare = parseOriginBroadcast(text.trim());
  if (parsedBroadcastBare) {
    return {
      topic: parsedBroadcastBare.topic,
      agent: null,
      adhoc: false,
      lookback: 0,
      route: text.trim(),
      broadcastAgents: parsedBroadcastBare.agents,
      message: '',
    };
  }
  const mb = text.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(?:!(\\d*))?$`));
  if (mb) {
    return {
      topic: mb[1].toLowerCase(),
      agent: mb[2] || null,
      adhoc: mb[3] !== undefined,
      lookback: mb[3] ? Math.min(parseInt(mb[3]), 20) : 0,
      message: '',
    };
  }
  return { topic: 'default', agent: null, adhoc: true, lookback: 0, message: text };
}

// ── topic tag helper (colored, clickable) ──────────────────────────────────────

function makeTopicTag(topic, agent, { clickable = false, adhoc = false, lookback = 0, backend = null } = {}) {
  const wrap = document.createElement('span');
  wrap.className = 'topic-tag' + (clickable ? ' clickable' : '');

  const tSpan = document.createElement('span');
  tSpan.className = 'tag-topic';
  tSpan.textContent = '#' + topic;
  wrap.appendChild(tSpan);

  if (agent) {
    const aSpan = document.createElement('span');
    aSpan.className = 'tag-agent';
    aSpan.textContent = '@' + agent;
    setAgentSlugColor(aSpan, agent, backend);
    wrap.appendChild(aSpan);
  }

  if (adhoc) {
    const adSpan = document.createElement('span');
    adSpan.className = 'tag-adhoc';
    adSpan.textContent = '!' + (lookback > 0 ? lookback : '');
    if (agent) setAgentSlugColor(adSpan, agent, backend);
    wrap.appendChild(adSpan);
  }

  if (clickable) {
    wrap.addEventListener('click', (e) => {
      e.stopPropagation();
      if (
        !stickyChip ||
        stickyChip.topic !== topic ||
        stickyChip.agent !== (agent || null) ||
        !!stickyChip.adhoc !== !!adhoc ||
        (stickyChip.lookback || 0) !== (lookback || 0)
      ) {
        setTopicChip(topic, agent || null, adhoc, lookback);
      }
    });
  }

  return wrap;
}

// Origin Broadcast (ADR-0032), live display only: the shared user bubble has
// no single agent identity (it's the one literal prompt sent to N targets),
// so instead of makeTopicTag's single #topic@agent it shows the full comma
// route — #topic@a,@b — matching what the composer chip already renders for
// the same broadcast. This is never persisted; after a refresh each target's
// own history row shows only its own #topic@agent, same as any other turn.
function makeBroadcastRouteTag(broadcastAgents) {
  const wrap = document.createElement('span');
  wrap.className = 'topic-tag';
  let lastTopic = null;
  broadcastAgents.forEach((a, i) => {
    if (i > 0) {
      const sepSpan = document.createElement('span');
      sepSpan.className = 'tag-broadcast-sep';
      sepSpan.textContent = ',';
      wrap.appendChild(sepSpan);
    }
    if (a.topic !== lastTopic) {
      const tSpan = document.createElement('span');
      tSpan.className = 'tag-topic';
      tSpan.textContent = '#' + a.topic;
      wrap.appendChild(tSpan);
      lastTopic = a.topic;
    }
    const aSpan = document.createElement('span');
    aSpan.className = 'tag-agent';
    aSpan.textContent = '@' + a.agent;
    setAgentSlugColor(aSpan, a.agent);
    wrap.appendChild(aSpan);
    if (a.fresh) {
      const freshSpan = document.createElement('span');
      freshSpan.className = 'tag-adhoc';
      freshSpan.textContent = '!';
      setAgentSlugColor(freshSpan, a.agent);
      wrap.appendChild(freshSpan);
    }
  });
  return wrap;
}

function makeFlowRouteTag(route) {
  const wrap = document.createElement('span');
  wrap.className = 'topic-tag';
  appendColoredRouteTokens(wrap, route, {
    topicClass: 'tag-topic',
    agentClass: 'tag-agent',
    freshClass: 'tag-adhoc',
  });
  return wrap;
}

// ── history filter ─────────────────────────────────────────────────────────────

let historyFilter = { topic: null, agent: null, adhoc: null, flow_route: null };
let promptOnlyHistory = false;

function updatePromptOnlyButton() {
  const btn = document.getElementById('chip-prompts-btn');
  if (!btn) return;
  btn.classList.toggle('active', promptOnlyHistory);
  btn.setAttribute('aria-pressed', promptOnlyHistory ? 'true' : 'false');
  btn.title = promptOnlyHistory ? 'show full thread: /prompts' : 'prompts only: /prompts';
}

function updateFilterButton() {
  const isFiltered = hasHistoryFilterScope();
  chipFilterBtn?.classList.toggle('active', isFiltered);
  document.getElementById('search-scope-picker').classList.toggle('active', isFiltered);
  chipFilterBtn?.setAttribute('aria-pressed', isFiltered ? 'true' : 'false');
}

function updateSearchButton() {
  chipSearchBtn?.classList.toggle('active', searchActive);
  document.getElementById('search-bar').classList.toggle('search-filtered', searchActive);
  chipSearchBtn?.setAttribute('aria-pressed', searchActive ? 'true' : 'false');
  chipSearchBtn?.setAttribute('aria-expanded', String(searchPanelOpen && !acEl.classList.contains('open')));
}

function hasHistoryFilterScope() {
  return !!(historyFilter.flow_route || historyFilter.topic || historyFilter.agent);
}

function hasResponseOnlyFilter() {
  return bookmarkOnlyHistory || badOnlyHistory;
}

function persistSearchFilterScope(state) {
  historyFilter = {
    flow_route: state.flow_route || null,
    topic: state.flow_route ? null : (state.topic || null),
    topicSubtree: state.flow_route ? false : !!state.topicSubtree,
    agent: state.flow_route ? null : (state.agent || null),
    adhoc: state.flow_route ? null : (state.adhoc ?? null),
    explicitAll: !!state.explicitAll,
  };
}

function togglePromptOnlyHistory() {
  promptOnlyHistory = !promptOnlyHistory;
  if (promptOnlyHistory && bookmarkOnlyHistory) {
    bookmarkOnlyHistory = false;
    updateBookmarkButton();
  }
  if (promptOnlyHistory && badOnlyHistory) {
    badOnlyHistory = false;
  }
  updatePromptOnlyButton();
  if (searchActive) {
    clearSearch();
  } else {
    reloadHistory(historyFilter);
  }
}

function updateRouteHistoryFilter(route, follow) {
  const previousScope = lastCommittedComposerScope;
  const flowRoute = route.route ? canonicalFlowRoute(route.route) : null;
  const nextScope = flowRoute || routeScopeText(route);
  lastCommittedComposerScope = nextScope;
  if (!follow || !previousScope || previousScope === nextScope) return;

  const scope = searchActive && searchState ? searchState : historyFilter;
  const activeScope = scope.flow_route
    ? canonicalFlowRoute(scope.flow_route)
    : searchScopeText(scope);
  if (scope.explicitAll || activeScope !== previousScope) return;

  applyHistoryFilter({
    flow_route: flowRoute,
    topic: flowRoute ? null : route.topic,
    agent: flowRoute ? null : route.agent,
    adhoc: flowRoute || !route.agent ? null : !!route.adhoc,
  });
  blinkRouteField(document.getElementById('search-bar-scope'));
}

function filterByTopic(topic) {
  setTopicChip(topic, null, false, 0, { followHistoryFilter: false });
  applyHistoryFilter({ topic, agent: null, adhoc: null, flow_route: null });
}

function filterByAgent(topic, agent, adhoc = false, lookback = 0) {
  setTopicChip(topic, agent, adhoc, lookback, { followHistoryFilter: false });
  applyHistoryFilter({ topic, agent, adhoc, flow_route: null });
}

function filterByFlowRoute(route, routeParts = null) {
  const flowRoute = canonicalFlowRoute(route);
  const parsed = routeParts?.route ? routeParts : parseInput(flowRoute);
  setTopicChip(parsed.topic, parsed.agent, parsed.adhoc, parsed.lookback || 0, {
    route: parsed.route,
    chainTarget: parsed.chainTarget,
    chainTargetFresh: parsed.chainTargetFresh,
    chainOperator: parsed.chainOperator || '>',
    chainRounds: parsed.chainRounds || 0,
    chainTargetTopic: parsed.chainTargetTopic,
    followHistoryFilter: false,
  });
  applyHistoryFilter({ flow_route: flowRoute, topic: null, agent: null, adhoc: null });
}

function applyHistoryFilter(filter) {
  if (searchActive && searchState) {
    startSearch('', {
      ...searchState, flow_route: null, topic: null, topicSubtree: false,
      agent: null, adhoc: null, explicitAll: false, ...filter, explicitScope: true,
    });
  } else {
    reloadHistory(filter);
  }
  openHistoryPanel(true);
}

function clearFilter() {
  if (searchActive && searchState) {
    searchState = { ...searchState, flow_route: null, topic: null, topicSubtree: false, agent: null, adhoc: null, explicitAll: false };
    persistSearchFilterScope(searchState);
    _updateSearchScopeInput();
    ++searchLoadGeneration;
    document.querySelectorAll('.search-result-item').forEach(el => el.remove());
    document.querySelectorAll('#messages > .cmd-feedback.search-no-results').forEach(el => el.remove());
    _updateFilterBadge();
    loadSearchResults();
    return;
  }
  reloadHistory({});
  searchScopeContext = {};
  document.getElementById('search-bar-scope').value = '#all';
  document.getElementById('search-bar-scope').removeAttribute('aria-invalid');
}

// A still-in-flight (queued or streaming) thinking bubble, plus the user bubble/timestamp
// preceding it, form a "live group" — kept in the DOM across filter/search. While a search
// scope is active they stay hidden (can't be evaluated against keywords until it lands in
// the DB), but while a filter scope is active each group is shown or hidden based on whether
// its own topic/agent/adhoc (tracked on the thinking bubble's dataset) matches the filter.
// Elements that make up the live group headed by `thinking`, in DOM order:
// [route-chain-marker?][user bubble][msg-time][thinking].
// The backward walk stops at the first user bubble so a *previous* turn's user
// bubble/timestamp is never swept in. A completed response can render below a
// still-streaming group (concurrent turns append their response bubble at the
// end), leaving two turns' user bubbles adjacent with no assistant element
// between them. Without the stop, the older turn's prompt would be re-anchored
// with the newer live turn and end up *below* its own re-fetched response.
function liveGroupElements(thinking) {
  const group = [thinking];
  if (thinking.classList.contains('history-item')) return group;
  let el = thinking.previousElementSibling;
  let sawUser = false;
  while (el) {
    const marker = el.classList.contains('route-chain-marker');
    if (marker) {
      group.push(el);
    } else if (!sawUser && el.classList.contains('msg-time')) {
      group.push(el);
    } else if (!sawUser && el.classList.contains('msg') && el.classList.contains('user')) {
      group.push(el);
      sawUser = true;
    } else {
      break;
    }
    el = el.previousElementSibling;
  }
  return group.reverse();
}

function collectLiveGroupElements() {
  const group = new Set();
  document.querySelectorAll('#messages > .msg-thinking:not(.msg-thinking-done)').forEach(thinking => {
    liveGroupElements(thinking).forEach(el => group.add(el));
  });
  return group;
}

// A freshly-fetched history page always anchors to "before the first live
// group newer than it" rather than blindly "before every live group": with
// concurrent turns across topics, a completed message can sit chronologically
// between two still-in-flight ones, and inserting every reload before all
// live groups would push that message below one it actually precedes.
function anchorBeforeNextLiveGroup(maxId) {
  const thinkings = document.querySelectorAll('#messages > .msg-thinking:not(.msg-thinking-done)');
  for (const thinking of thinkings) {
    const key = thinking.dataset.msgId ? parseInt(thinking.dataset.msgId, 10) : Infinity;
    if (key <= maxId) continue;
    return liveGroupElements(thinking)[0];
  }
  return null;
}

// Locate the newer boundary of a jump window before inserting its rows.
// Keep that boundary beside live groups so newer pagination stays in order.
function anchorForLiveEdgePage(items) {
  const newestCompleted = items.find(item => item.status !== 'pending');
  const anchor = newestCompleted ? anchorBeforeNextLiveGroup(newestCompleted.id) : null;
  if (anchor) return anchor;
  const thinkings = document.querySelectorAll('#messages > .msg-thinking:not(.msg-thinking-done)');
  return thinkings.length ? thinkings[thinkings.length - 1].nextSibling : undefined;
}

function setLiveGroupHidden(hidden) {
  messages.querySelectorAll(':scope > .code-roots-setup').forEach(card => {
    card.classList.toggle('live-hidden', !shouldShowCodeRootsSetup(card));
  });
  document.querySelectorAll('#messages > .msg-thinking:not(.msg-thinking-done)').forEach(thinking => {
    const stayHidden = hidden && !shouldShowPendingTurn({
      topic: thinking.dataset.topic || 'default',
      agent: thinking.dataset.agent || null,
      adhoc: ['1', 'true'].includes(thinking.dataset.adhoc),
      flow_route: thinking.dataset.flowRoute || null,
    });
    liveGroupElements(thinking).forEach(node => node.classList.toggle('live-hidden', stayHidden));
  });
}

function reloadHistory(filter = {}) {
  document.getElementById('status-jump-notice')?.remove();
  historyFilter = filter;
  historyOffset = 0;
  historyExhausted = false;
  historyWindowMode = false;
  historyWindowEdgesArmed = false;
  historyTopPaginationArmed = true;
  historyOlderCursor = null;
  historyNewerCursor = null;
  historyHasOlder = false;
  historyHasNewer = false;
  invalidateHistoryLoad();
  if (topSentinel) { topSentinel.remove(); topSentinel = null; }
  if (bottomSentinel) { bottomSentinel.remove(); bottomSentinel = null; }
  const preserveForLive = collectLiveGroupElements();
  rememberBootBannerPositions();
  document.querySelectorAll('.history-item, .tool-block-history, #messages > .cmd-feedback').forEach(el => {
    if (!preserveForLive.has(el)) el.remove();
  });
  // Remove live (non-history) messages too — completed ones are in the DB and will reload
  document.querySelectorAll('#messages > .msg:not(.msg-thinking), #messages > .msg-thinking-done, #messages > .msg-time, #messages > .stats, #messages > .route-chain-marker').forEach(el => {
    if (!preserveForLive.has(el)) el.remove();
  });
  setLiveGroupHidden(hasHistoryFilterScope() || hasResponseOnlyFilter());
  _updateFilterBadge();
  refreshContextIndicators({ force: true });
  initHistoryScroll();
}

function _updateFilterBadge() {
  const badge = document.getElementById('filter-badge');
  const labelEl = document.getElementById('filter-badge-label');
  const scoped = hasHistoryFilterScope();
  document.getElementById('filter-scope-picker').hidden = !scoped;
  document.getElementById('filter-bar-clear').hidden = !scoped;
  document.getElementById('filter-bar-scope').value = searchScopeText(historyFilter);
  document.getElementById('filter-bar-scope').removeAttribute('aria-invalid');
  labelEl.replaceChildren();
  updateHistoryToggleButtons();
  badge.classList.toggle('active', (searchActive && searchState ? !!searchScopeText(searchState) : scoped) || badOnlyHistory);
  closeScopeOptions('filter');
  updateFilterButton();
}

function topicMatchesFilter(itemTopic, filter) {
  if (!filter.topic) return true;
  const topic = itemTopic || 'default';
  if (filter.topicSubtree) return topic === filter.topic || topic.startsWith(filter.topic + '.');
  return topic === filter.topic;
}

function itemMatchesFilter(item, filter) {
  if (!filter) return true;
  if (filter.flow_route && (item.flow_route || item.flowRoute || null) !== filter.flow_route) return false;
  if (!topicMatchesFilter(item.topic, filter)) return false;
  if (filter.agent && (item.agent || null) !== filter.agent) return false;
  if (filter.adhoc !== null && filter.adhoc !== undefined && !!item.adhoc !== filter.adhoc) return false;
  return true;
}

function shouldShowPendingTurn(item) {
  return !searchActive && !badOnlyHistory && itemMatchesFilter(item, historyFilter);
}

async function readTurnStatus(msgId, options) {
  const id = Number(msgId);
  const bookmarkWrite = _pendingBookmarkWrites.get(id);
  const wasBookmarked = _bookmarkIds.has(id);
  const res = await fetch(`/chat/${id}/status`, options);
  if (!res.ok) return null;
  const data = await res.json();
  const pending = _pendingBookmarkWrites.get(id) || bookmarkWrite;
  // A confirmed local write can be newer than this status snapshot.
  const saved = pending ? await pending : undefined;
  if (saved !== undefined) data.bookmarked = saved;
  else if (_bookmarkIds.has(id) !== wasBookmarked) data.bookmarked = _bookmarkIds.has(id);
  return data;
}

function shouldShowNewResponse(item) {
  return !searchActive && !badOnlyHistory &&
    (!bookmarkOnlyHistory || (item.bookmarked ?? _bookmarkIds.has(Number(item.id)))) &&
    itemMatchesFilter(item, historyFilter);
}

function removeFilterSegment(kind) {
  const active = (searchActive && searchState) ? searchState : historyFilter;
  const next = { ...active };
  if (kind === 'topic') {
    next.topic = null;
    next.topicSubtree = false;
    next.explicitAll = false;
  } else if (kind === 'flow') {
    next.flow_route = null;
  } else if (kind === 'bookmarks') {
    bookmarkOnlyHistory = false;
    updateBookmarkButton();
  } else if (kind === 'bad') {
    badOnlyHistory = false;
  } else {
    next.agent = null;
    next.adhoc = null;
  }

  if (searchActive && searchState) {
    searchState = next;
    persistSearchFilterScope(searchState);
    _updateSearchScopeInput();
    ++searchLoadGeneration;
    document.querySelectorAll('.search-result-item, #messages > .cmd-feedback.search-no-results').forEach(el => el.remove());
    _updateFilterBadge();
    loadSearchResults();
  } else {
    reloadHistory({ flow_route: next.flow_route || null, topic: next.topic || null, topicSubtree: !!next.topicSubtree, agent: next.agent || null, adhoc: next.adhoc ?? null });
  }
}

// ── history pagination (display) ─────────────────────────────────────────────

let historyOffset = 0;
let historyExhausted = false;
let historyLoading = false;
let firstHistoryPage = null;
let firstHistoryPageFailed = false;
let topSentinel = null;
let bottomSentinel = null;
let historyGeneration = 0;
let historyObserver = null;
let historyBottomObserver = null;
let historyWindowMode = false;
let historyOlderCursor = null;
let historyNewerCursor = null;
let historyHasOlder = false;
let historyHasNewer = false;
let historyWindowEdgesArmed = false;
let historyTopPaginationArmed = true;
const pendingPollTimers = new WeakMap();
let resolveInitialHistoryReady;
const initialHistoryReady = new Promise(resolve => { resolveInitialHistoryReady = resolve; });

function markInitialHistoryReady() {
  if (!resolveInitialHistoryReady) return;
  resolveInitialHistoryReady();
  resolveInitialHistoryReady = null;
}

// Unlike initialHistoryReady (resolved after just the *first* page),
// resolves once the startup pagination chain in loadHistory() has actually
// stopped auto-continuing — either exhausted or the viewport is full and
// it's back to waiting on a real scroll-triggered IntersectionObserver
// event. Used only to gate the one-shot final bottom realignment below.
let resolveHistoryBootstrapSettled;
const historyBootstrapSettled = new Promise(resolve => { resolveHistoryBootstrapSettled = resolve; });

function markHistoryBootstrapSettled() {
  if (!resolveHistoryBootstrapSettled) return;
  resolveHistoryBootstrapSettled();
  resolveHistoryBootstrapSettled = null;
}

function invalidateHistoryLoad() {
  historyGeneration++;
  historyLoading = false;
  firstHistoryPage = null;
  firstHistoryPageFailed = false;
  if (historyObserver) {
    historyObserver.disconnect();
    historyObserver = null;
  }
  if (historyBottomObserver) {
    historyBottomObserver.disconnect();
    historyBottomObserver = null;
  }
}

function cancelPendingPoll(bubble) {
  const cleanup = pendingPollTimers.get(bubble);
  if (typeof cleanup === 'function') cleanup();
  else if (cleanup) clearInterval(cleanup);
  pendingPollTimers.delete(bubble);
}

function reconcilePendingBubble(msgId, preferredBubble) {
  if (msgId == null) return;
  messages.querySelectorAll(`.msg-thinking[data-msg-id="${msgId}"]`).forEach(bubble => {
    if (bubble === preferredBubble) return;
    cancelPendingPoll(bubble);
    bubble.remove();
  });
}

// ── search state ──────────────────────────────────────────────────────────────
let searchScopeContext = null;
let searchPanelOpen = false;
let searchActive = false;
let searchState = null;  // { topic, agent, adhoc, explicitAll, keywords }
let searchLoadGeneration = 0;

let promptHistory = [];   // newest first, in-memory, seeded from DB
let promptHistoryLoaded = false;
let promptHistoryLoading = false;
let promptHistoryPos = -1; // -1 = editing draft; 0..N = navigating history
let promptDraft = '';      // stashed current input while navigating
let commandEditRestore = null; // prompt replaced by clicking an editable search/filter badge
const COMPOSER_DRAFT_HEAD_KEY = 'squid_composer_draft_head';
const COMPOSER_DRAFT_REVISION_PREFIX = 'squid_composer_draft:';
const LEGACY_COMPOSER_DRAFT_KEY = 'squid_composer_draft';
const LEGACY_DRAFT_TEXT_KEY = 'squid_draft';
let _draftSaveTimer = null;
let lastSavedComposerDraft = null;
let storedComposerDraftRevision = null;
let legacyComposerDraftRecord = null;
let legacyComposerDraft = null;
const STASHED_PROMPTS_KEY = 'squid_stashed_prompts';
const STASHED_PROMPT_TIMES_KEY = 'squid_stashed_prompt_times';
const COMPOSER_HISTORY_OUTBOX_KEY = 'squid_composer_history_outbox';
const COMPOSER_HISTORY_SNAPSHOT_KEY = 'squid_composer_history_snapshot';
let serverPromptEntries = [];
let serverComposerHistory = [];
let composerHistoryRefreshTimer = null;
let composerHistoryRefreshPending = false;
let lastComposerHistoryWrite = 0;
let recentRoutes = [];
let serverRouteEntries = [];
let promptHistoryTimes = new Map();
const HIDDEN_PROMPTS_KEY  = 'squid_hidden_prompts';
const HIDDEN_ROUTES_KEY = 'squid_hidden_routes';
const hiddenRouteKeys = new Set(JSON.parse(localStorage.getItem(HIDDEN_ROUTES_KEY) || '[]'));
let hiddenPromptKeys = new Set(JSON.parse(localStorage.getItem(HIDDEN_PROMPTS_KEY) || '[]'));

function createTopSentinel() {
  const el = document.createElement('div');
  el.id = 'history-sentinel';
  return el;
}

function createBottomSentinel() {
  const el = document.createElement('div');
  el.id = 'history-bottom-sentinel';
  return el;
}

function updateScrollButtonVisibility() {
  scrollBtn.classList.toggle('visible', historyWindowMode || !isAtBottom());
}

function historyUrlParams() {
  const params = new URLSearchParams();
  if (historyFilter.flow_route) params.set('flow_route', historyFilter.flow_route);
  if (historyFilter.topic) params.set('topic', historyFilter.topic);
  if (historyFilter.topicSubtree) params.set('topic_subtree', 'true');
  if (historyFilter.agent) params.set('agent', historyFilter.agent);
  if (historyFilter.adhoc != null) params.set('adhoc', historyFilter.adhoc);
  if (bookmarkOnlyHistory) params.set('bookmarked', 'true');
  if (badOnlyHistory) params.set('marked_bad', 'true');
  return params;
}

function appendHistoryItems(items, fragment, insertItem = null) {
  const chronologicalItems = [...items].reverse();
  for (let i = 0; i < chronologicalItems.length; i += 1) {
    const item = chronologicalItems[i];
    const target = insertItem ? document.createDocumentFragment() : fragment;
    const render = () => {
      // Skip if a bubble for this message is already in the DOM — e.g. an
      // in-progress live (SSE) bubble that survived a search → back round-trip.
      // Without this, loadHistory would render a second, polling-driven bubble
      // for the same message alongside the live one.
      if (item.id != null && messages.querySelector(`[data-msg-id="${item.id}"]`)) return;

      if (promptOnlyHistory) {
        appendPromptOnlyHistoryItem(item, target);
        return;
      }

      if (!item.content && !item.context && item.status !== 'pending') return;

      if (item.status === 'pending') {
        // Queued/in-flight items already carry topic/agent/adhoc from the DB row, so a
        // filter scope can be checked directly — only skip ones that don't belong to it.
        if (!itemMatchesFilter(item, historyFilter)) return;
        const wipBubble = makeWipBubble(item);
        target.appendChild(wipBubble);
        reconnectPendingItem(item, wipBubble);
        return;
      }

      const routeMarker = historyRouteChainMarkerForItem(item, chronologicalItems[i + 1], chronologicalItems[i - 1]);
      appendHistoryRouteChainMarker(routeMarker, item, target);
      appendHistoryItem(item, target);
    };
    render();
    if (insertItem && target.childNodes.length) insertItem(item, target);
  }
}

// A refresh may straddle live turns. Anchor each rendered turn separately so
// older history cannot be moved below a newly submitted prompt with the batch.
function insertHistoryAtLiveEdge(items, fragment) {
  let previous = null;
  appendHistoryItems(items, fragment, (item, group) => {
    let anchor = anchorBeforeNextLiveGroup(Number(item.id));
    // Live placement must preserve the server's completion-time order.
    if (previous && anchor && (previous === anchor ||
        (previous.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_PRECEDING))) {
      anchor = previous.nextSibling;
    }
    previous = group.lastChild;
    messages.insertBefore(group, anchor);
  });
}

function historyItemsWithPending({ items, pending_items: pendingItems }) {
  if (!pendingItems?.length) return items;
  return [...items, ...pendingItems].sort((a, b) => compareCompletedTurnKeys(completedTurnKey(b), completedTurnKey(a)));
}

async function loadHistory() {
  // #view-chat is display:none while another tab is active, which collapses every
  // descendant's getBoundingClientRect() to zero — including the sentinel visibility
  // check below, which would then read as "still in view" no matter what and chain-load
  // the entire history in the background. Bail here so a page in flight when the user
  // switches tabs doesn't keep pulling more; the IntersectionObserver re-evaluates and
  // resumes normally once #view-chat becomes visible again.
  if (currentView !== 'chat') return;
  if (historyWindowMode) return;
  if (historyExhausted || historyLoading) return;
  historyLoading = true;
  const generation = historyGeneration;

  let data;
  try {
    const params = historyUrlParams();
    params.set('offset', historyOffset);
    params.set('limit', 5);
    const url = `/history?${params.toString()}`;
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error('History unavailable');
    data = await res.json();
    if (!Array.isArray(data?.items)) throw new Error('Invalid history');
  } catch {
    if (generation === historyGeneration) {
      if (historyOffset === 0) firstHistoryPageFailed = true;
      historyLoading = false;
      markInitialHistoryReady();
      markHistoryBootstrapSettled();
    }
    return;
  }

  // Search/filter navigation may have superseded this request while it was in flight.
  if (generation !== historyGeneration) return;

  const { items, has_more } = data;
  if (historyOffset === 0) {
    firstHistoryPageFailed = false;
    connectionLastSync = Date.now();
  }
  const prevHeight = messages.scrollHeight;
  const fragment = document.createDocumentFragment();
  const bookmarkPage = historyOffset !== 0 && bookmarkOnlyHistory;
  const position = bookmarkPage ? captureTranscriptPosition() : null;
  if (historyOffset === 0) {
    insertHistoryAtLiveEdge(historyItemsWithPending(data), fragment);
  } else if (bookmarkPage) {
    const rows = [...messages.querySelectorAll(':scope > .assistant.history-item, :scope > .msg-thinking:not(.msg-thinking-done)')];
    appendHistoryItems(items, fragment, (item, group) => {
      const key = completedTurnKey(item);
      const next = rows.find(row => compareCompletedTurnKeys([
        row.dataset.orderAt || row.dataset.ts || '',
        Number(row.dataset.msgId) || 0,
      ], key) > 0);
      const anchor = next?.classList.contains('msg-thinking') ? liveGroupElements(next)[0] : next;
      messages.insertBefore(group, anchor || null);
    });
  } else {
    appendHistoryItems(items, fragment);
    messages.insertBefore(fragment, topSentinel ? topSentinel.nextSibling : messages.firstChild);
  }
  restoreBootBannerPositions();
  markInitialHistoryReady();

  historyOffset += items.length;
  historyExhausted = !has_more;
  historyLoading = false;
  refreshContextIndicators({ force: true });
  refreshAllRevertButtons();
  evaluateAdvisory();
  refreshDateDividers();
  if (position) restoreTranscriptPosition(position);
  else messages.scrollTop += messages.scrollHeight - prevHeight;

  if (historyExhausted && topSentinel) {
    topSentinel.remove();
    topSentinel = null;
    markHistoryBootstrapSettled();
  } else if (!historyExhausted && topSentinel) {
    // If sentinel is still visible after inserting items, load next page immediately
    // (IntersectionObserver only fires on state changes, not continuously)
    const sr = topSentinel.getBoundingClientRect();
    const mr = messages.getBoundingClientRect();
    if (sr.bottom >= mr.top && sr.top <= mr.bottom) {
      loadHistory();
    } else {
      // Viewport is full; back to waiting on a real scroll-triggered
      // IntersectionObserver event. The auto-chain has stopped.
      markHistoryBootstrapSettled();
    }
  } else {
    markHistoryBootstrapSettled();
  }
  updateScrollButtonVisibility();
}

async function loadHistoryWindow(direction) {
  if (currentView !== 'chat' || !historyWindowMode) return;
  if (historyLoading) return;
  const cursor = direction === 'newer' ? historyNewerCursor : historyOlderCursor;
  const hasMore = direction === 'newer' ? historyHasNewer : historyHasOlder;
  if (!cursor || !hasMore) return;
  historyLoading = true;
  const generation = historyGeneration;

  let data;
  try {
    const params = historyUrlParams();
    params.set('direction', direction);
    params.set('cursor_completed_at', cursor.completed_at);
    params.set('cursor_id', cursor.id);
    params.set('limit', 20);
    const res = await fetch(`/history/around?${params.toString()}`);
    data = await res.json();
  } catch {
    if (generation === historyGeneration) historyLoading = false;
    return;
  }
  if (generation !== historyGeneration || !historyWindowMode) return;

  const prevHeight = messages.scrollHeight;
  const fragment = document.createDocumentFragment();
  appendHistoryItems(data.items || [], fragment);

  if (direction === 'newer') {
    // Every newer page must remain before live groups that postdate it,
    // including intermediate pages while browsing an older jump window.
    let anchor = bottomSentinel || null;
    if ((data.items || []).length) {
      const newestCompleted = data.items.find(item => item.status !== 'pending');
      // Keep existing history ahead of this page when every live group is older.
      // The live-edge helper's fallback can point into already-rendered pages.
      if (newestCompleted) anchor = anchorBeforeNextLiveGroup(newestCompleted.id);
    }
    // Keep the pagination edge beside the loaded window, ahead of any
    // newer live group, rather than making users scroll past live output.
    if (bottomSentinel && anchor !== bottomSentinel) {
      messages.insertBefore(bottomSentinel, anchor);
      anchor = bottomSentinel;
    }
    messages.insertBefore(fragment, anchor);
    restoreBootBannerPositions();
    historyNewerCursor = data.newer_cursor || historyNewerCursor;
    historyHasNewer = !!data.has_more;
  } else {
    const anchor = topSentinel ? topSentinel.nextSibling : messages.firstChild;
    messages.insertBefore(fragment, anchor);
    restoreBootBannerPositions();
    historyOlderCursor = data.older_cursor || historyOlderCursor;
    historyHasOlder = !!data.has_more;
  }

  historyLoading = false;
  refreshContextIndicators({ force: true });
  refreshAllRevertButtons();
  evaluateAdvisory();
  refreshDateDividers();
  updateHistoryWindowSentinels();
  if (direction === 'older') messages.scrollTop += messages.scrollHeight - prevHeight;
  updateScrollButtonVisibility();
}

async function resetHistoryToLatest({ data = null, followLatest = true } = {}) {
  const generation = historyGeneration;
  try {
    if (!data) {
      const params = historyUrlParams();
      params.set('offset', 0);
      params.set('limit', 5);
      const res = await fetch(`/history?${params.toString()}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error('History unavailable');
      data = await res.json();
    }
    if (!Array.isArray(data.items)) throw new Error('Invalid history');
  } catch {
    // Leave the current transcript and pagination observers usable on failure.
    return false;
  }
  if (generation !== historyGeneration) return false;
  const position = captureTranscriptPosition();
  invalidateHistoryLoad();
  historyWindowMode = false;
  historyWindowEdgesArmed = false;
  historyTopPaginationArmed = false;
  historyOlderCursor = null;
  historyNewerCursor = null;
  historyHasOlder = false;
  historyHasNewer = false;
  historyOffset = 0;
  historyExhausted = false;
  if (topSentinel) { topSentinel.remove(); topSentinel = null; }
  if (bottomSentinel) { bottomSentinel.remove(); bottomSentinel = null; }


  // Keep ongoing streams attached. Terminal snapshots replace their old live
  // group so deduplication does not leave a completed turn looking pending.
  for (const item of data.items) {
    if (item.status === 'pending') continue;
    const pending = messages.querySelector(`.msg-thinking[data-msg-id="${Number(item.id)}"]`);
    if (pending) {
      cancelPendingPoll(pending);
      liveGroupElements(pending).forEach(el => el.remove());
    }
  }
  const preserveForLive = collectLiveGroupElements();
  rememberBootBannerPositions();
  document.querySelectorAll('.history-item, .search-result-item, .tool-block-history, #messages > .cmd-feedback').forEach(el => {
    if (!preserveForLive.has(el)) el.remove();
  });
  document.querySelectorAll('#messages > .msg:not(.msg-thinking), #messages > .msg-thinking-done, #messages > .msg-time, #messages > .stats, #messages > .route-chain-marker').forEach(el => {
    if (!preserveForLive.has(el)) el.remove();
  });
  setLiveGroupHidden(hasHistoryFilterScope() || hasResponseOnlyFilter());

  const items = data.items || [];
  const fragment = document.createDocumentFragment();
  insertHistoryAtLiveEdge(historyItemsWithPending(data), fragment);
  restoreBootBannerPositions();
  historyOffset = items.length;
  historyExhausted = !data.has_more;
  historyLoading = false;

  if (!historyExhausted) {
    topSentinel = createTopSentinel();
    messages.insertBefore(topSentinel, messages.firstChild);
    historyObserver = new IntersectionObserver(
      (entries) => { if (historyTopPaginationArmed && entries[0].isIntersecting) loadHistory(); },
      { root: messages, threshold: 0 },
    );
    historyObserver.observe(topSentinel);
    setTimeout(() => { historyTopPaginationArmed = true; }, 250);
  }

  _updateFilterBadge();
  refreshContextIndicators({ force: true });
  refreshAllRevertButtons();
  evaluateAdvisory();
  refreshDateDividers();
  if (followLatest) scrollToBottom(true);
  else restoreTranscriptPosition(position);
  updateScrollButtonVisibility();
  return true;
}

function initHistoryScroll() {
  if (historyObserver) historyObserver.disconnect();
  if (historyBottomObserver) {
    historyBottomObserver.disconnect();
    historyBottomObserver = null;
  }
  if (bottomSentinel) {
    bottomSentinel.remove();
    bottomSentinel = null;
  }
  historyWindowMode = false;
  historyWindowEdgesArmed = false;
  historyTopPaginationArmed = true;
  topSentinel = createTopSentinel();
  messages.insertBefore(topSentinel, messages.firstChild);

  historyObserver = new IntersectionObserver(
    (entries) => { if (historyTopPaginationArmed && entries[0].isIntersecting) loadHistory(); },
    { root: messages, threshold: 0 },
  );
  historyObserver.observe(topSentinel);
  // Retained live turns and banners can leave this sentinel above the viewport.
  // Explicit filter/reload navigation still needs its first page immediately.
  const page = loadHistory();
  firstHistoryPage = page;
  void page.finally(() => {
    if (firstHistoryPage === page) firstHistoryPage = null;
  });
}

function updateHistoryWindowSentinels() {
  if (topSentinel && !historyHasOlder) {
    topSentinel.remove();
    topSentinel = null;
  }
  if (bottomSentinel && !historyHasNewer) {
    bottomSentinel.remove();
    bottomSentinel = null;
  }
}

function initHistoryWindowScroll(newerAnchor = null) {
  if (historyObserver) historyObserver.disconnect();
  if (historyBottomObserver) historyBottomObserver.disconnect();
  historyWindowEdgesArmed = false;
  setTimeout(() => { historyWindowEdgesArmed = true; }, 250);

  if (historyHasOlder) {
    topSentinel = createTopSentinel();
    messages.insertBefore(topSentinel, messages.firstChild);
    historyObserver = new IntersectionObserver(
      (entries) => { if (historyWindowEdgesArmed && entries[0].isIntersecting) loadHistoryWindow('older'); },
      { root: messages, threshold: 0 },
    );
    historyObserver.observe(topSentinel);
  }

  if (historyHasNewer) {
    bottomSentinel = createBottomSentinel();
    messages.insertBefore(bottomSentinel, newerAnchor);
    historyBottomObserver = new IntersectionObserver(
      (entries) => { if (historyWindowEdgesArmed && entries[0].isIntersecting) loadHistoryWindow('newer'); },
      { root: messages, threshold: 0 },
    );
    historyBottomObserver.observe(bottomSentinel);
  }
}

// Status navigation must reveal hidden live groups before scrolling to them.
async function jumpToStatusMessage(msgId) {
  const saved = {
    filter: { ...historyFilter }, search: searchActive && searchState ? { ...searchState } : null,
    prompts: promptOnlyHistory, bookmarks: bookmarkOnlyHistory, bad: badOnlyHistory,
  };
  let cleared = false;
  const clearForJump = () => {
    cleared = true;
    searchActive = false;
    searchState = null;
    ++searchLoadGeneration;
    searchPanelOpen = false;
    document.getElementById('search-bar').classList.remove('active');
    updateSearchButton();
    promptOnlyHistory = false;
    bookmarkOnlyHistory = false;
    badOnlyHistory = false;
    updatePromptOnlyButton();
    updateBookmarkButton();
    document.querySelectorAll('.search-result-item').forEach(el => el.remove());
    reloadHistory({});
  };
  const bubble = messages.querySelector(`.msg-thinking:not(.msg-thinking-done)[data-msg-id="${msgId}"]`);
  if (bubble) {
    if (promptOnlyHistory || !shouldShowPendingTurn({
      topic: bubble.dataset.topic || 'default', agent: bubble.dataset.agent || null,
      adhoc: ['1', 'true'].includes(bubble.dataset.adhoc), flow_route: bubble.dataset.flowRoute || null,
    })) clearForJump();
    if (currentView !== 'chat') navigateView('chat');
  } else {
    await jumpToMessage(msgId, null, clearForJump);
  }
  const target = messages.querySelector(`.msg[data-msg-id="${msgId}"]`);
  if (cleared && target) {
    document.getElementById('status-jump-notice')?.remove();
    const notice = document.createElement('div');
    notice.id = 'status-jump-notice';
    notice.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.textContent = 'Filter off for status';
    notice.appendChild(label);
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = 'Restore filter';
    restore.addEventListener('click', () => {
      notice.remove();
      promptOnlyHistory = saved.prompts;
      bookmarkOnlyHistory = saved.bookmarks;
      badOnlyHistory = saved.bad;
      updatePromptOnlyButton();
      updateBookmarkButton();
      applyHistoryFilter(saved.filter);
      if (saved.search) {
        searchState = saved.search;
        searchActive = true;
        ++searchLoadGeneration;
        invalidateHistoryLoad();
        setLiveGroupHidden(true);
        _updateSearchBar();
        loadSearchResults();
      }
    });
    notice.appendChild(restore);
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = '×';
    dismiss.setAttribute('aria-label', 'Dismiss filter notice');
    dismiss.addEventListener('click', () => notice.remove());
    notice.appendChild(dismiss);
    form.before(notice);
  }
  if (target) {
    target.scrollIntoView({ block: 'center' });
    target.classList.add('msg-jump-highlight');
    setTimeout(() => target.classList.remove('msg-jump-highlight'), 1800);
  }
}

async function jumpToMessage(msgId, flowRunId = null, clearForJump = null) {
  const targetLabel = flowRunId ? `flow:${flowRunId}` : String(msgId);
  const feedbackEl = showCmdFeedback(`jump ${targetLabel}...`);
  const generation = historyGeneration;

  try {
    // Search/prompt navigation clears the scope; fetch that same scope so
    // the initial window and subsequent pagination use identical filters.
    const params = clearForJump && (searchActive || promptOnlyHistory)
      ? new URLSearchParams() : historyUrlParams();
    if (flowRunId) params.set('flow_run_id', flowRunId);
    else params.set('msg_id', msgId);
    params.set('before', 20);
    params.set('after', 20);
    let res = await fetch(`/history/around?${params.toString()}`);
    let data = await res.json();
    let outsideFilter = false;
    if (clearForJump && res.ok && !data.found) {
      const unfiltered = new URLSearchParams({ before: '20', after: '20', msg_id: String(msgId) });
      res = await fetch(`/history/around?${unfiltered}`);
      data = await res.json();
      outsideFilter = !!data.found;
    }
    if (!res.ok || !data.found) {
      feedbackEl.textContent = `jump ${targetLabel} — not found`;
      return;
    }
    if (generation !== historyGeneration) return;
    if (clearForJump && (outsideFilter || searchActive || promptOnlyHistory)) clearForJump();

    invalidateHistoryLoad();
    historyWindowMode = true;
    historyLoading = true;
    document.getElementById('msg-modal')?.classList.remove('open');
    document.getElementById('ctx-popup')?.classList.remove('open');
    document.getElementById('stats-turn-popup')?.classList.remove('open');
    if (currentView !== 'chat') navigateView('chat');

    if (searchActive) {
      searchActive = false;
      searchState = null;
      ++searchLoadGeneration;
      searchPanelOpen = false;
      document.getElementById('search-bar').classList.remove('active');
      updateSearchButton();
    }
    if (promptOnlyHistory) {
      promptOnlyHistory = false;
      updatePromptOnlyButton();
    }
    if (topSentinel) { topSentinel.remove(); topSentinel = null; }
    if (bottomSentinel) { bottomSentinel.remove(); bottomSentinel = null; }
    const preserveForLive = collectLiveGroupElements();
    rememberBootBannerPositions();
    document.querySelectorAll('.history-item, .search-result-item, .tool-block-history, #messages > .cmd-feedback').forEach(el => {
      if (!preserveForLive.has(el)) el.remove();
    });
    document.querySelectorAll('#messages > .msg:not(.msg-thinking), #messages > .msg-thinking-done, #messages > .msg-time, #messages > .stats, #messages > .route-chain-marker').forEach(el => {
      if (!preserveForLive.has(el)) el.remove();
    });
    setLiveGroupHidden(hasHistoryFilterScope() || hasResponseOnlyFilter());

    const jumpItems = data.items || [];
    const fragment = document.createDocumentFragment();
    // Capture the window boundary before inserting rows beside live groups.
    const jumpAnchor = jumpItems.length ? anchorForLiveEdgePage(jumpItems) : undefined;
    insertHistoryAtLiveEdge(jumpItems, fragment);
    restoreBootBannerPositions();
    historyOlderCursor = data.older_cursor || null;
    historyNewerCursor = data.newer_cursor || null;
    historyHasOlder = !!data.has_older;
    historyHasNewer = !!data.has_newer;
    historyLoading = false;
    initHistoryWindowScroll(jumpAnchor || null);
    _updateFilterBadge();
    refreshContextIndicators({ force: true });
    refreshAllRevertButtons();
    evaluateAdvisory();
    refreshDateDividers();

    const resolvedMsgId = data.target_id || msgId;
    const target = messages.querySelector(`.msg[data-msg-id="${resolvedMsgId}"]`);
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.classList.add('msg-jump-highlight');
      setTimeout(() => target.classList.remove('msg-jump-highlight'), 1800);
    }
    updateScrollButtonVisibility();
  } catch {
    feedbackEl.textContent = `jump ${targetLabel} — request failed`;
    historyLoading = false;
  }
}

// ── keyword search ────────────────────────────────────────────────────────────

function parseScopeInput(text, { allowAll = false } = {}) {
  const scope = (text || '').trim();
  if (!scope) return undefined;
  if (/^#all$/i.test(scope)) {
    return allowAll
      ? { topic: null, agent: null, adhoc: null, explicitAll: true }
      : null;
  }

  if (/^#.+>|,/.test(scope)) {
    const flowRoute = canonicalFlowRoute(scope);
    return flowRoute
      ? { flow_route: flowRoute, topic: null, agent: null, adhoc: null, explicitAll: false }
      : null;
  }

  const topicMatch = scope.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(\\*)?(?:@([\\w-]+)([!+*])?)?$`));
  if (topicMatch) {
    const agent = topicMatch[3] || null;
    const mode = topicMatch[4] || '';
    return {
      topic: topicMatch[1].toLowerCase(),
      topicSubtree: !!topicMatch[2],
      agent,
      adhoc: agent ? (mode === '+' || mode === '*' ? null : mode === '!') : null,
      explicitAll: false,
    };
  }

  const agentMatch = scope.match(/^@([\w-]+)([!+*])?$/);
  if (agentMatch) {
    const mode = agentMatch[2] || '';
    return {
      topic: null,
      agent: agentMatch[1],
      adhoc: mode === '+' || mode === '*' ? null : mode === '!',
      explicitAll: false,
    };
  }
  return null;
}

function parseSearchInput(text) {
  const rest = text.trim();
  const match = rest.match(/^(\S+)[ \t]+([\s\S]*)$/);
  if (match && (match[1].startsWith('#') || match[1].startsWith('@'))) {
    const scope = parseScopeInput(match[1], { allowAll: true });
    if (scope) return { ...scope, explicitScope: true, keywords: match[2].trim() };
  }
  return { flow_route: null, topic: null, agent: null, adhoc: null, explicitAll: false, explicitScope: false, keywords: rest };
}

function _updateSearchScopeInput() {
  const scopeInput = document.getElementById('search-bar-scope');
  scopeInput.value = searchScopeText(searchState) || '#all';
  scopeInput.removeAttribute('aria-invalid');
}

function _updateSearchBar() {
  const bar = document.getElementById('search-bar');
  const kwEl = document.getElementById('search-bar-keywords');

  if (!searchActive || !searchState) {
    bar.classList.toggle('active', searchPanelOpen);
    updateSearchButton();
    return;
  }

  searchPanelOpen = true;
  updateHistoryToggleButtons();
  kwEl.value = searchState.keywords;
  setSearchOperator(searchState.operator);
  _updateSearchScopeInput();
  bar.classList.add('active');
  updateSearchButton();
  _updateFilterBadge();
}

function searchHighlightTerms(keywords) {
  const terms = [];
  for (const keyword of keywords) {
    const text = String(keyword || '');
    const tokens = text.match(/[\p{L}\p{N}_]+/gu);
    terms.push(...(tokens?.length ? tokens : [text]));
  }
  return terms;
}

function highlightTextNodes(root, keywords) {
  const escapedKeywords = [...new Set(searchHighlightTerms(keywords).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map(kw => kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escapedKeywords.length) return;
  const pattern = new RegExp(escapedKeywords.join('|'), 'gi');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest('script, style')) return NodeFilter.FILTER_REJECT;
      if (p.closest('.response-header, .history-prompt-full, .user-ctx')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.textContent;
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    if (!match) continue;

    const fragment = document.createDocumentFragment();
    let offset = 0;
    do {
      if (match.index > offset) fragment.appendChild(document.createTextNode(text.slice(offset, match.index)));
      const mark = document.createElement('mark');
      mark.className = 'search-kw-highlight';
      mark.textContent = match[0];
      fragment.appendChild(mark);
      offset = match.index + match[0].length;
      match = pattern.exec(text);
    } while (match);
    if (offset < text.length) fragment.appendChild(document.createTextNode(text.slice(offset)));
    node.parentNode.replaceChild(fragment, node);
  }
}

function startSearch(rawArgs, parsedInput = null) {
  const parsed = parsedInput || parseSearchInput(rawArgs);

  if (!parsed.keywords) {
    showCmdFeedback('Usage: /s [#topic[*][@agent[!|*]] | #topic@agent>@agent | @agent[!|*] | #all] keywords…');
    return;
  }

  let flow_route, topic, agent, adhoc, topicSubtree;
  const explicitAll = parsed.explicitAll;
  if (parsed.explicitScope) {
    // explicit scope typed in command overrides the active filter
    flow_route = parsed.flow_route || null;
    topic = parsed.topic;
    topicSubtree = !!parsed.topicSubtree;
    agent = parsed.agent || null;
    adhoc = parsed.adhoc;
  } else if (historyFilter.flow_route || historyFilter.topic || historyFilter.agent) {
    // active history filter (set by /filter or tag click)
    flow_route = historyFilter.flow_route || null;
    topic = historyFilter.topic || null;
    topicSubtree = !!historyFilter.topicSubtree;
    agent = historyFilter.agent || null;
    adhoc = historyFilter.adhoc ?? null;
  } else {
    // Unrestricted searches include every route.
    flow_route = topic = agent = adhoc = null;
    topicSubtree = false;
  }

  searchState = { flow_route, topic, topicSubtree, agent, adhoc, explicitAll, keywords: parsed.keywords, operator: parsed.operator || 'and' };
  persistSearchFilterScope(searchState);
  if (!parsedInput) searchScopeContext = { ...searchState };
  searchActive = true;
  ++searchLoadGeneration;

  // Stop history scroll
  if (topSentinel) { topSentinel.remove(); topSentinel = null; }
  if (bottomSentinel) { bottomSentinel.remove(); bottomSentinel = null; }
  historyWindowMode = false;
  historyWindowEdgesArmed = false;
  invalidateHistoryLoad();

  // Clear pane
  rememberBootBannerPositions();
  document.querySelectorAll('.history-item, .search-result-item, .tool-block-history').forEach(el => el.remove());
  const preserveForLive = collectLiveGroupElements();
  document.querySelectorAll('#messages > .msg:not(.msg-thinking), #messages > .msg-thinking-done, #messages > .msg-time, #messages > .stats, #messages > .cmd-feedback').forEach(el => {
    if (!preserveForLive.has(el)) el.remove();
  });
  setLiveGroupHidden(true);

  _updateSearchBar();
  loadSearchResults();
}

function clearSearch() {
  closeSearchScopes();
  const hadSearch = searchActive;
  searchPanelOpen = false;
  searchActive = false;
  searchState = null;
  ++searchLoadGeneration;
  document.getElementById('search-bar').classList.remove('active');
  updateSearchButton();
  if (!hadSearch) return;

  document.querySelectorAll('.search-result-item, .date-divider').forEach(el => el.remove());
  document.querySelectorAll('#messages > .cmd-feedback.search-no-results').forEach(el => el.remove());
  if (topSentinel) { topSentinel.remove(); topSentinel = null; }
  if (bottomSentinel) { bottomSentinel.remove(); bottomSentinel = null; }
  historyOffset = 0;
  historyExhausted = false;
  historyWindowMode = false;
  historyWindowEdgesArmed = false;
  historyOlderCursor = null;
  historyNewerCursor = null;
  historyHasOlder = false;
  historyHasNewer = false;
  invalidateHistoryLoad();
  setLiveGroupHidden(hasHistoryFilterScope() || hasResponseOnlyFilter());
  _updateFilterBadge();
  refreshContextIndicators({ force: true });
  initHistoryScroll();
}

function recordPrompt(text, { shareStash = false, submitted = false } = {}) {
  const t = text.trim();
  if (!t) return;
  const key = promptHistoryDedupKey(t);
  const wasHidden = hiddenPromptKeys.delete(key);
  if (wasHidden) {
    forgetLocalHistoryHide(HIDDEN_PROMPTS_KEY, key);
  }
  if (shareStash || submitted || wasHidden) {
    queueComposerHistory('prompt', key, shareStash ? t : '', false, { submitted });
  }
  recordHistoryRoute(splitPromptHistoryEntry(t).route);
  promptHistory = [t, ...promptHistory.filter(x => promptHistoryDedupKey(x) !== key)].slice(0, 200);
  saveStashedPrompt(t);
  promptHistoryTimes.set(key, Date.now());
  promptHistoryPos = -1;
  promptDraft = '';
}

function getStashedPrompts() {
  try {
    const items = JSON.parse(localStorage.getItem(STASHED_PROMPTS_KEY) || '[]');
    return Array.isArray(items) ? items.filter(x => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

function saveStashedPrompt(text) {
  const t = text.trim();
  if (!t) return;
  const key = promptHistoryDedupKey(t);
  const items = [t, ...getStashedPrompts().filter(x => promptHistoryDedupKey(x) !== key)].slice(0, 200);
  const times = readHistoryStorage(STASHED_PROMPT_TIMES_KEY, {});
  times[key] = Date.now();
  localStorage.setItem(STASHED_PROMPTS_KEY, JSON.stringify(items));
  localStorage.setItem(STASHED_PROMPT_TIMES_KEY, JSON.stringify(Object.fromEntries(
    items.map(item => {
      const itemKey = promptHistoryDedupKey(item);
      return [itemKey, times[itemKey] || 0];
    }),
  )));
}

function hidePrompt(text) {
  const key = promptHistoryDedupKey(text.trim());
  hiddenPromptKeys.add(key);
  queueComposerHistory('prompt', key, '', true);
  promptHistory = promptHistory.filter(e => promptHistoryDedupKey(e) !== key);
  const stashed = getStashedPrompts().filter(e => promptHistoryDedupKey(e) !== key);
  localStorage.setItem(STASHED_PROMPTS_KEY, JSON.stringify(stashed));
}

function mergePromptHistory(...groups) {
  const seen = new Set();
  const merged = [];
  groups.flat().forEach(item => {
    const text = String(item || '').trim();
    const key = promptHistoryDedupKey(text);
    if (!text || seen.has(key)) return;
    seen.add(key);
    merged.push(text);
  });
  return merged.slice(0, 200);
}

function dedupePromptHistoryEntries(entries) {
  const seen = new Set();
  return entries.filter(entry => {
    const key = promptHistoryDedupKey(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatPromptHistoryEntry(topic, agent, adhoc, _lookback, message) {
  const prompt = message.trim();
  const route = promptHistoryRoute(topic, agent, adhoc);
  if (!route) return prompt;
  return `${route} ${prompt}`;
}

function splitPromptHistoryEntry(entry) {
  const text = String(entry || '').trim();
  const tokenMatch = text.match(/^(\S+)\s+([\s\S]+)$/);
  if (tokenMatch && normalizePromptHistoryRoute(tokenMatch[1])) {
    return { route: tokenMatch[1], prompt: tokenMatch[2].trim() };
  }
  return { route: '', prompt: text };
}

function promptHistoryDedupKey(entry) {
  const { route, prompt } = splitPromptHistoryEntry(entry);
  return `${normalizePromptHistoryRoute(route).toLowerCase()}\0${prompt}`;
}

function promptHistoryRoute(topic, agent, adhoc) {
  if (!topic || (topic === 'default' && !agent)) return '';
  let route = `#${topic}`;
  if (agent) route += `@${agent}`;
  if (adhoc) route += '!';
  return route;
}

function normalizePromptHistoryRoute(route) {
  const loop = parseLoopRoute(route);
  if (loop) return loop.loopRoute;
  const chain = parseRouteChain(route);
  if (chain) return chain.route;
  const broadcast = parseOriginBroadcast(route);
  if (broadcast) return broadcast.route;
  const match = String(route || '').match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!)?\\d*$`));
  if (!match) return '';
  return promptHistoryRoute(match[1].toLowerCase(), match[2] || null, !!match[3]);
}

function promptHistoryDisplayRoute(route) {
  const chain = parseRouteChain(route);
  if (chain && !chain.complex) return promptHistoryRoute(chain.topic, chain.origin, chain.originFresh);
  if (chain) return chain.route;
  return normalizePromptHistoryRoute(route);
}

function lastPromptForFlowRoute(route) {
  const targetRoute = normalizePromptHistoryRoute(route).toLowerCase();
  if (!targetRoute) return '';
  for (const entry of promptHistory) {
    if (hiddenPromptKeys.has(promptHistoryDedupKey(entry))) continue;
    const { route: entryRoute, prompt } = splitPromptHistoryEntry(entry);
    if (normalizePromptHistoryRoute(entryRoute).toLowerCase() === targetRoute) return prompt;
  }
  return '';
}

function applyPromptHistoryEntry(entry) {
  const { route, prompt } = splitPromptHistoryEntry(entry);
  const loop = parseLoopRoute(route);
  if (loop) {
    applyRouteTarget(loop, prompt);
    return;
  }
  if (route) {
    const chain = parseRouteChain(route);
    if (chain) {
      setTopicChip(chain.topic, chain.origin, chain.originFresh, 0, {
        route: chain.route,
        chainTarget: chain.target,
        chainTargetFresh: chain.targetFresh,
        chainOperator: chain.operator,
        chainRounds: chain.rounds,
        chainTargetTopic: chain.targetTopic,
        flowOrigins: chain.origins,
      });
    }
    const broadcast = !chain ? parseOriginBroadcast(route) : null;
    if (broadcast) {
      setTopicChip(broadcast.topic, null, false, 0, {
        route: broadcast.route,
        broadcastAgents: broadcast.agents,
      });
    }
    const match = route.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!(?:(\\d+))?)?$`));
    if (!chain && !broadcast && match) {
      setTopicChip(
        match[1].toLowerCase(),
        match[2] || null,
        !!match[3],
        0,
      );
    }
  }
  input.value = prompt;
  input.setSelectionRange(prompt.length, prompt.length);
  resizeComposer();
}

function routeFromParsedInput(parsed) {
  if (parsed.loopRoute) return parsed.loopRoute;
  if (parsed.route) return parsed.route;
  return promptHistoryRoute(parsed.topic, parsed.agent, parsed.adhoc);
}

function currentPromptHistoryRoute() {
  if (!stickyChip) return '';
  if (stickyChip.loopRoute) return stickyChip.loopRoute;
  if (stickyChip.route) return stickyChip.route;
  return promptHistoryRoute(stickyChip.topic, stickyChip.agent, stickyChip.adhoc);
}

function matchingPromptHistory(value, limit = 8) {
  const prefix = value.trimStart().toLowerCase();
  if (!prefix) return dedupePromptHistoryEntries(promptHistory.filter(e => !hiddenPromptKeys.has(promptHistoryDedupKey(e)))).slice(0, limit);

  const currentRoute = currentPromptHistoryRoute().toLowerCase();
  const seen = new Set();
  return promptHistory
    .map((entry, recency) => ({ entry, recency, ...splitPromptHistoryEntry(entry) }))
    .filter(item => !hiddenPromptKeys.has(promptHistoryDedupKey(item.entry)) && item.prompt.toLowerCase().startsWith(prefix))
    .sort((a, b) => {
      const aCurrent = normalizePromptHistoryRoute(a.route).toLowerCase() === currentRoute;
      const bCurrent = normalizePromptHistoryRoute(b.route).toLowerCase() === currentRoute;
      return Number(bCurrent) - Number(aCurrent) || a.recency - b.recency;
    })
    .filter(item => {
      const key = promptHistoryDedupKey(item.entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit)
    .map(item => item.entry);
}

const FAVORITE_PROMPTS_KEY = 'squid_favorite_prompts';

let favoritePrompts = getLegacyFavoritePrompts();
let openStashQuery = null;

function getFavoritePrompts() {
  return favoritePrompts;
}

function getLegacyFavoritePrompts() {
  const favorites = readHistoryStorage(FAVORITE_PROMPTS_KEY, []);
  return Array.isArray(favorites) ? favorites.filter(entry => typeof entry === 'string' && entry.trim()) : [];
}

function renderPromptStash(tab = null, { query = null, scrollTop } = {}) {
  const favorites = getFavoritePrompts();
  const prefix = query?.trimStart().toLowerCase() || '';
  const matchingFavorites = favorites.filter(entry =>
    !prefix || (splitPromptHistoryEntry(entry).prompt || entry).toLowerCase().startsWith(prefix));
  const recentEntries = matchingPromptHistory(query || '', query === null ? Infinity : 8);
  if (prefix && !recentEntries.length && !matchingFavorites.length) {
    hideAutocomplete();
    return;
  }
  tab ??= prefix && !recentEntries.length ? 'favorites' : 'recent';
  const entries = tab === 'favorites' ? matchingFavorites : recentEntries;
  const items = promptHistoryAutocompleteItems(entries);
  const selection = items.length && query !== null ? 0 : -1;
  _acRender(items, 'Prompt Stash', selection, tab, query);
  const list = acEl.querySelector('.ac-list');
  list.scrollTop = scrollTop ?? list.scrollHeight;
}

function promptHistoryAutocompleteItems(entries) {
  const favoriteKeys = new Set(getFavoritePrompts().map(promptHistoryDedupKey));
  return entries.map(ph => {
    const { route, prompt } = splitPromptHistoryEntry(ph);
    const promptText = prompt || ph;
    const routeKey = normalizePromptHistoryRoute(route);
    const displayRouteKey = promptHistoryDisplayRoute(routeKey);
    const routeHtml = routeKey ? _acRouteHtml(displayRouteKey) : '';
    return {
      label: `<span class="ac-history-prompt">${escapeHtml(promptText)}</span>`,
      labelClass: 'ac-prompt-label',
      rowClass: 'ac-prompt-row',
      promptText,
      insert: promptText,
      trail: false,
      deletePromptEntry: ph,
      favorite: favoriteKeys.has(promptHistoryDedupKey(ph)),
      ...(routeHtml ? {
        routeHtml,
        routeSwitchLabel: `Use prompt and switch to ${displayRouteKey}`,
        routeSwitchEntry: `${displayRouteKey} ${promptText}`,
      } : {}),
    };
  });
}

function parseHistoryRouteTarget(route) {
  const loop = parseLoopRoute(route);
  if (loop) return loop;
  const chain = parseRouteChain(route);
  if (chain) {
    return {
      topic: chain.topic,
      agent: chain.origin,
      adhoc: chain.originFresh,
      lookback: 0,
      route: chain.route,
      chainTarget: chain.target,
      chainTargetFresh: chain.targetFresh,
      chainOperator: chain.operator,
      chainRounds: chain.rounds,
      chainTargetTopic: chain.targetTopic,
      flowOrigins: chain.origins,
    };
  }
  const broadcast = parseOriginBroadcast(route);
  if (broadcast) {
    return {
      topic: broadcast.topic,
      agent: null,
      adhoc: false,
      lookback: 0,
      route: broadcast.route,
      broadcastAgents: broadcast.agents,
    };
  }
  const match = String(route || '').match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!)?$`));
  if (!match) return null;
  return {
    topic: match[1].toLowerCase(),
    agent: match[2] || null,
    adhoc: !!match[3],
    lookback: 0,
  };
}

function applyRouteTarget(routeTarget, prompt = '') {
  if (!routeTarget) return;
  if (routeTarget.loopRoute) {
    input.value = prompt;
    setTopicChip(routeTarget.topic, routeTarget.agent, routeTarget.adhoc, routeTarget.lookback, routeTarget);
    input.setSelectionRange(prompt.length, prompt.length);
    resizeComposer();
    return;
  }
  setTopicChip(routeTarget.topic, routeTarget.agent, routeTarget.adhoc, routeTarget.lookback || 0, {
    route: routeTarget.route,
    chainTarget: routeTarget.chainTarget,
    chainTargetFresh: routeTarget.chainTargetFresh,
    chainOperator: routeTarget.chainOperator,
    chainRounds: routeTarget.chainRounds,
    chainTargetTopic: routeTarget.chainTargetTopic,
    broadcastAgents: routeTarget.broadcastAgents,
    flowOrigins: routeTarget.flowOrigins,
  });
  input.value = prompt;
  input.setSelectionRange(0, 0);
  resizeComposer();
}

function recentRouteHistoryEntries() {
  const promptRoutes = serverRouteEntries.map(entry => {
    const key = `${normalizePromptHistoryRoute(entry.route).toLowerCase()}\0${entry.prompt}`;
    return hiddenPromptKeys.has(key) ? { ...entry, prompt: '' } : entry;
  });
  for (const entry of promptHistory) {
    const { route, prompt } = splitPromptHistoryEntry(entry);
    if (!route) continue;
    const key = `${normalizePromptHistoryRoute(route).toLowerCase()}\0${prompt}`;
    if (hiddenPromptKeys.has(key)) continue;
    promptRoutes.push({ route, prompt, time: promptHistoryTimes.get(key) || 0 });
  }
  const promptsByRoute = new Map();
  promptRoutes.sort((a, b) => b.time - a.time);
  for (const { route, prompt } of promptRoutes) {
    if (!prompt) continue;
    const key = normalizePromptHistoryRoute(route).toLowerCase();
    if (!promptsByRoute.has(key)) promptsByRoute.set(key, prompt);
  }
  const entries = recentRoutes.map(({ key, value, updated_at }) => ({
    route: value, prompt: promptsByRoute.get(key) || '', time: updated_at,
  }));
  return entries.concat(promptRoutes).sort((a, b) => b.time - a.time);
}

function routeHistoryAutocompleteItems(currentRoute = '', lookback = 0) {
  const normalizedCurrent = normalizePromptHistoryRoute(currentRoute);
  const items = [];
  const seen = new Set();

  const addRoute = (route, prompt = '', current = false) => {
    const routeKey = normalizePromptHistoryRoute(route);
    const routeTarget = parseHistoryRouteTarget(routeKey);
    const dedupeKey = routeKey.toLowerCase();
    if (!routeKey || !routeTarget || seen.has(dedupeKey)) return;
    if (!current && hiddenRouteKeys.has(dedupeKey)) return;
    seen.add(dedupeKey);
    if (current && routeTarget.adhoc && !routeTarget.loopRoute) routeTarget.lookback = lookback;
    items.push({
      routeHtml: _acRouteHtml(routeKey),
      routeSwitchIcon: false,
      label: prompt ? `<span class="ac-history-prompt">${_acLastPrompt(prompt)}</span>` : '',
      labelClass: 'ac-prompt-label',
      rowClass: 'ac-prompt-row',
      insert: '',
      trail: false,
      routeTarget,
      routeHistory: true,
      routeKey,
      currentRoute: current,
      deleteRouteKey: current ? null : dedupeKey,
    });
  };

  addRoute(normalizedCurrent, '', true);
  for (const { route, prompt } of recentRouteHistoryEntries()) {
    addRoute(route, prompt);
  }
  return items;
}

function appendMatchingRouteHistoryItems(items, prefix, seenRoutes = null) {
  const lowerPrefix = String(prefix || '').toLowerCase();
  if (!lowerPrefix.startsWith('#')) return items;
  const seen = seenRoutes || new Set(items.map(item => {
    const route = item.routeTarget?.route || item.insert || '';
    return normalizePromptHistoryRoute(route).toLowerCase();
  }).filter(Boolean));

  for (const { route, prompt } of recentRouteHistoryEntries()) {
    const normalizedRouteKey = normalizePromptHistoryRoute(route);
    const historyKey = normalizedRouteKey.toLowerCase();
    if (hiddenRouteKeys.has(historyKey)) continue;
    const rawRouteKey = String(route || '').trim().replace(/\s+/g, '');
    const routeKey = [normalizedRouteKey, rawRouteKey]
      .find(candidate => candidate && candidate.toLowerCase().startsWith(lowerPrefix));
    if (!routeKey) continue;
    const dedupeKey = routeKey.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    const routeTarget = parseHistoryRouteTarget(routeKey);
    if (!routeTarget) continue;
    seen.add(dedupeKey);
    items.push({
      routeHtml: _acRouteHtml(routeKey),
      routeSwitchIcon: false,
      label: prompt ? `<span class="ac-history-prompt">${_acLastPrompt(prompt)}</span>` : '',
      labelClass: 'ac-prompt-label',
      rowClass: 'ac-prompt-row',
      insert: routeKey,
      trail: false,
      routeTarget,
      deleteRouteKey: historyKey,
    });
  }
  return items;
}

function composerHasOnlyRoute() {
  const value = input.value.trim();
  if (!value || parseLoopRoute(value)) return true;
  return new RegExp(`^#${TOPIC_SLUG_SRC}(?:@${AGENT_SLUG_SRC})?(?:!\\d*)?$`).test(value) || !!parseRouteChain(value) || !!parseOriginBroadcast(value);
}

function composerRouteForRouteHistory() {
  const value = input.value.trim();
  if (value) {
    const loop = parseLoopRoute(value);
    if (loop) return loop.loopRoute;
    const chain = parseRouteChain(value);
    if (chain) return chain.route;
    const broadcast = parseOriginBroadcast(value);
    if (broadcast) return broadcast.route;
    return routeFromParsedInput(parseInput(value));
  }
  return currentPromptHistoryRoute();
}

function openRouteHistoryAutocomplete(direction, currentRoute = composerRouteForRouteHistory(), lookback = 0) {
  const items = routeHistoryAutocompleteItems(currentRoute, lookback);
  if (!items.length) return false;
  const currentIndex = Math.max(0, items.findIndex(item => item.currentRoute));
  _acRender(items, 'Routes');
  if (direction === 'previous') {
    acSel = Math.min(currentIndex + 1, acItems.length - 1);
  } else if (direction === 'next') {
    acSel = Math.max(currentIndex - 1, 0);
  } else {
    acSel = currentIndex;
  }
  _acHighlight();
  if (direction) _acPreview();
  return true;
}

function refreshOpenRouteHistory() {
  if (!acOpen || !acItems[0]?.routeHistory) return;
  const current = acItems.find(item => item.currentRoute);
  const items = routeHistoryAutocompleteItems(current?.routeKey || '', current?.routeTarget.lookback);
  if (items.length === acItems.length && items.every((item, index) =>
    item.routeHtml === acItems[index].routeHtml && item.label === acItems[index].label &&
    item.routeKey === acItems[index].routeKey
  )) return;

  const selectedKey = acItems[acSel]?.routeKey;
  const selectedIndex = items.findIndex(item => item.routeKey === selectedKey);
  const currentIndex = items.findIndex(item => item.currentRoute);
  const nextIndex = selectedIndex >= 0 ? selectedIndex : Math.max(0, currentIndex);
  if (selectedIndex < 0 && !editingExpandedSlug) {
    if (current) applyRouteTarget(current.routeTarget, input.value);
    else clearTopicChip();
  }
  _acRender(items, 'Routes', nextIndex);
}

function readHistoryStorage(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function forgetLocalHistoryHide(storageKey, key) {
  const keys = readHistoryStorage(storageKey, []);
  localStorage.setItem(storageKey, JSON.stringify(keys.filter(item => item !== key)));
}

function queueComposerHistory(kind, key, value, hidden, { submitted = false, importFavorite = false } = {}) {
  const id = JSON.stringify([kind, key]);
  const outbox = readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {});
  const known = serverComposerHistory.find(item => item.kind === kind && item.key === key);
  const previous = Math.max(known?.updated_at || 0, outbox[id]?.updated_at || 0, lastComposerHistoryWrite);
  const updated_at = lastComposerHistoryWrite = Math.max(Date.now(), previous + 1);
  const pending = outbox[id];
  const queuedValue = !hidden && !value && pending && !pending.hidden ? pending.value : value;
  outbox[id] = { kind, key, value: queuedValue, hidden, updated_at };
  if (importFavorite) outbox[id].import_favorite = true;
  if (submitted) {
    outbox[id].submission_id = globalThis.crypto?.randomUUID?.()
      || `${updated_at}-${Math.random().toString(36).slice(2)}`;
  }
  localStorage.setItem(COMPOSER_HISTORY_OUTBOX_KEY, JSON.stringify(outbox));
  applyComposerHistory();
  scheduleComposerHistoryRefresh();
}

function recordHistoryRoute(route) {
  const value = normalizePromptHistoryRoute(route);
  if (!value) return;
  const key = value.toLowerCase();
  if (hiddenRouteKeys.has(key)) forgetLocalHistoryHide(HIDDEN_ROUTES_KEY, key);
  queueComposerHistory('route', key, value, false);
}

function applyComposerHistory() {
  const states = new Map(serverComposerHistory.map(item => [JSON.stringify([item.kind, item.key]), item]));
  for (const [id, item] of Object.entries(readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {}))) {
    const stored = states.get(id);
    if (!stored || item.submission_id || (!item.import_favorite && item.updated_at >= stored.updated_at)) states.set(id, item);
  }
  hiddenRouteKeys.clear();
  for (const key of readHistoryStorage(HIDDEN_ROUTES_KEY, [])) hiddenRouteKeys.add(key);
  hiddenPromptKeys = new Set(readHistoryStorage(HIDDEN_PROMPTS_KEY, []));
  const times = readHistoryStorage(STASHED_PROMPT_TIMES_KEY, {});
  const localPrompts = new Map(getStashedPrompts().map(text => [promptHistoryDedupKey(text), text]));
  const entries = Array.from(localPrompts, ([key, text]) => ({ text, time: times[key] || 0 }))
    .concat(serverPromptEntries);
  const routes = [];
  const favorites = new Map(getLegacyFavoritePrompts().map(text => [promptHistoryDedupKey(text), { value: text, updated_at: 0 }]));
  for (const item of states.values()) {
    if (item.kind === 'favorite') {
      if (item.hidden) favorites.delete(item.key);
      else if (item.value) favorites.set(item.key, item);
      continue;
    }
    const hides = item.kind === 'route' ? hiddenRouteKeys : hiddenPromptKeys;
    if (item.hidden) hides.add(item.key);
    else {
      hides.delete(item.key);
      if (item.value && item.kind === 'route') routes.push(item);
      if (item.value && item.kind === 'prompt') entries.push({ text: item.value, time: item.updated_at });
    }
  }
  favoritePrompts = [...favorites.values()]
    .sort((a, b) => b.updated_at - a.updated_at)
    .map(item => item.value);
  recentRoutes = routes.sort((a, b) => b.updated_at - a.updated_at);
  entries.sort((a, b) => b.time - a.time);
  promptHistoryTimes = new Map(entries.map(({ text, time }) => [promptHistoryDedupKey(text), time]).reverse());
  promptHistory = mergePromptHistory(entries
    .map(({ text }) => localPrompts.get(promptHistoryDedupKey(text)) || text)
    .filter(text => !hiddenPromptKeys.has(promptHistoryDedupKey(text))));
}

function scheduleComposerHistoryRefresh() {
  if (composerHistoryRefreshTimer !== null) return;
  composerHistoryRefreshTimer = setTimeout(() => {
    composerHistoryRefreshTimer = null;
    if (promptHistoryLoading) composerHistoryRefreshPending = true;
    else void loadPromptHistory();
  }, 250);
}

function restoreComposerHistorySnapshot() {
  const cached = readHistoryStorage(COMPOSER_HISTORY_SNAPSHOT_KEY, []);
  if (Array.isArray(cached)) serverComposerHistory = cached;
  applyComposerHistory();
}

function cacheComposerHistorySnapshot(history) {
  try {
    localStorage.setItem(COMPOSER_HISTORY_SNAPSHOT_KEY, JSON.stringify(history));
    return true;
  } catch {
    return false;
  }
}

async function initPromptHistory(draft) {
  if (draft) { input.value = draft; resizeComposer(); }
  restoreComposerHistorySnapshot();
  await loadPromptHistory();
}

function migrateLegacyFavoritePrompts() {
  const legacy = getLegacyFavoritePrompts();
  if (!legacy.length) return;
  const knownKeys = new Set(
    [...serverComposerHistory, ...Object.values(readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {}))]
      .filter(item => item.kind === 'favorite')
      .map(item => item.key),
  );
  for (const text of legacy.slice().reverse()) {
    const key = promptHistoryDedupKey(text);
    if (knownKeys.has(key)) continue;
    queueComposerHistory('favorite', key, text, false, { importFavorite: true });
    knownKeys.add(key);
  }
  localStorage.removeItem(FAVORITE_PROMPTS_KEY);
}

async function loadPromptHistory() {
  if (promptHistoryLoading) return;
  promptHistoryLoading = true;
  try {
    const sent = [];
    for (const [id, item] of Object.entries(readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {}))) {
      const result = await fetch('/prompts/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
        signal: AbortSignal.timeout(8000),
      });
      if (!result.ok) break;
      sent.push([id, item.updated_at]);
    }
    const res = await fetch('/prompts/recent?limit=200', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const data = await res.json();
    if (!Array.isArray(data.items)) return;
    if (data.agents && typeof data.agents === 'object') {
      mergeAgentCache(Object.values(data.agents));
    }
    serverPromptEntries = Array.isArray(data.entries)
      ? data.entries.map(entry => ({ text: entry.text, time: Date.parse(entry.created_at) || 0 }))
      : data.items.map(text => ({ text, time: 0 }));
    if (Array.isArray(data.routes)) {
      serverRouteEntries = data.routes.map(({ route, prompt, created_at }) => ({
        route, prompt: (prompt || '').trim(), time: Date.parse(created_at) || 0,
      }));
    }
    if (Array.isArray(data.history)) {
      serverComposerHistory = data.history;
      if (cacheComposerHistorySnapshot(data.history) && sent.length) {
        const outbox = readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {});
        for (const [id, timestamp] of sent) {
          if (outbox[id]?.updated_at === timestamp) delete outbox[id];
        }
        localStorage.setItem(COMPOSER_HISTORY_OUTBOX_KEY, JSON.stringify(outbox));
      }
    }
    const previousFavorites = JSON.stringify(getFavoritePrompts());
    if (Array.isArray(data.history)) migrateLegacyFavoritePrompts();
    applyComposerHistory();
    const firstLoad = !promptHistoryLoaded;
    promptHistoryLoaded = true;
    const stashTab = acEl.querySelector('[data-stash-tab][aria-pressed="true"]')?.dataset.stashTab;
    if (acOpen && stashTab && previousFavorites !== JSON.stringify(getFavoritePrompts())) {
      const hadStashFocus = acEl.contains(document.activeElement);
      renderPromptStash(stashTab, { query: openStashQuery, scrollTop: acEl.querySelector('.ac-list').scrollTop });
      if (hadStashFocus) {
        const activeTab = acOpen ? acEl.querySelector('[data-stash-tab][aria-pressed="true"]') : null;
        (activeTab || input).focus();
      }
    } else if (acItems[0]?.routeHistory) refreshOpenRouteHistory();
    else if (firstLoad && input.value.trim() && acSel < 0) updateAutocomplete();
  } catch { /* Keep local entries and queued writes until the next refresh. */ }
  finally {
    promptHistoryLoading = false;
    if (composerHistoryRefreshPending) {
      composerHistoryRefreshPending = false;
      scheduleComposerHistoryRefresh();
    }
  }
}

async function loadSearchResults() {
  if (!searchActive || !searchState) return;
  const generation = ++searchLoadGeneration;
  refreshContextIndicators({ force: true });

  const searchRole = promptOnlyHistory ? 'user' : 'assistant';
  let url = `/search?limit=100&q=${encodeURIComponent(searchState.keywords)}&role=${searchRole}&operator=${searchState.operator || 'and'}`;
  if (bookmarkOnlyHistory) url += '&bookmarked=true';
  if (badOnlyHistory) url += '&marked_bad=true';
  if (searchState.topic) url += `&topic=${encodeURIComponent(searchState.topic)}`;
  if (searchState.topicSubtree) url += '&topic_subtree=true';
  if (searchState.agent) url += `&agent=${encodeURIComponent(searchState.agent)}`;
  if (searchState.adhoc !== null && searchState.adhoc !== undefined) url += `&adhoc=${searchState.adhoc}`;
  if (searchState.flow_route) url += `&flow_route=${encodeURIComponent(searchState.flow_route)}`;

  let data;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return;
  }

  // A newer search or an exit invalidates every older response.
  if (generation !== searchLoadGeneration || !searchActive || !searchState) return;

  const items = data?.items;
  if (!Array.isArray(items)) return;

  const kws = searchState.keywords.trim().split(/\s+/).filter(Boolean);
  const fragment = document.createDocumentFragment();
  for (const item of [...items].reverse()) {
    if (!item.content && !item.prompt) continue;
    if (item.status === 'pending') continue;
    let el;
    if (promptOnlyHistory) {
      el = appendPromptOnlyHistoryItem(item, fragment);
    } else {
      el = appendHistoryItem(item, fragment);
    }
    if (el) highlightTextNodes(el, kws);
  }
  [...fragment.children].forEach(el => el.classList.add('search-result-item'));
  messages.appendChild(fragment);
  refreshDateDividers();

  if (items.length === 0) {
    const noResult = document.createElement('div');
    noResult.className = 'cmd-feedback search-no-results';
    noResult.textContent = `No results for "${searchState.keywords}"`;
    messages.appendChild(noResult);
  } else if (items.length >= 100) {
    const cap = document.createElement('div');
    cap.className = 'cmd-feedback search-no-results';
    cap.textContent = 'Showing top 100 results — add keywords to narrow.';
    messages.appendChild(cap);
  }
  messages.scrollTop = messages.scrollHeight;
  refreshContextIndicators({ force: true });
}

// ── live chat ────────────────────────────────────────────────────────────────

// All Squid-owned commands. Shown in the / autocomplete popup.
// args:true = takes optional args (insert into input); args:false = execute directly on select.
const LOGIN_HARNESSES = new Set(['claudecode', 'codex', 'cursor', 'antigravity', 'opencode']);

const SQUID_COMMANDS = [
  { name: 'clear',        desc: 'clear session — next message starts fresh',         args: false },
  { name: 'stop',         desc: 'kill running process for current topic',             args: false },
  { name: 'stopall',      desc: 'kill + drain queue for current topic',               args: false },
  { name: 'deq',          desc: 'drain queue (deq N removes Nth item)',               args: true  },
  { name: 'restart',      desc: 'restart the squid server — kills any in-flight prompts (confirms first)', args: false },
  { name: 'refresh',      desc: 'hard refresh this browser tab — clears cache, server untouched', args: false },
  { name: 'f', alias: 'filter', desc: 'filter — e.g. /f #topic  ·  /f #topic*  ·  /f @agent!  ·  /f reset', args: true },
  { name: 's', alias: 'search', desc: 'search — e.g. /s #topic kw  ·  /s #topic* kw  ·  /s @agent! kw  ·  /s #all kw', args: true },
  { name: 'jump', alias: 'j', desc: 'jump to message or flow id — e.g. /jump 12345 · /jump flow:71', args: true },
  { name: 'bookmarks', alias: 'bm', desc: 'toggle bookmarked responses only',         args: false },
  { name: 'bad',        desc: 'toggle marked bad responses only',                     args: false },
  { name: 'prompts',     desc: 'toggle user prompts only',                            args: false },
  { name: 'status',       desc: 'show active processes panel',                        args: false },
  { name: 'login', desc: 'sign in to the selected agent', args: true },
  { name: 'help',         desc: 'show help panel',                                    args: false },
  { name: 'remote',       desc: 'show QR code for mobile / tablet access',            args: false },
  { name: 'pair',         desc: 'pair a browser for Shore remote access (QR code)',   args: false },
];

function parseCommand(message) {
  const trimmed = message.trim();
  if (!trimmed.startsWith('/')) return null; // commands must be slash-prefixed
  const t = trimmed.slice(1);
  if (/^restart$/i.test(t))      return { command: 'restart' };
  if (/^refresh$/i.test(t))      return { command: 'refresh' };
  if (/^stop$/i.test(t))         return { command: 'stop' };
  if (/^stopall$/i.test(t))      return { command: 'stopall' };
  if (/^clear$/i.test(t))        return { command: 'clear' };
  if (/^(?:bookmarks|bm)$/i.test(t)) return { command: 'bookmarks' };
  if (/^bad$/i.test(t))          return { command: 'bad' };
  if (/^prompts$/i.test(t))      return { command: 'prompts' };
  if (/^status$/i.test(t))       return { command: 'status' };
  if (/^help$/i.test(t))         return { command: 'help' };
  if (/^remote$/i.test(t))       return { command: 'remote' };
  if (shoreEnabled && /^pair$/i.test(t))         return { command: 'pair' };
  const mf = t.match(/^(?:f|filter)(?:\s+([\s\S]*))?$/i);
  if (mf) {
    const args = (mf[1] || '').trim();
    if (/^reset$/i.test(args)) return { command: 'filter_reset' };
    if (args && parseScopeInput(args) === null) return null;
    return { command: 'filter', args };
  }
  const m = t.match(/^deq(?:\s+(-?\d+))?$/i);
  if (m) return { command: 'deq', pos: m[1] != null ? parseInt(m[1]) : null };
  const mfj = t.match(/^(?:j|jump)\s+flow:\s*(\S+)$/i);
  if (mfj) return { command: 'jump', flowRunId: mfj[1] };
  const mj = t.match(/^(?:j|jump)\s+(?:msg:\s*)?(\d+)$/i);
  if (mj) return { command: 'jump', msgId: parseInt(mj[1], 10) };
  const ms = t.match(/^s(?:earch)?(?:\s+([\s\S]*))?$/i);
  if (ms) return { command: 'search', args: (ms[1] || '').trim() };
  const ml = t.match(/^login(?:\s+(\S+))?$/i);
  if (ml) return { command: 'login', harness: (ml[1] || '').toLowerCase() };
  return null;
}

async function handleCommand(cmd, topic, agent, adhoc = false, lookback = 0, opts = {}) {
  if (cmd.command === 'status') {
    toggleProcPopup();
    return;
  }
  if (cmd.command === 'help') {
    openHelp();
    return;
  }
  if (cmd.command === 'remote') {
    openConnectModal('tailscale');
    return;
  }
  if (cmd.command === 'pair') {
    openConnectModal('agentsquid');
    return;
  }
  if (cmd.command === 'login') {
    const selectedAgent = agent || stickyChip?.agent;
    const aliases = { agy: 'antigravity', claude: 'claudecode' };
    let harness = aliases[cmd.harness] || cmd.harness;
    let provider = null;
    if (selectedAgent) {
      try {
        const response = await fetch('/config/agents', { cache: 'no-store' });
        if (!response.ok) throw new Error('Agent settings unavailable');
        const selected = (await response.json()).find(item => item.name === selectedAgent);
        if (!selected?.harness || typeof selected.dedicated_login !== 'boolean') {
          throw new Error('Agent login target unavailable');
        }
        harness ||= selected.harness;
        if (harness === selected.harness && selected.dedicated_login) {
          if (!selected.provider) throw new Error('Provider login target unavailable');
          provider = selected.provider;
        }
      } catch {
        showToast('Could not resolve the selected agent’s login target');
        return;
      }
    }
    if (!harness || !HARNESS_LABELS[harness]) {
      showToast('Usage: /login [claude|codex|cursor|opencode|agy]');
      return;
    }
    openAuthPanel(harness, null, { provider });
    return;
  }
  if (cmd.command === 'refresh') {
    doRefresh();
    return;
  }
  if (cmd.command === 'prompts') {
    togglePromptOnlyHistory();
    return;
  }
  if (cmd.command === 'bookmarks') {
    toggleBookmarkOnlyHistory();
    return;
  }
  if (cmd.command === 'bad') {
    toggleBadOnlyHistory();
    return;
  }
  if (cmd.command === 'restart') {
    await restartServer();
    return;
  }
  if (cmd.command === 'filter') {
    const scope = parseScopeInput(cmd.args);
    if (scope === null) {
      showCmdFeedback('Usage: /f [#topic[*][@agent[!|*]] | #topic@agent>@agent | @agent[!|*] | reset]');
      return;
    }
    if (!scope && hasHistoryFilterScope()) clearFilter();
    else if (scope?.flow_route) filterByFlowRoute(scope.flow_route);
    else if (scope) applyHistoryFilter(scope);
    else if (agent) applyHistoryFilter({ topic, agent, adhoc });
    else applyHistoryFilter({ topic, agent: null, adhoc: null });
    return;
  }
  if (cmd.command === 'filter_reset') {
    clearFilter();
    return;
  }

  if (cmd.command === 'search') {
    if (!cmd.args) {
      showCmdFeedback('Usage: /s [#topic[*][@agent[!|*]] | #topic@agent>@agent | @agent[!|*] | #all] keywords…');
      return;
    }
    startSearch(cmd.args);
    return;
  }

  if (cmd.command === 'jump') {
    await jumpToMessage(cmd.msgId || null, cmd.flowRunId || null);
    return;
  }

  if (cmd.command === 'clear') {
    const routeTargets = opts.route ? _routePersistentSessionTargets(opts.route) : [];
    const clearTargets = opts.route ? routeTargets : [{ topic, agent }];
    if (!clearTargets.length) {
      showCmdFeedback(`${opts.route} — no persistent sessions to clear`);
      return;
    }
    const stoppingRows = await commandWouldStopRunningPrompt(cmd.command, topic, agent, opts.route ? clearTargets : null);
    if (stoppingRows.length) {
      const route = opts.route || (agent ? `#${topic}@${agent}` : `#${topic}`);
      const ok = await confirmRestartWithRunningPrompts(stoppingRows, {
        header: 'Clear Session',
        title: stoppingRows.length === 1 ? 'Running prompt will be stopped' : 'Running prompts will be stopped',
        copy: `Clearing ${route} will stop running session prompts in that scope before clearing.`,
        confirmLabel: 'Clear',
      });
      if (!ok) {
        showCmdFeedback(`${cmd.command} cancelled`);
        return;
      }
    }
    const feedbackEl = showCmdFeedback(`${cmd.command}…`);
    try {
      const cleared = [];
      let lastError = '';
      for (const target of clearTargets) {
        const body = { command: cmd.command, topic: target.topic };
        if (target.agent) body.agent = target.agent;
        const res = await fetch('/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json();
        if (!data.ok) { lastError = data.error || ''; continue; }
        const clearedAgent = data.agent || target.agent || null;
        clearCachedSessionId(target.topic, clearedAgent);
        _setKnownSessionTurnCount(target.topic, clearedAgent, 0);
        cleared.push(clearedAgent ? `#${target.topic}@${clearedAgent}` : `#${target.topic}`);
      }
      if (!cleared.length) { feedbackEl.textContent = `${cmd.command} failed: ${lastError}`; return; }
      if (opts.route) refreshRouteTurnCounts(opts.route, { force: true });
      if (pinPanel.classList.contains('open')) renderPinPanel();
      feedbackEl.textContent = `${cleared.join(', ')} — session${cleared.length === 1 ? '' : 's'} cleared`;
    } catch {
      feedbackEl.textContent = `${cmd.command} — request failed`;
    }
    return;
  }

  const label = cmd.command === 'deq'
    ? `deq${cmd.pos != null ? ' ' + cmd.pos : ''}`
    : cmd.command;
  const feedbackEl = showCmdFeedback(`${label}…`);

  try {
    const body = { command: cmd.command, topic, source: `slash_${cmd.command}` };
    if (agent && (cmd.command === 'stop' || cmd.command === 'stopall')) body.agent = agent;
    if (cmd.command === 'stop' || cmd.command === 'stopall') body.adhoc = adhoc || null;
    if (cmd.pos != null) body.pos = cmd.pos;
    const res = await fetch('/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) { feedbackEl.textContent = `${label} failed`; return; }

    const detail = cmd.command === 'stop'    ? `#${topic} — killed ${data.killed}`
                 : cmd.command === 'stopall' ? `#${topic} — killed ${data.killed}, drained ${data.drained}`
                 : `#${topic} — drained ${data.drained}`;
    feedbackEl.textContent = `${label} ${detail}`;
  } catch {
    feedbackEl.textContent = `${label} — request failed`;
  }
}

async function commandWouldStopRunningPrompt(command, topic, agent, targets = null) {
  if (command !== 'clear') return [];
  const targetSet = Array.isArray(targets) && targets.length
    ? new Set(targets.map(t => `${t.topic}@${t.agent || '_'}`))
    : null;
  try {
    const res = await fetch('/processes');
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => {
      if (!row || isIdleProc(row)) return false;
      if (targetSet) {
        if (!targetSet.has(`${row.topic}@${row.agent || '_'}`)) return false;
      } else if (row.topic !== topic) return false;
      if (Boolean(row.adhoc)) return false;
      if (!targetSet && agent && row.agent !== agent) return false;
      return true;
    });
  } catch {
    return [];
  }
}

async function runningPromptsForRestart() {
  try {
    const res = await fetch('/processes');
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && !isIdleProc(row));
  } catch {
    return [];
  }
}

// Shared by /restart and the "Restart Server" menu item: confirms if prompts
// are actively running (they'd be killed), asks the backend to restart, then
// polls /health and hard-refreshes this tab once it's back.
async function restartServer() {
  const runningPrompts = await runningPromptsForRestart();
  const canUpgrade = _canInstallOnRestart && _updateInfo;
  let upgrade = canUpgrade && _updatesInstallOnRestart === 'always';
  let ok = true;
  if (runningPrompts.length) {
    ok = await confirmRestartWithRunningPrompts(runningPrompts);
  }
  if (ok && canUpgrade && _updatesInstallOnRestart === 'ask') {
    const choice = await confirmRestartWithRunningPrompts([], {
      header: 'Update AgentSquid',
      title: `AgentSquid v${_updateInfo.latest} is available`,
      copy: `Upgrade from v${_updateInfo.current} before restarting?`,
      confirmLabel: 'Upgrade and Restart',
      confirmResult: 'upgrade',
      secondaryLabel: 'Restart Without Upgrading',
      secondaryResult: 'restart',
    });
    ok = !!choice;
    upgrade = choice === 'upgrade';
  }
  if (!ok) {
    showCmdFeedback('restart cancelled');
    return;
  }
  const feedbackEl = showCmdFeedback(upgrade ? 'upgrading…' : 'restart…');
  try {
    const beforeBootTime = await fetch('/health')
      .then(r => r.ok ? r.json() : null)
      .then(health => health?.boot_time || null)
      .catch(() => null);
    const res = await fetch('/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'restart', topic: 'default', upgrade }),
    });
    const data = await res.json();
    if (!data.ok) { feedbackEl.textContent = upgrade ? `upgrade failed — ${data.error || 'restart cancelled'}` : 'restart failed'; return; }
    feedbackEl.textContent = 'restarting…';
    // Re-exec keeps the same PID, and the old process may answer briefly
    // after accepting the command. Wait for the new BOOT_TIME rather than
    // treating the first successful health response as a completed restart.
    let sawDown = false;
    const poll = async () => {
      try {
        const r = await fetch('/health');
        if (r.ok) {
          const health = await r.json();
          if (sawDown || (beforeBootTime && health.boot_time !== beforeBootTime)) {
            doRefresh();
            return;
          }
        } else {
          sawDown = true;
        }
      } catch { sawDown = true; }
      setTimeout(poll, 500);
    };
    setTimeout(poll, 800);
  } catch {
    feedbackEl.textContent = 'restart — request failed';
  }
}

function confirmRestartWithRunningPrompts(rows, {
  header = 'Restart Squid',
  title = 'Running prompts will be stopped',
  copy = 'Restarting now will stop these active prompts before the server restarts.',
  confirmLabel = 'Restart',
  confirmResult = true,
  secondaryLabel = null,
  secondaryResult = false,
} = {}) {
  return new Promise(resolve => {
    const modal = document.getElementById('restart-modal');
    const list = document.getElementById('restart-modal-processes');
    const confirmBtn = document.getElementById('restart-modal-confirm');
    const secondaryBtn = document.getElementById('restart-modal-secondary');
    document.querySelector('#restart-modal .settings-label').textContent = header;
    document.getElementById('restart-modal-title').textContent = title;
    document.getElementById('restart-modal-copy').textContent = copy;
    confirmBtn.textContent = confirmLabel;
    if (secondaryLabel) {
      secondaryBtn.textContent = secondaryLabel;
      secondaryBtn.hidden = false;
      secondaryBtn.disabled = false;
    } else {
      secondaryBtn.hidden = true;
      secondaryBtn.textContent = '';
    }
    const close = (ok) => {
      modal.classList.remove('open');
      resolve(ok);
    };
    list.innerHTML = rows.map(row => {
      const route = `#${escapeHtml(row.topic || 'default')}${row.agent ? `@${escapeHtml(row.agent)}` : ''}${row.adhoc ? '!' : ''}`;
      const preview = escapeHtml(row.prompt_preview || `message #${row.msg_id || ''}`.trim());
      const duration = row.duration_s != null ? `${escapeHtml(String(row.duration_s))}s` : '';
      return `<div class="restart-process-row">
        <span class="proc-dot"></span>
        <span class="restart-process-route">${route}</span>
        <span class="restart-process-preview">${preview}${duration ? ` · ${duration}` : ''}</span>
      </div>`;
    }).join('');
    confirmBtn.disabled = false;
    modal.classList.add('open');
    confirmBtn.focus();
    modal._resolveRestart = close;
    modal._confirmRestartResult = confirmResult;
    modal._secondaryRestartResult = secondaryResult;
  });
}

function closeRestartModal(ok = false) {
  const modal = document.getElementById('restart-modal');
  if (!modal) return;
  const resolve = modal._resolveRestart;
  modal._resolveRestart = null;
  modal._confirmRestartResult = true;
  modal._secondaryRestartResult = false;
  modal.classList.remove('open');
  if (resolve) resolve(ok);
}

function confirmAgentSessionClear(agentName, topics) {
  return new Promise(resolve => {
    const modal = document.getElementById('agent-session-modal');
    const confirmBtn = document.getElementById('agent-session-confirm');
    const title = document.getElementById('agent-session-modal-title');
    const copy = document.getElementById('agent-session-modal-copy');
    const topicList = document.getElementById('agent-session-modal-topics');
    title.textContent = `Save changes to "${agentName}"?`;
    copy.textContent = 'Changing runtime, model, effort, cwd, or sandboxed HOME will clear active sessions for this agent.';
    topicList.textContent = (topics || []).map(topic => `#${topic}`).join(', ');
    const close = (ok) => {
      modal.classList.remove('open');
      resolve(ok);
    };
    modal._resolveAgentSession = close;
    modal.classList.add('open');
    confirmBtn.focus();
  });
}

function closeAgentSessionModal(ok = false) {
  const modal = document.getElementById('agent-session-modal');
  if (!modal) return;
  const resolve = modal._resolveAgentSession;
  modal._resolveAgentSession = null;
  modal.classList.remove('open');
  if (resolve) resolve(ok);
}

function showCmdFeedback(text) {
  const el = document.createElement('div');
  el.className = 'cmd-feedback';
  el.textContent = text;
  messages.appendChild(el);
  messages.scrollTop = messages.scrollHeight;
  return el;
}

function resizeComposer() {
  if (currentView !== 'chat') return;
  input.style.height = '';
  if (input.value) input.style.height = `${input.scrollHeight}px`;
}

const composerError = document.getElementById('composer-error');

function reportComposerError(message) {
  composerError.hidden = !message;
  composerError.textContent = message;
}

input.addEventListener('input', () => reportComposerError(''));

const pendingCodeRoots = new Set();
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  reportComposerError('');
  // Resolve command availability before parseInput/parseCommand classify /pair.
  await featureFlags;
  const text = input.value.trim();
  const parsed = parseInput(text);
  if (parsed.loopError) {
    reportComposerError(parsed.loopError);
    return;
  }
  const { topic, agent, adhoc, lookback, route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, broadcastAgents, flowOrigins, message } = parsed;
  // An incomplete route falls back to plain message text in parseInput.
  if (editingExpandedSlug && text.startsWith('#') && message === text) return;
  editingExpandedSlug = false;
  expandedSlugEditToken++;
  if (!text) {
    if (acOpen && acItems[acSel]?.routeHistory) _acSelect(acSel);
    return;
  }
  commandEditRestore = null;
  if (!message) {
    recordHistoryRoute(routeFromParsedInput(parsed));
    input.value = '';
    saveComposerDraft();
    resizeComposer();
    hideAutocomplete();
    setTopicChip(topic, agent, adhoc, lookback, { loopRoute: parsed.loopRoute, route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, broadcastAgents, flowOrigins });
    return;
  }
  const cmd = parseCommand(message);
  if (cmd && parsed.loopPasses) {
    reportComposerError('Loops require an agent prompt.');
    return;
  }
  if (cmd) {
    input.value = '';
    resizeComposer();
    hideAutocomplete();
    saveComposerDraft();
    await handleCommand(cmd, topic, agent, adhoc, lookback, { route });
    // Re-set chip after topic-scoped commands so next message stays in context
    if (['clear', 'stop', 'stopall', 'deq'].includes(cmd.command) && (topic !== 'default' || agent)) {
      setTopicChip(topic, agent, adhoc, lookback, { route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, broadcastAgents, flowOrigins });
    }
    return;
  }
  const origins = broadcastAgents || flowOrigins;
  const targetTopics = origins?.map(origin => origin.topic) || [topic];
  const rootTopics = [...new Set(targetTopics.map(_memoryRootTopic))]
    .filter(root => !hasCodeRootsDecision(_knownMemoryMeta(root)));
  if (rootTopics.some(root => pendingCodeRoots.has(root))) return;
  const submittedChip = stickyChip;
  const searchLookbackItems = (searchActive || parsed.loopPasses) && adhoc && lookback > 0
    ? _allLookbackItems(adhoc, lookback).map(({ id, topic, agent, content }) => ({ id, topic, agent, content }))
    : null;
  const loopLookbackSelection = parsed.loopPasses && lookback > 0
    ? (_lookbackSelections.get(_lookbackSelectionKey(topic, lookback, agent)) ?? null) : undefined;
  const cartSnapshots = rootTopics.length || parsed.loopPasses
    ? new Map(targetTopics.map(target => [target, contextCartSnapshot(target)]))
    : null;
  // Record what was literally typed, not the canonical/reduced route —
  // canonicalization is for backend storage/dedup (flow_route) and chain
  // matching, not for what autocomplete/arrow-up recall should show back.
  // A sticky chip has no route text in `text` at all (the composer holds
  // only the free-text message then), so that case still has to
  // reconstruct from the chip's own (already-canonical) route.
  const historyEntry = parsed.loopRoute ? `${parsed.loopRoute} ${message}`
    : !stickyChip ? text : (route ? `${route} ${message}` : formatPromptHistoryEntry(topic, agent, adhoc, lookback, message));
  if (rootTopics.length) {
    if (searchActive) clearSearch();
    rootTopics.forEach(root => pendingCodeRoots.add(root));
    try {
      if (!await prepareCodeRoots(rootTopics, parsed)) return;
    } finally {
      rootTopics.forEach(root => pendingCodeRoots.delete(root));
    }
  }
  const sameComposer = stickyChip === submittedChip && input.value.trim() === text;
  if (sameComposer) {
    input.value = '';
    resizeComposer();
    hideAutocomplete();
    if (searchActive) clearSearch();
  }
  invalidateTopicsCache();
  invalidateTopicsManageCache();
  try {
    saveComposerDraft();
    recordPrompt(historyEntry, { submitted: true });
  } catch (error) {
    if (!(error instanceof DOMException) || !['QuotaExceededError', 'SecurityError'].includes(error.name)) throw error;
  }
  if (broadcastAgents || (flowOrigins && flowOrigins.length > 1)) {
    sendOriginBroadcast(text, { parsedInput: parsed, cartSnapshots, updateComposerRoute: sameComposer });
  } else {
    sendMessage(text, {
      parsedInput: parsed, searchLookbackItems, loopLookbackSelection, cartSnapshot: cartSnapshots?.get(topic),
      updateComposerRoute: sameComposer,
    });
  }
});

function fmtCtxLabel(adhoc, pinCount = 0, mem = false, sessionTurnCount = 0) {
  const sessionLabel = !adhoc && sessionTurnCount > 0 ? `sess ${sessionTurnCount}t` : 'sess';
  const parts = [adhoc ? 'adhoc' : sessionLabel];
  if (mem) parts.push('mem');
  if (pinCount > 0) parts.push(`${pinCount}p`);
  return parts.join(' · ');
}

function setCtxLabel(spanEl, adhoc, pinCount = 0, mem = false, sessionTurnCount = 0) {
  spanEl.textContent = `ctx: ${fmtCtxLabel(adhoc, pinCount, mem, sessionTurnCount)}`;
}

function setShellResultMetadata(spanEl, content) {
  const match = String(content || '').match(/\[exit (-?\d+) · ([\d.]+)s · cwd: ([^\n\]]+)\]\s*$/);
  if (!match) return;
  spanEl.dataset.shellExit = match[1];
  spanEl.dataset.shellElapsed = match[2];
  spanEl.dataset.shellCwd = match[3];
  spanEl.textContent = 'ctx: shell';
}

function shellResultOutput(content) {
  return String(content || '').replace(/(?:\n)?\[exit -?\d+ · [\d.]+s · cwd: [^\n\]]+\]\s*$/, '');
}

function addShellFooter(afterEl, timestamp, metadataEl) {
  if (!timestamp) return null;
  const elapsed = metadataEl?.dataset.shellElapsed || '';
  const exitCode = metadataEl?.dataset.shellExit || '';
  const cwd = metadataEl?.dataset.shellCwd || '';
  const el = document.createElement('div');
  el.className = 'msg-time shell-footer';

  const details = document.createElement('span');
  details.className = 'shell-footer-details';
  details.appendChild(document.createTextNode(fmtTime(timestamp)));
  if (elapsed) details.appendChild(document.createTextNode(` · ${elapsed}s`));
  if (exitCode) {
    const exitEl = document.createElement('span');
    exitEl.className = 'shell-footer-exit' + (exitCode === '0' ? '' : ' shell-footer-exit-error');
    exitEl.textContent = ` · exit ${exitCode}`;
    details.appendChild(exitEl);
  }
  el.appendChild(details);

  if (cwd) {
    const lastSlash = cwd.lastIndexOf('/');
    const dirPart = lastSlash >= 0 ? cwd.slice(0, lastSlash + 1) : '';
    const namePart = lastSlash >= 0 ? cwd.slice(lastSlash + 1) : cwd;
    const cwdEl = document.createElement('button');
    cwdEl.type = 'button';
    cwdEl.className = 'shell-footer-cwd';
    cwdEl.title = `Open ${cwd} in file viewer`;
    cwdEl.innerHTML = `<span class="shell-footer-path" dir="ltr"><span class="shell-footer-path-dir">${escapeHtml(dirPart)}</span><span class="shell-footer-path-name">${escapeHtml(namePart)}</span></span>`;
    cwdEl.addEventListener('click', () => openFileViewer(cwd));
    const separator = document.createElement('span');
    separator.className = 'shell-footer-separator';
    separator.textContent = '·';
    el.appendChild(separator);
    el.appendChild(cwdEl);
  }
  afterEl.after(el);
  return el;
}

const _lookbackSelections = new Map(); // Composer overrides are consumed on send.
function _lookbackSelectionKey(topic, lookback, routeAgent) {
  return JSON.stringify([topic, lookback, routeAgent || null]);
}
function _setLookbackSelected(topic, lookback, routeAgent, id, selected) {
  const key = _lookbackSelectionKey(topic, lookback, routeAgent);
  const previous = _lookbackSelections.get(key);
  const cleared = previous?.cleared ?? false;
  const ids = new Set(previous?.ids);
  if (selected === cleared) ids.add(id);
  else ids.delete(id);
  _lookbackSelections.set(key, { cleared, ids });
}
let _lastContextIndicatorKey = '';

function _allLookbackItems(adhoc, lookback) {
  if (!adhoc || lookback <= 0) return [];
  return [...document.querySelectorAll('#messages .history-item.assistant:not(.msg-thinking, .live-hidden)')]
    .filter(el => el.dataset.msgId && el.dataset.lookbackEligible !== 'false')
    .map(el => {
      const id = parseInt(el.dataset.msgId);
      return { id, el, topic: el.dataset.topic || 'default', agent: el.dataset.agent || null, session_id: el.dataset.sessionId || null, content: _messageBodyText(el) };
    })
    .sort((a, b) => a.id - b.id)
    .slice(-lookback);
}

function _messageBodyText(bubbleEl) {
  const bodyEls = [...bubbleEl.children].filter(el =>
    el.tagName === 'DIV'
    && !el.classList.contains('response-header')
    && !el.classList.contains('history-prompt-full')
  );
  return bodyEls[bodyEls.length - 1]?.innerText || '';
}

function _activeLookbackItems(topic, adhoc, lookback, routeAgent, items = _allLookbackItems(adhoc, lookback),
  selection = _lookbackSelections.get(_lookbackSelectionKey(topic, lookback, routeAgent))) {
  return items.filter(item =>
    !selection || selection.ids.has(item.id) === selection.cleared);
}

function updateInContextMarkers() {
  const singleTarget = _currentContextTarget();
  const broadcastAgents = singleTarget.loopRoute ? null : stickyChip?.broadcastAgents;
  const targets = broadcastAgents
    ? broadcastAgents.map(a => ({ topic: a.topic, agent: a.agent, adhoc: !!a.fresh }))
    : [singleTarget];

  // Each target's own session id + injected-into set — a bubble lights up if
  // it's in context for *any* currently active head, not just one derived
  // target (same "any head" rule as the pin-count badge — see updatePinCount).
  const perTargetCtx = targets.map(({ topic, agent, adhoc }) => {
    const taKey = `${topic}@${agent || '_'}`;
    const sid = (!adhoc && agent) ? (_sessionIds[taKey] || null) : null;
    const injected = sid ? (getInjectedInto()[sid] || []) : [];
    return { adhoc, sid, injected };
  });

  // Lookback selection is a single-target-only concept — broadcast heads
  // don't carry a numeric lookback.
  const lookbackItems = singleTarget ? _allLookbackItems(singleTarget.adhoc, singleTarget.lookback) : [];
  const activeItems = singleTarget
    ? _activeLookbackItems(singleTarget.topic, singleTarget.adhoc, singleTarget.lookback, singleTarget.routeAgent, lookbackItems) : [];
  const activeIdSet = new Set(activeItems.map(i => i.id));
  const lookbackWindowIds = new Set(lookbackItems.map(i => i.id));
  const selectedPinIds = new Set(targets.flatMap(({ topic, agent, adhoc }) =>
    _injectablePinnedIds(topic, agent, adhoc).map(Number)));
  const sendingPinIds = new Set();
  for (const target of targets) {
    for (const turn of pendingCartContextByRoute.get(contextCartRouteKey(target)) || []) {
      turn.pinIds.forEach(id => sendingPinIds.add(Number(id)));
    }
  }

  document.querySelectorAll('#messages .msg.assistant:not(.msg-thinking)').forEach(el => {
    const ctxSpan = el.querySelector('.user-ctx');
    const msgId = el.dataset.msgId ? parseInt(el.dataset.msgId) : null;

    // Orange dot = already in context (session continuity or prior
    // injection) for at least one active head, not "will inject."
    const inCtx = perTargetCtx.some(({ adhoc, sid, injected }) => {
      const wasInjected = !!(msgId && injected.includes(msgId));
      const sessionMatch = !adhoc && !!(sid && el.dataset.sessionId === sid);
      return sessionMatch || wasInjected;
    });
    const selectedForLookback = !!(singleTarget?.adhoc && activeIdSet.has(msgId));

    if (ctxSpan) {
      ctxSpan.classList.toggle('ctx-live', ctxSpan.dataset.shell !== 'true' && inCtx);
      ctxSpan.classList.remove('ctx-injected');
    }

    const pinBtn = el.querySelector('.msg-pin-btn');
    const sendingPin = pinBtn?.classList.contains('pinned') && sendingPinIds.has(msgId);
    el.classList.toggle('pinned-sel', sendingPin || (selectedPinIds.has(msgId) && !lookbackWindowIds.has(msgId)));
    el.classList.toggle('lookback-sel', selectedForLookback);
    if (pinBtn) {
      pinBtn.classList.toggle('in-session', inCtx);
      pinBtn.classList.toggle('lookback-sel', selectedForLookback);
    }
  });

  // Clear lookback-sel on any bubbles no longer in active set (e.g. after N shrinks)
  document.querySelectorAll('.msg-pin-btn.lookback-sel').forEach(btn => {
    const id = parseInt(btn.dataset.msgId);
    if (!activeIdSet.has(id)) btn.classList.remove('lookback-sel');
  });
}

function _contextIndicatorKeyFrom(topic, agent, adhoc, lookback) {
  return `${topic}@${agent || '_'}:${adhoc ? 'adhoc' : 'session'}:${lookback || 0}`;
}

function _contextIndicatorKey() {
  const { topic, agent, adhoc, lookback } = _currentContextTarget();
  return _contextIndicatorKeyFrom(topic, agent, adhoc, lookback);
}

function refreshContextIndicators({ force = false } = {}) {
  const key = _contextIndicatorKey();
  if (!force && key === _lastContextIndicatorKey) return;
  _lastContextIndicatorKey = key;
  updateInContextMarkers();
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}

async function _maybePromoteSlug(val) {
  // An active chip already owns routing — same guard as parseInput's own
  // stickyChip branch. Without this, typing an ordinary message that
  // happens to start with "#word " (e.g. "#other hello") would silently
  // swap the active chip out from under the user on every keystroke, since
  // this listener fires on the raw input event, not just at submit time.
  // Intentional editing (clicking the chip, or backspacing into it) already
  // clears stickyChip first via clearTopicChip(), so this doesn't block that.
  if (stickyChip) return;
  const chainText = val.endsWith(' ') ? val.trim() : '';
  const chain = parseRouteChain(chainText);
  if (chain) {
    input.value = '';
    // route: the literal typed text, not chain.route (the canonicalized/
    // reduced spelling) — otherwise a redundant-but-explicit field (e.g.
    // `@echo` matching what a join would already infer) silently vanishes
    // from the chip the instant the route is promoted, before the user
    // even finishes the message.
    setTopicChip(chain.topic, chain.origin, chain.originFresh, 0, {
      route: chainText,
      chainTarget: chain.target,
      chainTargetFresh: chain.targetFresh,
      chainOperator: chain.operator,
      chainRounds: chain.rounds,
      chainTargetTopic: chain.targetTopic,
      flowOrigins: chain.origins,
    });
    recordHistoryRoute(currentPromptHistoryRoute());
    hideAutocomplete();
    resizeComposer();
    return;
  }
  const broadcast = parseOriginBroadcast(chainText);
  if (broadcast) {
    input.value = '';
    setTopicChip(broadcast.topic, null, false, 0, {
      route: chainText,
      broadcastAgents: broadcast.agents,
    });
    recordHistoryRoute(currentPromptHistoryRoute());
    hideAutocomplete();
    resizeComposer();
    return;
  }
  const m = val.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!\\d*)? $`));
  if (!m) return;
  const topic = m[1].toLowerCase();
  const explicitAgent = m[2] || null;
  const adhocStr = m[3] || null;
  const adhoc = !!adhocStr;
  const lookback = adhocStr ? parseInt(adhocStr.slice(1)) || 0 : 0;

  let agent = explicitAgent;
  let resolvedAdhoc = adhoc;
  if (!agent) {
    const topics = await _acTopics();
    if (input.value !== val) return;
    const topicData = topics.find(t => t.name === topic);
    agent = topicData?.agent || null;
    if (!adhocStr) resolvedAdhoc = !!(topicData?.sticky_adhoc);
  }

  input.value = '';
  setTopicChip(topic, agent, resolvedAdhoc, lookback);
  recordHistoryRoute(currentPromptHistoryRoute());
  hideAutocomplete();
  resizeComposer();
}

async function _maybeCollapseExpandedSlug(force = false, allowCompletedPrompt = false) {
  // editingExpandedSlug means the user explicitly opened the route for
  // editing (click-to-edit, or backspacing into it) — clearTopicChip()
  // already cleared stickyChip for that flow, so this proceeds regardless.
  // Outside of that, only auto-promote a completed "#route message" when
  // there's no chip already active: an active chip already owns routing
  // (same rule as _maybePromoteSlug and parseInput's own stickyChip
  // branch), so ordinary message text that happens to start with "#" must
  // not silently swap it out from under the user.
  const val = input.value;
  const loopMatch = val.match(/^\s*(\S+)\s+([\s\S]*)$/);
  const loop = loopMatch && parseLoopRoute(loopMatch[1]);
  if (loop) {
    const prompt = loopMatch[2];
    const promptStart = val.length - prompt.length;
    if (!force && (input.selectionStart < promptStart || input.selectionEnd < promptStart)) return;
    const selectionStart = input.selectionStart - promptStart;
    const selectionEnd = input.selectionEnd - promptStart;
    applyRouteTarget(loop, prompt);
    input.setSelectionRange(Math.max(0, selectionStart), Math.max(0, selectionEnd));
    recordHistoryRoute(loop.loopRoute);
    hideAutocomplete();
    return;
  }
  if (!editingExpandedSlug && (!allowCompletedPrompt || stickyChip)) return;

  const chainMatch = val.match(/^(\S+)\s+([\s\S]+)$/);
  const chain = chainMatch ? parseRouteChain(chainMatch[1]) : null;
  if (chain) {
    const prompt = chainMatch[2];
    const promptStart = val.length - prompt.length;
    if (!force && (input.selectionStart < promptStart || input.selectionEnd < promptStart)) return;
    const selectionStart = Math.max(0, input.selectionStart - promptStart);
    const selectionEnd = Math.max(0, input.selectionEnd - promptStart);
    setTopicChip(chain.topic, chain.origin, chain.originFresh, 0, {
      // Literal typed token, not chain.route (canonical) — see
      // _maybePromoteSlug for why.
      route: chainMatch[1],
      chainTarget: chain.target,
      chainTargetFresh: chain.targetFresh,
      chainOperator: chain.operator,
      chainRounds: chain.rounds,
      chainTargetTopic: chain.targetTopic,
      flowOrigins: chain.origins,
    });
    input.value = prompt;
    input.setSelectionRange(selectionStart, selectionEnd);
    input.dispatchEvent(new Event('input'));
    return;
  }
  const broadcastMatch = val.match(new RegExp(`^(${_BROADCAST_ROUTE_DETECT_SRC})\\s+([\\s\\S]+)$`));
  const broadcast = broadcastMatch ? parseOriginBroadcast(broadcastMatch[1]) : null;
  if (broadcast) {
    const prompt = broadcastMatch[2];
    const promptStart = val.length - prompt.length;
    if (!force && (input.selectionStart < promptStart || input.selectionEnd < promptStart)) return;
    const selectionStart = Math.max(0, input.selectionStart - promptStart);
    const selectionEnd = Math.max(0, input.selectionEnd - promptStart);
    setTopicChip(broadcast.topic, null, false, 0, {
      route: broadcastMatch[1],
      broadcastAgents: broadcast.agents,
    });
    input.value = prompt;
    input.setSelectionRange(selectionStart, selectionEnd);
    input.dispatchEvent(new Event('input'));
    return;
  }
  const m = val.match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!(\\d*))? ([\\s\\S]+)$`));
  if (!m) return;

  const prompt = m[5];
  // Keep a filter's literal scope: chip promotion resolves an omitted agent
  // to the topic's latest agent, which would narrow a topic-only filter.
  if (parseCommand(prompt)?.command === 'filter') return;
  const promptStart = val.length - prompt.length;
  if (!force && (input.selectionStart < promptStart || input.selectionEnd < promptStart)) return;

  const token = expandedSlugEditToken;
  const topic = m[1].toLowerCase();
  const explicitAgent = m[2] || null;
  const adhocStr = m[3] || null;
  const lookback = adhocStr ? parseInt(m[4]) || 0 : 0;
  let agent = explicitAgent;
  let adhoc = !!adhocStr;

  if (!agent) {
    const topics = await _acTopics();
    if ((!allowCompletedPrompt && (!editingExpandedSlug || expandedSlugEditToken !== token)) || input.value !== val) return;
    const topicData = topics.find(t => t.name === topic);
    agent = topicData?.agent || null;
    if (!adhocStr) adhoc = !!topicData?.sticky_adhoc;
  }

  if (!force && (input.selectionStart < promptStart || input.selectionEnd < promptStart)) return;
  const selectionStart = Math.max(0, input.selectionStart - promptStart);
  const selectionEnd = Math.max(0, input.selectionEnd - promptStart);
  setTopicChip(topic, agent, adhoc, lookback);
  input.value = prompt;
  input.setSelectionRange(selectionStart, selectionEnd);
  input.dispatchEvent(new Event('input'));
}

function handleComposerInput(showSuggestions = updateAutocomplete) {
  resizeComposer();
  showSuggestions();
  // Expanded #topic@agent!N text is still being edited. The chip creation path
  // is the commit point that selects lookback responses.
  const value = input.value.trimStart();
  if (!value.startsWith('#') || parseLoopRoute(value.split(/\s/, 1)[0])) refreshContextIndicators();
  updateActiveQuotaGauge();
  _maybePromoteSlug(input.value);
  _maybeCollapseExpandedSlug(false, true);
  clearTimeout(_draftSaveTimer);
  _draftSaveTimer = setTimeout(saveComposerDraft, 300);
  if (promptHistoryPos !== -1 && input.value !== promptHistory[promptHistoryPos]) {
    promptHistoryPos = -1;
  }
}

function composerDraftSnapshot() {
  return input.value ? JSON.stringify({ text: input.value, chip: stickyChip || null }) : null;
}

function readStoredComposerDraft() {
  let revision = localStorage.getItem(COMPOSER_DRAFT_HEAD_KEY);
  while (revision) {
    const draft = readHistoryStorage(COMPOSER_DRAFT_REVISION_PREFIX + revision, null);
    const currentRevision = localStorage.getItem(COMPOSER_DRAFT_HEAD_KEY);
    if (revision === currentRevision) return { revision, draft };
    revision = currentRevision;
  }
  return { revision: null, draft: null };
}

function saveComposerDraft() {
  const snapshot = composerDraftSnapshot();
  if (snapshot === lastSavedComposerDraft) return;
  if (snapshot) {
    const revision = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    localStorage.setItem(COMPOSER_DRAFT_REVISION_PREFIX + revision, snapshot);
    const previousRevision = localStorage.getItem(COMPOSER_DRAFT_HEAD_KEY);
    localStorage.setItem(COMPOSER_DRAFT_HEAD_KEY, revision);
    if (previousRevision) localStorage.removeItem(COMPOSER_DRAFT_REVISION_PREFIX + previousRevision);
    storedComposerDraftRevision = revision;
  } else if (storedComposerDraftRevision) {
    // The head may now belong to another tab. Only remove this tab's revision.
    localStorage.removeItem(COMPOSER_DRAFT_REVISION_PREFIX + storedComposerDraftRevision);
    storedComposerDraftRevision = null;
  }
  if (legacyComposerDraftRecord !== null && localStorage.getItem(LEGACY_COMPOSER_DRAFT_KEY) === legacyComposerDraftRecord) {
    localStorage.removeItem(LEGACY_COMPOSER_DRAFT_KEY);
  }
  if (legacyComposerDraft !== null && localStorage.getItem(LEGACY_DRAFT_TEXT_KEY) === legacyComposerDraft) {
    localStorage.removeItem(LEGACY_DRAFT_TEXT_KEY);
  }
  legacyComposerDraftRecord = null;
  legacyComposerDraft = null;
  lastSavedComposerDraft = snapshot;
}

window.addEventListener('storage', event => {
  // Retire the previous head even when concurrent saves observed the same head.
  if (event.storageArea === localStorage && event.key === COMPOSER_DRAFT_HEAD_KEY && event.oldValue) {
    localStorage.removeItem(COMPOSER_DRAFT_REVISION_PREFIX + event.oldValue);
  }
});
window.addEventListener('pagehide', saveComposerDraft);
window.addEventListener('resize', resizeComposer);
window.visualViewport?.addEventListener('resize', resizeComposer);
input.addEventListener('input', () => handleComposerInput());
document.addEventListener('selectionchange', () => {
  if (document.activeElement === input) _maybeCollapseExpandedSlug();
});

input.addEventListener('blur', () => {
  _maybeCollapseExpandedSlug(true);
});

function semanticRouteBackspace() {
  if (input.selectionStart !== input.selectionEnd) return false;
  // An active chip already owns routing (see updateAutocomplete/
  // _maybeCollapseExpandedSlug), so "#topic@agent" typed as ordinary message
  // text no longer functions as a route unless the chip is explicitly
  // opened for editing first. Deleting a whole "@agent" in one backspace
  // would be misleading in that state — treat it as regular text instead.
  if (stickyChip && !editingExpandedSlug) return false;
  const val = input.value;
  if (!val.startsWith('#')) return false;

  const caret = input.selectionStart;
  const promptSeparator = val.indexOf(' ');
  const routeEnd = promptSeparator >= 0 ? promptSeparator : val.length;
  if (caret <= 1 || caret > routeEnd) return false;

  const route = val.slice(0, routeEnd);
  const prompt = val.slice(routeEnd);
  let nextRoute = null;
  let nextCaret = caret;

  if (caret === routeEnd && new RegExp(`^#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!\\d+$`).test(route)) return false;

  if (caret === routeEnd && route.endsWith('!')) {
    nextRoute = route.slice(0, -1);
    nextCaret = nextRoute.length;
  } else {
    const before = route.slice(0, caret);
    const after = route.slice(caret);
    const agentMatch = before.match(new RegExp(`^(#${TOPIC_SLUG_SRC}@)${AGENT_SLUG_SRC}$`));
    const topicMatch = before.match(new RegExp(`^(#)${TOPIC_SLUG_SRC}$`));
    const chainTargetMatch = before.match(new RegExp(`^(#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:(?:<>)|=>|>)@)${AGENT_SLUG_SRC}$`));
    const chainOriginMatch = before.match(new RegExp(`^(#${TOPIC_SLUG_SRC}@)${AGENT_SLUG_SRC}$`));
    // Origin Broadcast (ADR-0032): drop the trailing `,#topic`, `,@agent`, or
    // `,#topic@agent` segment as one unit, same as a chain target —
    // otherwise a comma-list route can only be trimmed one character at a
    // time. (Trailing `!` on that segment is stripped by the top-of-function
    // check on an earlier backspace press, same as everywhere else here.)
    const _atom = `(?:#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}|#${TOPIC_SLUG_SRC}|@${AGENT_SLUG_SRC})`;
    const broadcastTailMatch = before.match(new RegExp(`^(#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:,${_atom}!?)*),(${_atom})$`));

    if (broadcastTailMatch && (caret === routeEnd || after.startsWith('!'))) {
      nextRoute = broadcastTailMatch[1] + after;
      nextCaret = broadcastTailMatch[1].length;
    } else if (chainTargetMatch && (caret === routeEnd || after.startsWith('!'))) {
      nextRoute = chainTargetMatch[1] + after;
      nextCaret = chainTargetMatch[1].length;
    } else if (before.endsWith('@') && new RegExp(`^#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:(?:<>)|=>|>)@$`).test(before) && (caret === routeEnd || after.startsWith('!'))) {
      nextRoute = before.slice(0, -2) + after;
      nextCaret = before.length - 2;
    } else if (chainOriginMatch && (after.startsWith('>@') || after.startsWith('<>@') || after.startsWith('!>@') || after.startsWith('!<>@'))) {
      nextRoute = chainOriginMatch[1] + after;
      nextCaret = chainOriginMatch[1].length;
    } else if (agentMatch && (caret === routeEnd || after.startsWith('!'))) {
      nextRoute = agentMatch[1] + after;
      nextCaret = agentMatch[1].length;
    } else if (topicMatch && (caret === routeEnd || after.startsWith('@') || after.startsWith('!'))) {
      // Dotted topic names are hierarchical; trim only the last segment so
      // "#parent.child" backs up to "#parent." instead of clearing the topic.
      const lastDot = before.lastIndexOf('.');
      nextCaret = lastDot > 0 ? lastDot + 1 : topicMatch[1].length;
      nextRoute = before.slice(0, nextCaret) + after;
    } else if (before.endsWith('@') && new RegExp(`^#${TOPIC_SLUG_SRC}@$`).test(before) && (caret === routeEnd || after.startsWith('!'))) {
      nextRoute = before.slice(0, -1) + after;
      nextCaret = before.length - 1;
    }
  }

  if (nextRoute == null) return false;
  input.value = nextRoute + prompt;
  input.setSelectionRange(nextCaret, nextCaret);
  input.dispatchEvent(new Event('input'));
  return true;
}

function closeEscSurfaces() {
  // Dismiss one surface at a time, highest visual z-order first.
  // Modals (cover everything)
  const restartModal = document.getElementById('restart-modal');
  if (restartModal?.classList.contains('open')) { closeRestartModal(false); return true; }
  if (document.getElementById('agent-session-modal')?.classList.contains('open')) { closeAgentSessionModal(false); return true; }
  const msgModal = document.getElementById('msg-modal');
  if (msgModal?.classList.contains('open')) { msgModal.classList.remove('open'); return true; }
  if (document.getElementById('memory-modal')?.classList.contains('open')) { closeMemoryEditor(); return true; }
  if (document.getElementById('topic-delete-modal')?.classList.contains('open')) { closeTopicDeleteModal(); return true; }
  if (document.getElementById('preset-name-modal')?.classList.contains('open')) { _closePresetNameModal(null); return true; }
  // Floating popup
  if (procStatusPopup?.classList.contains('open')) { procStatusPopup.classList.remove('open'); return true; }
  // Search overlay
  if (acOpen) {
    const restoreComposerFocus = acEl.contains(document.activeElement);
    hideAutocomplete();
    if (restoreComposerFocus) input.focus();
    return true;
  }
  if (searchPanelOpen) { closeHistoryPanel(); input.focus(); return true; }
  // Inline panels (below search, above composer)
  if (pinPanel.classList.contains('open')) { closePinPanel({ restoreFocus: true }); return true; }
  if (authPanel.classList.contains('open')) { closeAuthPanel(); return true; }
  if (helpPanel.classList.contains('open')) { closeHelp(); return true; }
  // Advisory bar (lowest)
  if (!sessionAdvisoryEl.hidden) { if (_advisoryDismissKey) localStorage.setItem(_advisoryDismissKey, '1'); sessionAdvisoryEl.hidden = true; return true; }
  return false;
}

input.addEventListener('keydown', (e) => {
  if (e.key === 'Backspace' && semanticRouteBackspace()) {
    e.preventDefault();
    return;
  }
  if (e.key === 'ArrowUp' && commandEditRestore !== null) {
    e.preventDefault();
    restoreStashedInput();
    return;
  }
  if (e.key === 'Tab' && !acOpen && !sessionAdvisoryEl.hidden) { e.preventDefault(); stashComposerAndEdit('/clear'); return; }
  if (acOpen) {
    if (!editingExpandedSlug && acItems[0]?.routeHistory && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      if (e.key === 'ArrowLeft') {
        acSel = Math.min(acSel + 1, acItems.length - 1);
      } else {
        acSel = Math.max(acSel - 1, 0);
      }
      _acHighlight();
      _acPreview();
      return;
    }
    if (!acItems.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (acSel <= 0) {
        _acRestoreDraft();
      } else {
        acSel--;
        _acHighlight();
        _acPreview();
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      acSel = Math.min(acSel + 1, acItems.length - 1);
      _acHighlight();
      _acPreview();
      return;
    }
    if (e.key === 'Tab') {
      if (acEl.querySelector('[data-stash-tab]') && (e.shiftKey || !acItems.length)) return;
      e.preventDefault();
      _acSelect(acSel >= 0 ? acSel : 0);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      hideAutocomplete();
      return;
    }
  }
  if (!acOpen && composerHasOnlyRoute() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const direction = e.key === 'ArrowLeft' ? 'previous' : 'next';
    if (openRouteHistoryAutocomplete(direction)) {
      e.preventDefault();
      return;
    }
  }
  if (!acOpen && e.key === 'ArrowUp' && promptHistory.length) {
    const _posBefore = input.selectionStart;
    requestAnimationFrame(() => {
      if (input.selectionStart !== _posBefore) return;
      const items = matchingPromptHistory('');
      if (!items.length) return;
      renderPromptStash('recent', { query: '' });
      _acPreview();
    });
    return;
  }
  if (e.key === 'Escape' && closeEscSurfaces()) { e.preventDefault(); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
    e.preventDefault();
    if (editingExpandedSlug && acOpen && acItems[acSel]?.routeHistory) {
      _acSelect(acSel);
      return;
    }
    form.requestSubmit();
  }
  if (
    e.key === 'Backspace'
    && stickyChip
    && input.selectionStart === 0
    && input.selectionEnd === 0
  ) {
    e.preventDefault();
    expandTopicChip();
  }
});

// ── Auth sessions (ADR-0035) ────────────────────────────────────────────────
// A harness whose account isn't logged in fails a turn with an error whose
// text is tagged "[[cli-auth-required:<harness>]] ..." by the server
// (agent/topic_queue.py). This offers an inline "Log in" button on that
// error that swaps the composer (#form) for an embedded xterm.js panel
// running the harness's own login command through the scoped-PTY endpoints
// (agent/auth_sessions.py) — never a general shell, always one fixed
// allowlisted command chosen server-side from the harness id alone.
const authPanel = document.getElementById('auth-panel');
const authPanelTitle = document.getElementById('auth-panel-title');
const authPanelTerm = document.getElementById('auth-panel-term');
const authPanelKeypad = document.getElementById('auth-panel-keypad');
const authPanelCancelBtn = document.getElementById('auth-panel-cancel-btn');
const authPanelAgySetupBtn = document.getElementById('auth-panel-agy-setup-btn');
const authPanelRetryBtn = document.getElementById('auth-panel-retry-btn');
const authPanelUnlockBtn = document.getElementById('auth-panel-unlock-btn');
const agentsAuthPanel = document.getElementById('agents-auth-panel');
const agentsAuthPanelTitle = document.getElementById('agents-auth-panel-title');
const agentsAuthPanelTerm = document.getElementById('agents-auth-panel-term');
const agentsAuthPanelCancelBtn = document.getElementById('agents-auth-panel-cancel-btn');
const agentsAuthPanelRetryBtn = document.getElementById('agents-auth-panel-retry-btn');
const agentsAuthPanelRestartBtn = document.getElementById('agents-auth-panel-restart-btn');
const agentsAuthPanelHome = document.getElementById('agents-auth-panel-home');
let _authSession = null; // { id, harness, es, term, onSuccessRetry }

const HARNESS_LABELS = { claudecode: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', pi: 'Pi', antigravity: 'Antigravity' };

function parseAuthRequiredError(text) {
  const m = /^\[\[cli-auth-required:([a-z]+)(?::([a-z][a-z0-9_-]*))?\]\]\s*/.exec(text || '');
  if (!m) return null;
  return { harness: m[1], provider: m[2], message: text.slice(m[0].length) };
}

function authActionButtonHtml(harness, errorText = '', provider = null) {
  if (harness === 'cursor' && /keychain is locked/i.test(errorText)) {
    return '<button type="button" class="auth-login-btn" data-auth-mode="unlock">Unlock keychain</button> ';
  }
  const label = provider ? (_providerMetadata[provider]?.label || provider) : HARNESS_LABELS[harness] || harness;
  const target = provider ? ` data-provider="${escapeHtml(provider)}"` : '';
  return `<button type="button" class="auth-login-btn" data-harness="${escapeHtml(harness)}"${target}>Log in to ${escapeHtml(label)}</button> `;
}

function wireAuthLoginButtons(root, onSuccessRetry) {
  root.querySelectorAll('.auth-login-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.authMode === 'unlock') {
        openAuthPanel('keychain', onSuccessRetry, { mode: 'unlock' });
        return;
      }
      const provider = btn.dataset.provider;
      openAuthPanel(btn.dataset.harness, onSuccessRetry, { provider });
    });
  });
}

// While a `cursor` login session streams, watch its decoded output for the
// locked-keychain signature and surface the unlock affordance the first time
// it appears. Accumulates onto the session across chunks (rather than
// matching a single chunk) since the CLI's error line is not guaranteed to
// land in one PTY read, and decodes with a persistent per-session
// TextDecoder so a multibyte character split across chunk boundaries doesn't
// corrupt the match. Matching the raw decoded bytes (not the xterm-rendered
// text) makes this robust to any ANSI codes around the phrase.
function _scanAuthOutputForKeychainLock(bytes) {
  if (!_authSession || _authSession.harness !== 'cursor' || _authSession.mode !== 'login') return;
  if (_authSession.keychainLockDetected) return;
  if (!_authSession.outputDecoder) _authSession.outputDecoder = new TextDecoder();
  _authSession.outputText = (_authSession.outputText || '') + _authSession.outputDecoder.decode(bytes, { stream: true });
  if (/keychain is locked/i.test(_authSession.outputText)) {
    _authSession.keychainLockDetected = true;
    authPanelUnlockBtn.hidden = false;
  }
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function _authPanelTitle(harness, mode, model) {
  const label = HARNESS_LABELS[harness] || (harness === 'ollama' ? 'Ollama' : harness);
  if (mode === 'unlock') return 'Unlock macOS keychain';
  if (mode === 'install') return `Install — ${label}`;
  if (mode === 'pull') return `Pulling ${model} — Ollama`;
  if (mode === 'remove') return `Removing ${model} — Ollama`;
  return `Log in — ${label}`;
}

function _authPanelDoneTitle(harness, mode, model) {
  const label = HARNESS_LABELS[harness] || (harness === 'ollama' ? 'Ollama' : harness);
  if (mode === 'unlock') return 'Keychain unlocked';
  if (mode === 'install') return `Installed — ${label}`;
  if (mode === 'pull') return `Pulled ${model} — Ollama`;
  if (mode === 'remove') return `Removed ${model} — Ollama`;
  return `Done — ${label}`;
}

function _setCatalogOperationBusy(busy) {
  document.querySelectorAll('.bcat-install-btn, .bcat-pull-btn, .bcat-rm-btn').forEach(btn => {
    if (busy) {
      btn.dataset.operationWasDisabled = btn.disabled ? '1' : '0';
      btn.disabled = true;
    } else if (btn.dataset.operationWasDisabled !== undefined) {
      btn.disabled = btn.dataset.operationWasDisabled === '1';
      delete btn.dataset.operationWasDisabled;
    }
  });
}

// Read the rendered buffer so ANSI styling and URLs wrapped across PTY rows
// never leak into the device-code UI. Unknown output stays available in details.
function authPromptText(buffer, start = 0) {
  let text = '';
  for (let i = start; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    text += (line.isWrapped ? '' : '\n') + line.translateToString(true);
  }
  return text;
}

function claudeWebPrompt(buffer) {
  const text = authPromptText(buffer);
  const urls = text.match(/https:\/\/[^\s<>\"]+/g) || [];
  const url = urls.find(value => {
    try {
      const parsed = new URL(value);
      const endpoint = parsed.origin + parsed.pathname;
      return ['https://claude.ai/oauth/authorize', 'https://claude.com/cai/oauth/authorize',
        'https://platform.claude.com/oauth/authorize', 'https://console.anthropic.com/oauth/authorize'].includes(endpoint)
        && parsed.searchParams.has('client_id') && parsed.searchParams.has('code_challenge');
    } catch { return false; }
  });
  return { url: url || null, code: null, success: false };
}

function codexDevicePrompt(buffer) {
  const text = authPromptText(buffer);
  return {
    url: text.match(/https:\/\/auth\.openai\.com\/codex\/device(?![\w/?#.-])/)?.[0] || null,
    code: text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{5}\b/)?.[0] || null,
    success: /(?:^|\n)\s*Successfully logged in[.!]?\s*(?:\n|$)/.test(text),
  };
}

function terminalWebPrompt(buffer, endpoints) {
  // Only consume completed terminal lines. A URL at the cursor can still be
  // receiving query parameters in a later PTY chunk, even if its path parses.
  let text = '';
  const cursorLine = buffer.baseY + buffer.cursorY;
  for (let i = 0; i < cursorLine; i++) {
    const line = buffer.getLine(i);
    if (line) text += (line.isWrapped ? '' : '\n') + line.translateToString(true);
  }
  const current = buffer.getLine(cursorLine);
  if (current && !current.isWrapped) text += '\n';
  const urls = [...text.matchAll(/https:\/\/[^\s<>\"]+(?=\s)/g)].map(match => match[0]);
  const url = urls.find(value => {
    try {
      const parsed = new URL(value);
      return endpoints.includes(parsed.origin + parsed.pathname);
    } catch { return false; }
  });
  return { url: url || null, code: null, success: false };
}

function agySetupWebUrl(buffer) {
  // AGY hard-wraps the URL in both its browser-launch screen and its
  // terminal-only flow. Wait for the code prompt or the closing rule.
  const text = authPromptText(buffer, buffer.baseY);
  const start = [...text.matchAll(/(?:^|[ \t])(?=https:\/\/)/gm)].at(-1);
  if (!start) return null;
  const frame = text.slice(start.index + start[0].length);
  const rows = frame.match(/^((?:[ \t]*[^\s<>"│─]+[ \t]*│?\n)+?)(?:[ \t]*[└├╰╭╞]?[─━═]{3,}|[ \t]*\n[ \t]*If you aren['’]t automatically redirected)/)?.[1];
  const url = rows
    ? rows.split('\n').map(row => row.replace(/│$/, '').trim()).join('')
    : terminalWebPrompt(buffer, [
      'https://accounts.google.com/o/oauth2/auth',
      'https://accounts.google.com/o/oauth2/v2/auth',
    ]).url;
  if (!url || (!rows && !frame.startsWith(url))) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (parsed.origin !== 'https://accounts.google.com') return null;
    const required = ['client_id', 'redirect_uri', 'response_type', 'state'];
    if (!/^\/o\/oauth2\/(?:v2\/)?auth$/.test(parsed.pathname)
        || !required.every(key => parsed.searchParams.get(key))) return null;
    return url;
  } catch { return null; }
}

// Recover completion even if the browser suspended the auth event stream.
function monitorDeviceLogin(session, finishExit) {
  let checking = false;
  const check = async () => {
    if (checking || document.hidden || _authSession !== session || !session.running) return;
    checking = true;
    try {
      const response = await fetch(`/auth/session/${session.id}`, { cache: 'no-store' });
      if (_authSession !== session || !session.running) return;
      if (response.status === 404) {
        finishExit(-1); // An expired session is not proof of successful login.
      } else if (response.ok) {
        const status = await response.json();
        if (_authSession === session && session.running && status.state === 'exited') {
          finishExit(status.returncode == null ? -1 : Number(status.returncode));
        }
      }
    } catch { /* A temporary disconnect is retried on focus or the next tick. */ }
    finally { checking = false; }
  };
  const timer = setInterval(check, 3000);
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  session.stopCompletionMonitor = () => {
    clearInterval(timer);
    window.removeEventListener('focus', check);
    document.removeEventListener('visibilitychange', check);
  };
  check();
}

async function openAuthPanel(harness, onSuccessRetry, opts = {}) {
  const model = opts.model || null;
  const provider = opts.provider || null;
  const agyAuth = harness === 'antigravity';
  const mode = opts.mode || (agyAuth ? 'setup' : 'login');
  const agySetup = agyAuth && mode === 'setup';
  const providerLabel = provider ? (_providerMetadata[provider]?.label || provider) : null;
  const isApiOperation = mode === 'pull' || mode === 'remove';
  // "unlock" (the macOS keychain-unlock remediation) reuses the plain login
  // panel — it's triggered from inside an in-progress cursor login and should
  // replace that same panel's content, not the separate Agents catalog panel
  // that install/pull/remove use.
  const isCatalogOperation = !['login', 'unlock', 'setup'].includes(mode);
  const panel = isCatalogOperation ? agentsAuthPanel : authPanel;
  const panelTitle = isCatalogOperation ? agentsAuthPanelTitle : authPanelTitle;
  const panelTerm = isCatalogOperation ? agentsAuthPanelTerm : authPanelTerm;
  const panelRetryBtn = isCatalogOperation ? agentsAuthPanelRetryBtn : authPanelRetryBtn;
  const anchor = opts.anchor || (isCatalogOperation ? _authSession?.anchor : null);
  if (_authSession) await closeAuthPanel({ refreshCatalog: false });
  if (isCatalogOperation) {
    if (anchor?.isConnected) anchor.after(panel);
    else agentsAuthPanelHome.before(panel);
  }
  if (isCatalogOperation) _setCatalogOperationBusy(true);
  if (!isCatalogOperation) form.classList.add('dimmed');
  panel.classList.add('open');
  panelRetryBtn.hidden = true;
  if (!isCatalogOperation) authPanelUnlockBtn.hidden = true;
  if (isCatalogOperation) agentsAuthPanelRestartBtn.hidden = true;
  const agyProfileLabel = provider ? (providerLabel === provider ? provider : `${providerLabel} (${provider})`) : 'Host login';
  panelTitle.textContent = agySetup ? `AGY setup · ${agyProfileLabel}`
    : agyAuth && mode === 'login' ? `Google sign-in · ${agyProfileLabel}`
    : providerLabel ? `Sign in to ${providerLabel}` : _authPanelTitle(harness, mode, model);
  if (!isCatalogOperation) {
    authPanelAgySetupBtn.hidden = !agyAuth;
    authPanelAgySetupBtn.disabled = agyAuth;
    authPanelAgySetupBtn.textContent = agySetup ? 'Quick Google sign-in' : 'Open AGY setup';
    authPanelCancelBtn.querySelector('.close-desktop').textContent = agySetup ? '×' : 'Esc';
  }
  panelTerm.innerHTML = '';
  const claudeLogin = harness === 'claudecode' && mode === 'login';
  const cursorLogin = harness === 'cursor' && mode === 'login';
  const agyLogin = harness === 'antigravity' && mode === 'login';
  if (!isCatalogOperation) {
    document.getElementById('auth-panel-agy-keychain-hint').hidden = !(provider && (agyLogin || mode === 'setup'));
  }
  const agyProfileQuota = harness === 'antigravity' && provider && gaugeTypeFor(provider) === 'antigravity';
  const clearAgyQuota = () => {
    if (!agyProfileQuota) return;
    const state = quotaStateFor(provider);
    state.authGeneration = (state.authGeneration ?? 0) + 1;
    state.raw = null;
    showQuotaError(provider, 'Refresh AGY usage after sign-in');
  };
  const pasteLogin = claudeLogin || agyLogin;
  const deviceLogin = (harness === 'codex' || pasteLogin || cursorLogin) && mode === 'login';
  const deviceUi = document.getElementById('codex-device-login');
  const deviceStatus = document.getElementById('codex-device-status');
  const deviceLink = document.getElementById('codex-device-link');
  const deviceCode = document.getElementById('codex-device-code');
  const deviceCodeRow = document.getElementById('codex-device-code-row');
  const deviceCopy = document.getElementById('codex-device-copy');
  const deviceDetails = document.getElementById('codex-device-details');
  const claudeCodeRow = document.getElementById('claude-login-code-row');
  const claudeCodeInput = document.getElementById('claude-login-code');
  const claudeCodeSubmit = document.getElementById('claude-login-submit');
  claudeCodeRow.hidden = !pasteLogin;
  claudeCodeRow.querySelector('label').textContent = agyLogin
    ? 'Authorization code or callback URL from Google' : 'Authorization code from Claude';
  claudeCodeInput.value = '';
  claudeCodeInput.disabled = false;
  claudeCodeSubmit.disabled = false;
  deviceLink.textContent = agyLogin ? 'Open Google sign-in page ↗' : claudeLogin ? 'Open Claude login page ↗' : cursorLogin ? 'Open Cursor login page ↗' : 'Open activation page ↗';
  claudeCodeSubmit.onclick = async () => {
    const session = _authSession;
    const code = claudeCodeInput.value.trim();
    if (!code || !session?.id || session.term !== term || !session.running) return;
    if (/[\r\n\x00-\x1f\x7f]/.test(code)) {
      deviceStatus.textContent = agyLogin
        ? 'Paste the authorization code or callback URL on one line.'
        : 'Paste only the authorization code shown by Claude.';
      return;
    }
    claudeCodeSubmit.disabled = true;
    claudeCodeInput.disabled = true;
    try {
      const response = await fetch(`/auth/session/${session.id}/input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: code + '\r' }),
      });
      if (_authSession !== session || !session.running) return;
      if (!response.ok) throw new Error('Code submission failed');
      claudeCodeInput.value = '';
      deviceStatus.textContent = 'Code sent. Waiting for sign-in confirmation…';
    } catch {
      if (_authSession === session && session.running) deviceStatus.textContent = 'Could not send code. Try again or check terminal details.';
    } finally {
      if (_authSession === session && session.running) {
        claudeCodeInput.disabled = false;
        claudeCodeSubmit.disabled = false;
      }
    }
  };
  claudeCodeInput.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); if (!claudeCodeSubmit.disabled) claudeCodeSubmit.click(); }
  };
  authPanel.classList.toggle('device-login', deviceLogin);
  authPanel.classList.remove('device-details');
  deviceUi.hidden = !deviceLogin;
  deviceLink.hidden = true;
  deviceLink.removeAttribute('href');
  deviceCodeRow.hidden = true;
  deviceCode.textContent = '';
  deviceCopy.textContent = 'Copy code';
  deviceCopy.disabled = false;
  deviceStatus.textContent = agyLogin ? 'Preparing Google sign-in…' : claudeLogin ? 'Preparing Claude login…' : cursorLogin ? 'Preparing Cursor login…' : 'Preparing device login…';
  deviceDetails.textContent = 'Show terminal details';
  deviceDetails.setAttribute('aria-expanded', 'false');
  deviceDetails.onclick = () => {
    const expanded = authPanel.classList.toggle('device-details');
    deviceDetails.textContent = expanded ? 'Hide terminal details' : 'Show terminal details';
    deviceDetails.setAttribute('aria-expanded', String(expanded));
    if (expanded) requestAnimationFrame(fitTerminal);
  };
  deviceCopy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(deviceCode.textContent);
      deviceCopy.textContent = 'Copied';
    } catch { deviceStatus.textContent = 'Could not copy. Select and copy the code manually.'; }
  };


  const term = new Terminal({
    convertEol: true,
    // No fixed cols/rows: a hardcoded 100 cols was both too narrow (Claude's
    // login URL wrapped out of view since the chat composer is well under
    // 100 cols * ~8px on desktop, let alone mobile) and, at 10 rows, too
    // short — opencode's provider-picker (7+ entries) needs more than that,
    // and once its frame exceeds the PTY's row count the terminal has to
    // scroll, desyncing opencode's relative-cursor incremental redraw
    // (reproduced outside Squid with a plain VT100 emulator, pyte). Fit to
    // the actual #auth-panel-term box below instead.
    fontSize: 13,
    fontFamily: 'ui-monospace, SFMono, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    theme: { background: '#13131c' },
  });
  term.open(panelTerm);
  const agyOpen = document.getElementById('auth-panel-agy-open');
  if (!isCatalogOperation) {
    agyOpen.hidden = true;
    agyOpen.removeAttribute('href');
  }
  if (agySetup) {
    term.onWriteParsed(() => {
      if (_authSession?.term !== term || !_authSession.running) return;
      const url = agySetupWebUrl(term.buffer.active);
      agyOpen.hidden = !url;
      if (url) agyOpen.href = url;
      else agyOpen.removeAttribute('href');
    });
  }
  if (deviceLogin) term.onWriteParsed(() => {
    if (_authSession?.term !== term || !_authSession.running) return;
    const buffer = term.buffer.active;
    let prompt;
    if (agyLogin) {
      prompt = terminalWebPrompt(buffer, [
        'https://accounts.google.com/o/oauth2/auth',
        'https://accounts.google.com/o/oauth2/v2/auth',
      ]);
    } else if (cursorLogin) {
      prompt = terminalWebPrompt(buffer, ['https://cursor.com/loginDeepControl']);
    } else {
      prompt = claudeLogin ? claudeWebPrompt(buffer) : codexDevicePrompt(buffer);
    }
    if (prompt.success && !_authSession.provider) {
      // Leave xterm's parser callback before disposing its terminal. Codex has
      // saved credentials, but may still be exiting: do not cancel that process.
      queueMicrotask(() => finishExit(0, { cancelSession: false }));
      return;
    }
    if (prompt.url) {
      deviceLink.href = prompt.url;
      deviceLink.hidden = false;
      if (claudeLogin && _authSession.running && !claudeCodeInput.value && !claudeCodeSubmit.disabled) {
        deviceStatus.textContent = 'Sign in using the link, then paste the full authorization code below, including any # suffix.';
      }
      if (agyLogin && !claudeCodeInput.value && !claudeCodeSubmit.disabled) {
        deviceStatus.textContent = 'Open the Google sign-in page, then paste the authorization code or callback URL below.';
      }
      if (cursorLogin) deviceStatus.textContent = 'Open the Cursor login page and complete sign in. Waiting for approval…';
    }
    if (prompt.code) {
      deviceCode.textContent = prompt.code;
      deviceCodeRow.hidden = false;
    }
    if (prompt.url && prompt.code && _authSession.running) {
      deviceStatus.textContent = 'Open the activation page and enter this code. Finish signing in, then return here. Waiting for approval…';
    }
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  // Compat shim: addon-fit reads `_core.viewport.scrollBarWidth`, but the
  // vendored xterm.min.js build (version unpinned) neither exposes a public
  // `viewport` alias for its private `_viewport` nor tracks a scrollBarWidth
  // on it at all (its scrollbar appears to be a CSS overlay now, not
  // JS-reserved layout space). Without this, proposeDimensions() computes
  // NaN, fit() silently no-ops, and the terminal stays at xterm's 80x24
  // default instead of the panel's real size — and earlier, before this
  // whole shim existed, it threw outright reading `.scrollBarWidth` of
  // undefined, which aborted openAuthPanel before it ever spawned the login
  // process (why /login appeared to do nothing).
  if (term._core && term._core.viewport == null) {
    term._core.viewport = { scrollBarWidth: term._core._viewport?.scrollBarWidth ?? 0 };
  }
  const fitTerminal = () => {
    fitAddon.fit();
    const minCols = isCatalogOperation ? 30 : 20;
    const cols = Math.max(minCols, Math.min(500, term.cols));
    const rows = isCatalogOperation ? 10 : Math.max(5, Math.min(200, term.rows));
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
  };
  // Make URLs clickable — avoids macOS "open with" system modal.
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = term.buffer.active.getLine(y);
      if (!line) { callback([]); return; }
      const text = line.translateToString();
      if (!text) { callback([]); return; }
      const links = [];
      const re = /https?:\/\/[^\x00-\x1f\x7f\s<>"{}|\\^`]+/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const url = m[0];
        links.push({
          text: url,
          range: { start: { x: m.index, y }, end: { x: m.index + url.length, y } },
          activate: (_ev, text) => { window.open(text, '_blank'); },
        });
      }
      callback(links);
    },
  });

  // AGY owns Escape while its terminal is focused, including in auth menus.
  term.attachCustomKeyEventHandler((e) => {
    if (!agySetup && e.type === 'keydown' && e.key === 'Escape') { closeAuthPanel(); return false; }
    return true;
  });

  // Re-fit on viewport/panel-width changes (e.g. rotating a phone, resizing
  // the browser) and push the new size to the live PTY so the harness's TUI
  // reflows instead of staying pinned to whatever size it started at.
  let resizeTimer = null;
  const handleResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!_authSession || _authSession.term !== term) return;
      // ollama's progress renderer handles SIGWINCH poorly mid-frame. Keep
      // both xterm and its PTY at their initial grid until the command exits.
      if (isCatalogOperation && _authSession.running) return;
      const prevCols = term.cols, prevRows = term.rows;
      fitTerminal();
      if (!isCatalogOperation && _authSession.running && _authSession.id &&
          (term.cols !== prevCols || term.rows !== prevRows)) {
        if (_authSession.transport === 'ws') {
          realtimeV1?.authSend('auth.resize', { session_id: _authSession.id, cols: term.cols, rows: term.rows });
        } else {
          fetch(`/auth/session/${_authSession.id}/resize`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cols: term.cols, rows: term.rows }),
          }).catch(() => {});
        }
      }
    }, 150);
  };
  window.addEventListener('resize', handleResize);
  window.visualViewport?.addEventListener('resize', handleResize);

  _authSession = { id: null, harness, mode, model, provider, providerLabel, panel, panelTitle, panelTerm,
    panelRetryBtn, anchor, term, fitAddon, handleResize, onSuccessRetry, running: true };

  const pendingSession = _authSession;
  // #auth-panel just flipped from display:none to flex this same tick, so
  // its box has no layout yet — give it one frame before fit() measures it.
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (_authSession !== pendingSession) return;
  fitTerminal();
  // Catalog commands render animated progress against the PTY width they
  // start with. Keep at least a small usable grid on very narrow phones;
  // the Agents panel scrolls horizontally when the viewport cannot fit it.
  // Focusing xterm opens the software keyboard on phones, collapsing the
  // viewport until only the first terminal line is visible. Mobile login
  // pickers use the dedicated navigation keypad below the terminal instead.
  if (!deviceLogin && !window.matchMedia('(max-width: 768px)').matches) term.focus();

  const finishExit = (code, { cancelSession = true } = {}) => {
    if (_authSession?.term !== term || !_authSession.running) return;
    _authSession.stopCompletionMonitor?.();
    _authSession.running = false;
    if (agyProfileQuota) void fetchQuotaForBackend(provider, true);
    if (isCatalogOperation) _setCatalogOperationBusy(false);
    if (code === 0) {
      const retry = _authSession?.onSuccessRetry;
      const finishedMode = _authSession?.mode;
      // "unlock" behaves like "login" on success — close the panel and let
      // onSuccessRetry (wired by the unlock affordance below) re-open the
      // original cursor login, rather than staying open like a catalog
      // install/pull/remove result does.
      if (finishedMode === 'setup') {
        panelTitle.textContent = 'AGY setup exited';
      } else if (isCatalogOperation) {
        const binaryInstalled = finishedMode === 'install';
        panelTitle.textContent = _authPanelDoneTitle(harness, mode, model) +
          (binaryInstalled ? ' — restart required' : '');
        agentsAuthPanelRestartBtn.hidden = !binaryInstalled;
        // The process is gone, so it is now safe to fit the retained result
        // to the current viewport without sending SIGWINCH to ollama.
        fitTerminal();
      } else if (deviceLogin) {
        const session = _authSession;
        const label = session.providerLabel || (claudeLogin ? 'Claude' : HARNESS_LABELS[harness]);
        panelTitle.textContent = `Signed in to ${label} ✓`;
        deviceStatus.textContent = `${label} login successful.`;
        deviceLink.hidden = true;
        deviceCodeRow.hidden = true;
        claudeCodeRow.hidden = true;
        panelRetryBtn.hidden = true;
        // UI-only feedback: never submitted to the model or saved as a chat turn.
        showCmdFeedback(`${label} login successful.${retry ? ' Retrying your request…' : ''}`)
          .setAttribute('role', 'status');
        session.loginSucceeded = true;
        if (session.provider && !agyLogin && _providerMetadata[session.provider]?.dedicated_login
            && quotaConfigFor(session.provider)) {
          const state = quotaStateFor(session.provider);
          if (gaugeTypeFor(session.provider) === 'codex') {
            showQuotaError(session.provider, `${label} loading…`);
          }
          const refreshQuota = async () => {
            await state.requestDone;
            await fetchQuotaForBackend(session.provider);
          };
          void refreshQuota();
        }
        session.onLoginSuccessClose = retry;
        session.successTimer = setTimeout(() => {
          if (_authSession === session) closeAuthPanel({ cancelSession });
        }, 800);
      } else {
        closeAuthPanel({ cancelSession });
        if (retry) retry();
      }
    } else {
      if (deviceLogin) {
        deviceStatus.textContent = 'Login did not complete. Retry, or open terminal details for the error.';
        deviceLink.hidden = true;
        deviceCopy.disabled = true;
        claudeCodeInput.disabled = true;
        claudeCodeSubmit.disabled = true;
      }
      panelTitle.textContent = `Exited (${code})`;
      panelRetryBtn.hidden = false;
      if (isCatalogOperation) {
        fitTerminal();
      }
    }
  };

  // cols/rows travel with the spawn request itself (not a follow-up resize
  // call) so the PTY has its real size before the child process execs —
  // otherwise the harness's TUI can render its first frame at the PTY's
  // default size and get a SIGWINCH mid-render once the resize arrives, which
  // is what corrupted the opencode login list on up-arrow.
  const transportMode = await realtimeTransportMode;
  if (_authSession !== pendingSession) return;
  let data;
  let authError = null;
  if (transportMode !== 'sse' && realtimeV1) {
    try {
      data = await realtimeV1.startAuth(
        { harness, cols: term.cols, rows: term.rows, mode, model, ...(provider ? { provider } : {}) },
        frame => {
          if (!_authSession || frame.payload?.session_id !== _authSession.id) return;
          if (frame.type === 'auth.output') {
            try {
              const bytes = base64ToBytes(frame.payload.data);
              term.write(bytes);
              _scanAuthOutputForKeychainLock(bytes);
            } catch {}
          } else if (frame.type === 'auth.done') {
            // A reaped session (idle timeout / server-side cancel) can arrive with
            // returncode null; Number(null) is 0, which would read as success and
            // fire onSuccessRetry as if the login had completed.
            const code = frame.payload.returncode;
            finishExit(code == null ? -1 : Number(code));
          }
        },
        result => {
          if (result?.ok && result.session_id) void cancelAuthSession(result.session_id, 'ws');
        },
      );
    } catch (err) {
      data = null;
      authError = err;
    }
    if (_authSession !== pendingSession) {
      // Closed (Cancel/Esc) or superseded while startAuth was in flight. The
      // server already spawned a PTY when it returned ok — cancel it so it
      // doesn't leak until the idle reaper, and don't resurrect the panel.
      if (data && data.ok === true && data.session_id) {
        if (!_authSession) realtimeV1.clearAuth();
        void cancelAuthSession(data.session_id, 'ws');
      }
      return;
    }
    if (agyAuth && (data || transportMode === 'websocket' || authError?.realtimeCommandResult)) {
      authPanelAgySetupBtn.disabled = false;
    }
    if (data && data.ok === true) {
      clearAgyQuota();
      // The PTY execs its allowlisted argv directly, without a shell prompt to
      // echo it. Show the exact server-derived command before replay/live output.
      if (!isApiOperation) term.write(`$ ${data.command}\r\n\r\n`);
      _authSession = { id: data.session_id, harness, mode, model, provider, providerLabel, panel, panelTitle, panelTerm,
        panelRetryBtn, anchor, term, fitAddon, handleResize, onSuccessRetry, running: true, transport: 'ws' };
      if (deviceLogin) monitorDeviceLogin(_authSession, finishExit);
      term.onData(input => {
        if (!_authSession?.id) return;
        realtimeV1.authSend('auth.input', { session_id: _authSession.id, data: input });
      });
      return;
    }
    if (data && data.ok === false) {
      // Authoritative server rejection (unknown harness, CLI not found, ...) —
      // not a transport failure, so surface it instead of retrying over HTTP.
      realtimeV1.clearAuth();
      term.write(((data.detail || data.error) || 'Failed to start').replace(/\n/g, '\r\n'));
      // Keep the title short and stable — the full detail lives in the
      // terminal body above, not the panel header.
      if (deviceLogin) deviceStatus.textContent = 'Could not start login. Open terminal details for the error.';
      panelTitle.textContent = 'Failed to start';
      panelRetryBtn.hidden = false;
      _authSession.running = false;
      if (isCatalogOperation) _setCatalogOperationBusy(false);
      return;
    }
    // Transport failure (timeout/connection). In websocket mode there is no
    // HTTP fallback; in auto mode fall through to the HTTP/SSE path below —
    // but only when the command never reached the server. A command that was
    // sent (authError.realtimeCommandResult) is authoritative even on timeout:
    // the server may already have spawned the PTY, so re-submitting over HTTP
    // would spawn a second one.
    realtimeV1.clearAuth();
    if (transportMode === 'websocket' || (authError && authError.realtimeCommandResult)) {
      term.write('Failed to start'.replace(/\n/g, '\r\n'));
      if (deviceLogin) deviceStatus.textContent = 'Could not start login. Open terminal details for the error.';
      panelTitle.textContent = 'Failed to start';
      panelRetryBtn.hidden = false;
      _authSession.running = false;
      if (isCatalogOperation) _setCatalogOperationBusy(false);
      return;
    }
  }

  let res;
  try {
    res = await fetch('/auth/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness, cols: term.cols, rows: term.rows, mode, model, ...(provider ? { provider } : {}) }),
    });
    data = await res.json();
  } catch (err) {
    res = null;
    data = { error: String(err) };
  }
  if (_authSession !== pendingSession) {
    // Cancel/Esc during the fetch: the server already spawned the session
    // (res.ok) — cancel it and don't resurrect the panel.
    if (res && res.ok && data && data.id) {
      void cancelAuthSession(data.id, 'sse');
    }
    return;
  }
  if (agyAuth) authPanelAgySetupBtn.disabled = false;
  if (!res || !res.ok) {
    term.write(((data.detail || data.error) || 'Failed to start').replace(/\n/g, '\r\n'));
    if (deviceLogin) deviceStatus.textContent = 'Could not start login. Open terminal details for the error.';
    panelTitle.textContent = 'Failed to start';
    panelRetryBtn.hidden = false;
    _authSession.running = false;
    if (isCatalogOperation) _setCatalogOperationBusy(false);
    return;
  }

  if (!isApiOperation) term.write(`$ ${data.command}\r\n\r\n`);
  clearAgyQuota();
  const es = new EventSource(`/auth/session/${data.id}/events`);
  _authSession = { id: data.id, harness, mode, model, provider, providerLabel, panel, panelTitle, panelTerm,
    panelRetryBtn, anchor, es, term, fitAddon, handleResize, onSuccessRetry, running: true, transport: 'sse' };

  if (deviceLogin) monitorDeviceLogin(_authSession, finishExit);
  es.addEventListener('data', event => {
    try {
      const bytes = base64ToBytes(event.data);
      term.write(bytes);
      _scanAuthOutputForKeychainLock(bytes);
    } catch {}
  });
  es.addEventListener('exit', event => {
    es.close();
    if (!_authSession || _authSession.id !== data.id) return;
    finishExit(parseInt(event.data, 10));
  });

  term.onData(input => {
    if (!_authSession?.id) return;
    fetch(`/auth/session/${_authSession.id}/input`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: input }),
    }).catch(() => {});
  });
}

async function cancelAuthSession(id, transport) {
  try {
    const response = await fetch(`/auth/session/${id}/cancel`, { method: 'POST', keepalive: true });
    if (!response.ok || !(await response.json()).ok) throw new Error('Cancellation was not confirmed');
  } catch {
    if (transport === 'ws' && realtimeV1?.authSend('auth.cancel', { session_id: id })) return;
    showCmdFeedback('Could not confirm that the session stopped.');
  }
}

async function closeAuthPanel({ refreshCatalog = true, cancelSession = true } = {}) {
  const session = _authSession;
  _authSession = null;
  let cancellation;
  if (session) {
    clearTimeout(session.successTimer);
    session.stopCompletionMonitor?.();
    if (session.handleResize) {
      window.removeEventListener('resize', session.handleResize);
      window.visualViewport?.removeEventListener('resize', session.handleResize);
    }
    if (session.es) session.es.close();
    if (session.transport === 'ws') realtimeV1?.clearAuth();
    // The endpoint only signals a running child; for a completed session it
    // simply releases the retained server-side replay buffer immediately.
    if (session.id && cancelSession && !session.loginSucceeded) {
      cancellation = cancelAuthSession(session.id, session.transport);
    }
    if (session.term) session.term.dispose();
  }
  (session?.panel || authPanel).classList.remove('open');
  const wasCatalogOperation = session?.mode && !['login', 'unlock', 'setup'].includes(session.mode);
  if (wasCatalogOperation) {
    _setCatalogOperationBusy(false);
    agentsAuthPanelHome.before(agentsAuthPanel);
    if (refreshCatalog && typeof loadAgents === 'function') loadAgents();
  }
  form.classList.remove('dimmed');
  session?.onLoginSuccessClose?.();
  await cancellation;
}

authPanelAgySetupBtn.addEventListener('click', () => {
  const session = _authSession;
  if (session?.harness !== 'antigravity') return;
  const mode = session.mode === 'setup' ? 'login' : 'setup';
  openAuthPanel('antigravity', session.onSuccessRetry, { mode, provider: session.provider });
});
authPanelCancelBtn.addEventListener('click', () => closeAuthPanel());
authPanelKeypad.addEventListener('click', e => {
  const btn = e.target.closest('button[data-auth-key]');
  if (!btn || !_authSession?.id || !_authSession.running) return;
  const input = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B', enter: '\r' }[btn.dataset.authKey];
  if (!input) return;
  if (_authSession.transport === 'ws') {
    realtimeV1?.authSend('auth.input', { session_id: _authSession.id, data: input });
  } else {
    fetch(`/auth/session/${_authSession.id}/input`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: input }),
    }).catch(() => {});
  }
});
agentsAuthPanelCancelBtn.addEventListener('click', () => closeAuthPanel());
authPanelUnlockBtn.addEventListener('click', () => {
  // Consented, not automatic: the user must click this and then type their
  // own macOS keychain password at the prompt. On success, re-run the
  // original Cursor login that surfaced the locked-keychain error.
  // openAuthPanel displays any unlock failure.
  const originalHarness = _authSession?.harness;
  const originalRetry = _authSession?.onSuccessRetry;
  if (!originalHarness) return;
  openAuthPanel('keychain', () => {
    openAuthPanel(originalHarness, originalRetry, { mode: 'login' });
  }, { mode: 'unlock' });
});
function retryAuthSession() {
  const harness = _authSession?.harness;
  const retry = _authSession?.onSuccessRetry;
  const mode = _authSession?.mode;
  const model = _authSession?.model;
  const anchor = _authSession?.anchor;
  if (harness) openAuthPanel(harness, retry, { mode, model, anchor, provider: _authSession?.provider });
}
authPanelRetryBtn.addEventListener('click', retryAuthSession);
agentsAuthPanelRetryBtn.addEventListener('click', retryAuthSession);
agentsAuthPanelRestartBtn.addEventListener('click', () => { void restartServer(); });

// Lets a dequeue triggered from the status popup (which only knows a queued
// row's msg_id, not the sendMessage() closure that's waiting on it) reach
// back into that closure and clear its local "queued…" UI — keyed by msg_id
// rather than (topic, position) since a turn's msg_id is already attached
// (via the 'meta' event, which always precedes 'queued' on the wire) by the
// time it's registered here, and position drifts if an earlier queued item
// completes between the popup rendering and the click landing.
const liveQueuedTurnHandlers = new Map();

async function sendMessage(text, opts = {}) {
  const source = opts.source === 'workflow' || opts.source === 'diff_viewer' ? opts.source : 'human';
  const followSubmission = source === 'human' || isAtBottom();
  const updateComposerRoute = source === 'human' && opts.updateComposerRoute !== false;
  const suppressChipTurnCount = !!opts.suppressChipTurnCount;
  const parsed = opts.parsedInput ?? parseInput(text);
  if (parsed.loopError) {
    reportComposerError(parsed.loopError);
    return;
  }
  const { lookback, route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, broadcastAgents, flowOrigins, message } = parsed;
  const nativeShell = message.trimStart().startsWith('!');
  // Origin Broadcast (ADR-0032): N independent origins, one per sendMessage
  // call — the orchestrator (sendOriginBroadcast) tells each call which of
  // the parsed broadcastAgents it's responsible for via opts.broadcastTarget.
  // Each target carries its own topic too (rolling-anchor resolution — see
  // parseOriginBroadcast — can send different targets to different topics),
  // not just parsed.topic, which is only the group's first/anchor topic.
  const topic = opts.broadcastTarget ? opts.broadcastTarget.topic : parsed.topic;
  const agent = opts.broadcastTarget ? opts.broadcastTarget.agent : parsed.agent;
  const adhoc = opts.broadcastTarget ? !!opts.broadcastTarget.fresh : parsed.adhoc;
  // Snapshot matching work before submitting. Timeout recovery may only adopt
  // a process that appeared after this turn began; otherwise an older running
  // turn on the same topic/agent can be mistaken for the timed-out command.
  const recoveryBaseline = fetch('/processes').then(async res => {
    if (!res.ok) return null;
    const rows = await res.json();
    return new Set(Array.isArray(rows) ? rows.map(row => Number(row?.msg_id)).filter(Number.isFinite) : []);
  }).catch(() => null);
  const flowRoute = route ? canonicalFlowRoute(route) : canonicalFlowRoute(opts.flowRoute);
  const chipDisplayFlowRoute = source === 'human' && topicChipEl?.classList.contains('route-chain')
    ? topicChipEl.textContent.trim()
    : null;
  const displayFlowRoute = opts.displayFlowRoute || flowRoute || route || opts.flowRoute || stickyChip?.route || chipDisplayFlowRoute || null;
  let flowRunId = flowRoute ? (opts.flowRunId || null) : null;
  let flowRunIdEmitted = false;
  const lookbackKey = _lookbackSelectionKey(topic, lookback, agent);
  const lookbackSelection = adhoc && lookback > 0 && !opts.retryContext
    ? (opts.loopLookbackSelection !== undefined
        ? opts.loopLookbackSelection : (_lookbackSelections.get(lookbackKey) ?? null)) : null;
  const consumeLookbackSelection = () => {
    if (lookbackSelection && _lookbackSelections.get(lookbackKey) === lookbackSelection) {
      _lookbackSelections.delete(lookbackKey);
      refreshContextIndicators({ force: true });
    }
  };
  if (updateComposerRoute) {
    setTopicChip(topic, agent, adhoc, lookback, { route, chainTarget, chainTargetFresh, chainOperator, chainRounds, chainTargetTopic, broadcastAgents, flowOrigins, suppressTurnCount: suppressChipTurnCount });
  }
  const submittedChip = stickyChip;
  const { selectedPins, stagedFiles } = opts.cartSnapshot || contextCartSnapshot(topic);
  // Reloads remove the previous transcript before the first page arrives.
  const searchLookbackItems = opts.searchLookbackItems;
  const submittedHistoryGeneration = historyGeneration;
  if (adhoc && lookback > 0 && !opts.retryContext && !searchLookbackItems && firstHistoryPage) {
    await firstHistoryPage;
  }
  // A later navigation must not supply context to an already submitted turn.
  const historyChanged = submittedHistoryGeneration !== historyGeneration;
  const historyLookbackFailed = !searchLookbackItems && !historyChanged && firstHistoryPageFailed;
  const serverLookbackExclusions = opts.retryContext
    ? opts.retryContext.serverLookbackExclusions
    : !nativeShell && adhoc && lookback > 0 && historyLookbackFailed && !lookbackSelection?.cleared
      ? [...(lookbackSelection?.ids ?? [])] : null;
  const lookbackItems = opts.retryContext || serverLookbackExclusions
    ? [] : (searchLookbackItems ?? (historyChanged ? [] : _allLookbackItems(adhoc, lookback)));
  const lookbackWindowIds = new Set(lookbackItems.map(item => item.id));
  const selectedLookbackItems = opts.retryContext?.lookbackItems
    ?? _activeLookbackItems(topic, adhoc, lookback, agent, lookbackItems, lookbackSelection)
      .map(({ id, topic, agent, content }) => ({ id, topic, agent, content: content.replace(/\s+/g, ' ').slice(0, 90) }));
  const lookbackIds = !nativeShell && adhoc && lookback > 0 && historyLookbackFailed && lookbackSelection?.cleared
    ? [...lookbackSelection.ids].sort((a, b) => a - b)
    : selectedLookbackItems.map(item => item.id);
  const sendTime = new Date().toISOString();
  const liveHiddenByScope = !shouldShowPendingTurn({ topic, agent, adhoc, flow_route: flowRoute });

  let thinkingFrozen = false;
  let chainMarker = null;
  const renderSuppressedHeadMarker = opts.suppressUserBubble && flowOrigins && flowOrigins.length > 1;
  if (source === 'human' && route && chainTarget && (!opts.suppressUserBubble || renderSuppressedHeadMarker)) {
    const markerRoute = routeChainMarkerRouteForHead(route, topic, agent, adhoc);
    chainMarker = makeRouteChainMarker(markerRoute, {
      turnCounts: _routeChainTurnCounts(topic, agent, adhoc, chainTarget, chainTargetFresh, chainTargetTopic),
    });
    chainMarker.dataset.topic = topic;
    chainMarker.dataset.flowRoute = flowRoute;
    if (agent) chainMarker.dataset.agent = agent;
    if (adhoc) chainMarker.dataset.adhoc = '1';
    if (liveHiddenByScope) chainMarker.classList.add('live-hidden');
  }
  // Origin Broadcast: the same literal prompt goes to every target, so only
  // the first target's call renders the shared user bubble — the rest reuse
  // it via opts.suppressUserBubble instead of duplicating it per agent.
  const userBubble = opts.suppressUserBubble ? null : makeUserBubble(message, topic, agent, null, adhoc, lookback, source, broadcastAgents, displayFlowRoute);
  const userTopicTag = userBubble ? userBubble.querySelector('.topic-tag') : null;
  // A route marker is the leading annotation for its prompt group. Keep it
  // immediately before the user bubble so filtering and later completion do
  // not detach the marker from the prompt it describes. Suppressed broadcast
  // heads have no user bubble; their marker stays with the response instead.
  let userTimeEl;
  if (chainMarker && userBubble) messages.appendChild(chainMarker);
  if (userBubble) {
    messages.appendChild(userBubble);
    userTimeEl = addTimestamp(userBubble, sendTime, true);
    if (liveHiddenByScope) {
      userBubble.classList.add('live-hidden');
      userTimeEl?.classList.add('live-hidden');
    }
  }
  if (chainMarker && !userBubble) messages.appendChild(chainMarker);

  // ── Thinking bubble (visible immediately, shows status/queue/loader) ──────────
  // Same route+prompt header shape as the history/WIP bubble (makeWipBubble,
  // appendHistoryItem) — so a live-in-flight turn already reads the way it
  // will after a refresh, instead of a bare loader with no context until the
  // first content chunk reveals a separate response bubble below.
  const thinkingBubble = document.createElement('div');
  thinkingBubble.className = 'msg assistant msg-thinking';
  thinkingBubble.dataset.orderAt = sendTime;
  thinkingBubble.dataset.topic = topic;
  if (flowRoute) thinkingBubble.dataset.flowRoute = flowRoute;
  if (agent) thinkingBubble.dataset.agent = agent;
  if (adhoc) thinkingBubble.dataset.adhoc = '1';
  if (liveHiddenByScope) thinkingBubble.classList.add('live-hidden');
  const thinkingHeader = document.createElement('div');
  thinkingHeader.className = 'response-header';
  const thinkingHeaderText = document.createElement('span');
  thinkingHeaderText.className = 'response-header-text';
  let thinkingHeaderTag = makeTopicTag(topic, agent, { clickable: true, adhoc, lookback });
  thinkingHeaderText.appendChild(thinkingHeaderTag);
  thinkingHeaderText.appendChild(document.createTextNode('  '));
  const { promptToggle: thinkingPromptToggle, promptFullDiv: thinkingPromptFullDiv } = makeHistoryPromptToggle(message);
  thinkingHeaderText.appendChild(thinkingPromptToggle);
  thinkingHeader.appendChild(thinkingHeaderText);
  // Keep one context control for the whole turn. It starts on the visible
  // thinking header, then moves to the response header when that bubble lands.
  const liveCtxSpan = document.createElement('span');
  liveCtxSpan.className = 'user-ctx';
  if (nativeShell) {
    liveCtxSpan.textContent = 'ctx: shell';
    liveCtxSpan.dataset.shell = 'true';
    liveCtxSpan.dataset.hasTrace = 'false';
  } else {
    setCtxLabel(liveCtxSpan, adhoc);
  }
  liveCtxSpan.dataset.topic = topic;
  if (flowRunId) liveCtxSpan.dataset.flowRunId = flowRunId;
  liveCtxSpan.addEventListener('click', e => { e.stopPropagation(); showCtxPopup(liveCtxSpan); });
  thinkingHeader.appendChild(liveCtxSpan);
  thinkingBubble.appendChild(thinkingHeader);
  thinkingBubble.appendChild(thinkingPromptFullDiv);
  const thinkingContent = document.createElement('div');
  thinkingContent.className = 'thinking-live';
  thinkingBubble.appendChild(thinkingContent);
  messages.appendChild(thinkingBubble);
  const thinkingLoader = addLoader(thinkingContent);
  let statusBuf = '';
  let raw = '';
  let statusRecoveredFromDb = false;
  let userAborted = false;
  // Terminal status of this turn. Defaults to 'error' so any path that exits
  // without a clean completion is treated as a failed turn for quota purposes;
  // flipped to 'done'/'cancelled' on the completion/kill signals below.
  let turnStatus = 'error';
  let liveBookmarkState;

  // Kill button — shown once msg_id is known, hidden when done
  const killBtn = document.createElement('button');
  killBtn.type = 'button';
  killBtn.className = 'thinking-kill-btn';
  killBtn.title = 'Stop this process';
  killBtn.textContent = '×';
  killBtn.style.display = 'none';
  killBtn.addEventListener('click', async () => {
    killBtn.disabled = true;
    clearCancellationError(thinkingBubble);
    try {
      if (queuePosition !== null) {
        const response = await fetch('/cmd', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(msgId
            ? { command: 'deq', topic, msg_id: msgId, source: 'live_bubble_dequeue' }
            : { command: 'deq', topic, pos: queuePosition, source: 'live_bubble_dequeue' }),
        });
        if (!response.ok) throw new Error('Unable to remove queued prompt.');
        markDequeued();
        pollProcs();
      } else if (msgId) {
        await cancelRealtimeMessage(msgId, topic, agent, 'live_bubble_stop');
        const data = await readTurnStatus(msgId, { signal: AbortSignal.timeout(2000) }).catch(() => null);
        if (data?.status === 'done' || (completionRendered && turnStatus === 'done')) {
          if (data?.status === 'done') markSessionContextDelivered(data.session_id || data.stats?.session_id || lastSessionId, data);
          return;
        }
        userAborted = true;
        turnStatus = 'cancelled';
        controller.abort();
        renderCancelledThinking('Cancelled.');
        if (!adhoc && data?.session_turn_count != null) {
          resolvedAgent = data.agent || resolvedAgent;
          liveSessionTurnCount = parseInt(data.session_turn_count, 10) || liveSessionTurnCount;
          const cancelledSessionId = data.session_id || lastSessionId;
          if (cancelledSessionId) _sessionIds[`${topic}@${resolvedAgent || '_'}`] = cancelledSessionId;
          if (!suppressChipTurnCount) _updateChipTurnCount(topic, resolvedAgent || null, cancelledSessionId || null, liveSessionTurnCount);
          if (chainMarker) updateRouteChainMarkerTurnCount(chainMarker, 'origin', liveSessionTurnCount);
          if (flowRoute || route) refreshRouteTurnCounts(flowRoute || route, { force: true });
        }
      }
    } catch (error) {
      killBtn.disabled = false;
      showCancellationError(thinkingBubble, error);
    }
  });
  thinkingBubble.appendChild(killBtn);
  addThinkingHeightButton(thinkingBubble);

  let shellRunningTimer = null;
  let shellRunningStatus = null;
  let shellRunningStartedAt = null;
  let shellWaitingQueued = false;
  let shellTimeoutSeconds = 120;
  if (nativeShell) {
    shellRunningStatus = document.createElement('div');
    shellRunningStatus.className = 'msg-time shell-footer shell-running-status';
    const shellRunningText = document.createElement('span');
    shellRunningText.className = 'shell-footer-details';
    shellRunningStatus.appendChild(shellRunningText);
    thinkingBubble.appendChild(shellRunningStatus);

    const updateShellRunningStatus = () => {
      if (!shellRunningStartedAt) {
        shellRunningText.textContent = shellWaitingQueued
          ? 'Queued · timeout starts when command runs'
          : 'Waiting to start · timeout starts when command runs';
        return;
      }
      const elapsed = Math.max(0, Math.floor((Date.now() - shellRunningStartedAt) / 1000));
      const remaining = Math.max(0, shellTimeoutSeconds - elapsed);
      const remainingText = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
      const outputState = raw.includes('[display stopped:')
        ? 'output capped'
        : raw ? 'streaming output' : 'no output';
      shellRunningText.textContent = `Running · timeout in ${remainingText} · ${outputState}`;
    };
    shellRunningStatus._update = updateShellRunningStatus;
    updateShellRunningStatus();
  }

  function clearShellRunningStatus() {
    if (shellRunningTimer) clearInterval(shellRunningTimer);
    shellRunningTimer = null;
    shellRunningStatus?.remove();
    shellRunningStatus = null;
  }

  function startShellRunningStatus() {
    if (!nativeShell || shellRunningStartedAt) return;
    shellRunningStartedAt = Date.now();
    shellRunningStatus?._update?.();
    shellRunningTimer = setInterval(() => shellRunningStatus?._update?.(), 1000);
  }

  function refreshShellWaitingStatus() {
    if (!nativeShell || shellRunningStartedAt) return;
    shellRunningStatus?._update?.();
  }

  function setThinkingText(text) {
    if (thinkingFrozen) return;
    statusBuf = text;
    updateThinkingPreview();
  }

  const orderedPreview = createWipPreview();
  function updateThinkingPreview() {
    if (thinkingFrozen) return;
    const wasAtBottom = isAtBottom();
    if (thinkingLoader.parentNode) thinkingLoader.remove();
    const text = orderedPreview(statusBuf, raw);
    thinkingContent.textContent = text.trim();
    thinkingContent.scrollTop = thinkingContent.scrollHeight;
    updateThinkingHeightButton(thinkingBubble);
    thinkingBubble.style.display = '';
    if (wasAtBottom) scrollToBottom(true);
  }
  function freezeThinking() {
    if (thinkingFrozen) return;
    thinkingFrozen = true;
    clearShellRunningStatus();
    killBtn.style.display = 'none';
    if (thinkingLoader.parentNode) thinkingLoader.remove();
    if (statusBuf.trim()) {
      const lines = statusBuf.split('\n').map(l => l.trim()).filter(Boolean);
      const summary = lines[lines.length - 1] || '';
      const summaryTrunc = summary.length > 80 ? '…' + summary.slice(-77) : summary;
      thinkingContent.innerHTML = '';
      thinkingContent.className = '';  // remove scrollable class before freezing
      const toggle = document.createElement('button');
      toggle.className = 'thinking-toggle';
      toggle.textContent = summaryTrunc;
      const body = document.createElement('div');
      body.className = 'thinking-body';
      body.textContent = lines.join('\n');
      thinkingContent.appendChild(toggle);
      thinkingContent.appendChild(body);
      toggle.addEventListener('click', () => thinkingBubble.classList.toggle('thinking-expanded'));
      toggle.addEventListener('click', () => requestAnimationFrame(() => updateThinkingHeightButton(thinkingBubble)));
      thinkingBubble.style.display = '';
      thinkingBubble.classList.add('msg-thinking-done');
      updateThinkingHeightButton(thinkingBubble);
    } else {
      thinkingBubble.remove();
    }
  }

  function removeUnbookmarkedLiveGroup() {
    if (!bookmarkOnlyHistory || (liveBookmarkState ?? _bookmarkIds.has(msgId))) return false;
    const position = captureTranscriptPosition(thinkingBubble);
    for (const row of [chainMarker, userBubble, userTimeEl, thinkingBubble]) row?.remove();
    restoreTranscriptPosition(position);
    return true;
  }

  function removeThinking() {
    thinkingFrozen = true;
    clearShellRunningStatus();
    killBtn.style.display = 'none';
    if (!removeUnbookmarkedLiveGroup()) thinkingBubble.remove();
  }

  // A human submission explicitly requests the latest turn. Automated sends
  // follow only when the reader was already at the bottom.
  if (followSubmission && !liveHiddenByScope) scrollToBottom(true);

  // ── Response bubble (not yet in DOM — appended on first content chunk) ────────
  const bubble = document.createElement('div');
  bubble.className = 'msg assistant';
  if (nativeShell) bubble.classList.add('shell-result');
  bubble.dataset.topic = topic;
  if (flowRoute) bubble.dataset.flowRoute = flowRoute;
  if (agent) bubble.dataset.agent = agent;
  const responseHeader = document.createElement('div');
  responseHeader.className = 'response-header';
  let responseHeaderTag = makeTopicTag(topic, agent, { clickable: true, adhoc, lookback });
  const headerText = document.createElement('span');
  headerText.className = 'response-header-text';
  headerText.appendChild(responseHeaderTag);
  headerText.appendChild(document.createTextNode('  '));
  const { promptToggle: responsePromptToggle, promptFullDiv: responsePromptFullDiv } = makeHistoryPromptToggle(message);
  headerText.appendChild(responsePromptToggle);
  responseHeader.appendChild(headerText);
  bubble.appendChild(responseHeader);
  bubble.appendChild(responsePromptFullDiv);
  const contentDiv = document.createElement('div');
  if (nativeShell) contentDiv.className = 'shell-output';
  bubble.appendChild(contentDiv);

  // The response bubble lands wherever `messages` happens to end at the
  // moment its first content arrives — not necessarily right after
  // thinkingBubble's old slot, since concurrent heads (Origin Broadcast) or
  // other topics can append in between while this one is still streaming.
  // A normal route marker remains attached to its user prompt. A suppressed
  // broadcast head has no user bubble, so its marker follows that head's
  // response placement instead.
  function placeResponseBubble() {
    responseHeader.appendChild(liveCtxSpan);
    if (!bubble.parentNode) messages.appendChild(bubble);
    if (chainMarker && !userBubble) messages.insertBefore(chainMarker, bubble);
  }

  let firstDataReceived = false;

  let quotaBackend = nativeShell ? null : await resolveQuotaProvider(topic, agent);
  let dedicatedQuota = !!_providerMetadata[quotaBackend]?.dedicated_login;
  let quotaBeforeSnapshot = nativeShell || dedicatedQuota || gaugeTypeFor(quotaBackend) === 'antigravity'
    ? null : await fetchQuotaForBackend(quotaBackend, true);
  // fetchQuotaForBackend's null return conflates "this backend has no quota
  // concept at all" with "the read failed". Provider resolution above
  // ensures metadata is loaded, so the terminal-failure fallback only ever
  // fires for a backend that genuinely has a meter to report on.
  let quotaBackendHasConfig = !nativeShell && !!quotaBackend
    && !!quotaConfigFor(quotaStatusProviderKey(quotaBackend));
  if (!nativeShell) quotaTrackStart(quotaBackend);
  let lastSessionId = null;
  let statsEl = null;
  let doneTime = null;
  let msgId = null;
  let queuePosition = null;
  let statusTimer = null;
  let completedFromStatus = false;
  let completionRendered = false;
  let completionTimestampEl = null;
  let detachedPolling = false;
  let resolvedAgent = agent;  // updated by meta event
  let liveSessionTurnCount = 0;
  const liveToolEvents = [];
  const controller = new AbortController();
  let quotaFinalized = false;

  function unregisterQueuedTurnHandler() {
    if (msgId != null) liveQueuedTurnHandlers.delete(msgId);
  }

  function markDequeued() {
    unregisterQueuedTurnHandler();
    queuePosition = null;
    userAborted = true;
    turnStatus = 'cancelled';
    controller.abort();
    renderCancelledThinking('Dequeued.');
  }

  let settleAttachments = null;
  let clearPendingContext = () => {};

  function trackCartAttachments() {
    settleAttachments ??= trackAttachmentSend({ topic, agent: _effectiveAgent, adhoc }, _attachedFiles);
  }

  function applyResolvedQuotaProvider({ provider, dedicated_codex }) {
    if (!provider) return;
    dedicatedQuota = dedicated_codex ?? !!_providerMetadata[provider]?.dedicated_login;
    if (provider === quotaBackend) return;
    if (!nativeShell) quotaTrackEnd(quotaBackend);
    quotaBackend = provider;
    if (nativeShell) return;
    quotaBackendHasConfig = !!quotaConfigFor(quotaStatusProviderKey(quotaBackend));
    if (quotaBeforeSnapshot?.backend && quotaBeforeSnapshot.backend !== quotaBackend) {
      quotaBeforeSnapshot = null;
    }
    quotaTrackStart(quotaBackend);
  }

  async function finalizeQuotaTracking({ statusKnown = true } = {}) {
    if (statusKnown) {
      settleAttachments?.(false);
      settleAttachments = null;
      clearPendingContext();
      clearPendingContext = () => {};
      if (msgId) savePendingCartTurn(msgId, null);
    }
    if (quotaFinalized) return;
    quotaFinalized = true;
    const afterOnly = gaugeTypeFor(quotaBackend) === 'antigravity';
    if (nativeShell) return;
    if (afterOnly ? turnStatus !== 'done' || !msgId : dedicatedQuota) {
      quotaTrackEnd(quotaBackend);
      return;
    }
    // Quota is a backend-wide meter, so this before/after difference is only an
    // observational signal. Parallel prompts have overlapping windows and can
    // double-count each other's usage; provider reporting lag can shift usage to
    // a later turn. Do not treat or aggregate it as exact per-prompt attribution.
    // See ADR-0023.
    await new Promise(r => setTimeout(r, 1000));
    const quotaAfterSnapshot = await fetchQuotaForBackend(quotaBackend, true, msgId);
    if (afterOnly) {
      quotaBeforeSnapshot = quotaAfterSnapshot?.previousRaw == null
        ? null : { raw: quotaAfterSnapshot.previousRaw };
    }
    // Balance-based gauges (DeepSeek/Kimi) with a max budget: use the computed
    // percentage so the delta represents budget-% change, not raw dollars.
    const usePct = isBalanceGauge(quotaBackend)
      && quotaBeforeSnapshot?.pct != null && quotaAfterSnapshot?.pct != null;
    const quotaBefore = usePct ? quotaBeforeSnapshot.pct : (quotaBeforeSnapshot?.raw ?? null);
    const quotaAfter = usePct ? quotaAfterSnapshot.pct : (quotaAfterSnapshot?.raw ?? null);
    const hasSnapshot = quotaBefore !== null && quotaAfter !== null;
    // A turn whose meter didn't move (provider reporting lag, or a small spend
    // that rounds to zero) still records a 0 delta rather than null — null
    // reads as "not captured" in stats, and for balance gauges like DeepSeek an
    // unchanged balance is the common case. Only a terminal failure with no
    // meter reading at all falls through to the explicit 0 below.
    const terminalFailure = statusKnown && turnStatus !== 'done';
    const recordQuota = (before, after) => {
      if (msgId) {
        fetch(`/chat/${msgId}/quota-delta`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ before, after }),
        }).catch(() => {});
      }
      if (lastSessionId) {
        fetch('/stats/quota-delta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: lastSessionId, before, after }),
        }).catch(() => {});
      }
    };
    if (hasSnapshot) {
      // Balance-based gauges report a decreasing balance; flip sign so usage
      // always shows as positive (consistent with utilization % gauges).
      const isBalanceMeter = isBalanceGauge(quotaBackend) && !usePct;
      const rawDiff = quotaAfter - quotaBefore;
      const d = Math.round((isBalanceMeter ? -rawDiff : rawDiff) * 10) / 10;
      // The WebSocket path renders its footer via insertCompletedHistoryItem,
      // not this closure's statsEl — look it up next to the stored bubble.
      const footerEl = statsEl
        || messages.querySelector(`.msg.assistant.history-item[data-msg-id="${msgId}"]`)?.nextElementSibling;
      const deltaEl = footerEl?.querySelector('.stats-quota-delta');
      if (deltaEl && d > 0) {
        deltaEl.textContent = `  ·  +${d} pp`;
        deltaEl.title = 'Change since last check; shared account activity and reporting delays may affect this value';
      }
      // Persist the sign exactly as intended. The DB layer has no backend/gauge
      // context, so balance snapshots are normalized here instead.
      const recordQuotaBefore = isBalanceMeter && quotaBefore > quotaAfter ? quotaAfter : quotaBefore;
      const recordQuotaAfter = isBalanceMeter && quotaBefore > quotaAfter ? quotaBefore : quotaAfter;
      recordQuota(recordQuotaBefore, recordQuotaAfter);
    } else if (!afterOnly && terminalFailure && quotaBackendHasConfig && quotaBefore === null && quotaAfter === null) {
      // No meter reading at all — not "the after-read failed but we had a
      // real before" (that would discard real data, so record nothing
      // instead), and not "this backend has no quota concept" (recording a
      // 0 delta there would fabricate stats for a meter that never existed).
      // Only when the backend genuinely has quota tracking and neither read
      // landed does a terminal turn still record a zero delta, so stats
      // reflect "captured, nothing moved" instead of null.
      recordQuota(0, 0);
    }
    quotaTrackEnd(quotaBackend);
  }

  function attachMsgId(id) {
    const parsed = parseInt(id, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return false;
    msgId = parsed;
    saveCartTurn();
    bubble.dataset.msgId = String(msgId);
    liveCtxSpan.dataset.msgId = String(msgId);
    thinkingBubble.dataset.msgId = String(msgId);
    reconcilePendingBubble(msgId, thinkingBubble);
    killBtn.style.display = '';
    return true;
  }

  function adoptCompletedBubbleRenderedElsewhere() {
    if (!msgId) return false;
    const existing = [...messages.querySelectorAll(`.msg.assistant.history-item[data-msg-id="${msgId}"]`)]
      .find(candidate => candidate !== bubble && !candidate.classList.contains('msg-thinking'));
    if (!existing) return false;
    completedFromStatus = true;
    completionRendered = true;
    stopStatusFallback();
    removeThinking();
    bubble.remove();
    return true;
  }

  async function recoverMsgIdFromProcesses() {
    if (msgId) return true;
    try {
      const res = await fetch('/processes');
      if (!res.ok) return false;
      const rows = await res.json();
      if (!Array.isArray(rows)) return false;
      const baseline = await recoveryBaseline;
      // Without a reliable pre-submission snapshot there is no safe way to
      // distinguish this command from an older matching process.
      if (baseline === null) return false;
      const matches = rows.filter(row => {
        if (!row || row.msg_id == null || row.state === 'idle') return false;
        if (row.topic !== topic) return false;
        if (Boolean(row.adhoc) !== Boolean(adhoc)) return false;
        const expectedAgent = resolvedAgent || agent;
        if (expectedAgent && row.agent !== expectedAgent) return false;
        if (baseline.has(Number(row.msg_id))) return false;
        return true;
      });
      if (matches.length !== 1) return false;
      resolvedAgent = matches[0].agent || resolvedAgent;
      return attachMsgId(matches[0].msg_id);
    } catch {
      return false;
    }
  }

  async function waitForSubmittedTurnRecovery(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!msgId && Date.now() < deadline) {
      if (await recoverMsgIdFromProcesses()) return true;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return !!msgId || recoverMsgIdFromProcesses();
  }

  function revealResponseBubble() {
    if (firstDataReceived) return;
    firstDataReceived = true;
    // Bubble stays out of DOM until done — content streams into thinkingBubble as preview
    if (thinkingLoader.parentNode) thinkingLoader.remove();
  }

  function stopStatusFallback() {
    if (!statusTimer) return;
    clearInterval(statusTimer);
    statusTimer = null;
    _activePollImmediate = null;
  }

  function showError(errText) {
    revealResponseBubble();  // sets firstDataReceived, suppresses finally fallback
    const authReq = parseAuthRequiredError(errText);
    const errDisplay = normalizedErrorDisplay(authReq ? authReq.message : errText);
    // Don't wipe streamed content with a generic fallback message
    if (!errDisplay && raw) return;
    if (!shouldShowLiveResponse()) return;
    placeResponseBubble();
    contentDiv.innerHTML = (authReq ? authActionButtonHtml(authReq.harness, authReq.message, authReq.provider) : '')
      + `<span class="msg-error">${escapeHtml(errDisplay) || 'Response interrupted.'}</span>`;
    if (authReq) wireAuthLoginButtons(contentDiv, () => sendMessage(text, {
      ...opts,
      parsedInput: { ...parsed, agent: resolvedAgent || parsed.agent },
      displayFlowRoute,
      updateComposerRoute: false,
      retryContext: {
        pins: _contextIds,
        serverLookbackExclusions,
        lookbackItems: selectedLookbackItems,
        mem: _includeTopicMemory,
        attachedFiles: _attachedFiles,
      },
    }));
    scrollToBottom();
  }

  function normalizedErrorDisplay(text) {
    return (text || 'Response interrupted.')
      .split('\n')[0]
      .replace(/^CLI exited -?\d+:\s*/, '')
      .trim();
  }

  function discardInterruptedStatusBubble(errText) {
    // Preserve meaningful progress/status as a frozen thought trace for an
    // ordinary backend error. Explicit process termination has no useful
    // continuation, so it retains the historical behavior of removing the
    // status bubble and showing only the normalized terminal error.
    const terminated = /^CLI exited\s+(?:-(?:2|9|15)|13[07]|143)\b/i.test(String(errText || '').trim());
    if (statusBuf.trim() && !terminated) return false;
    thinkingFrozen = true;
    clearShellRunningStatus();
    killBtn.style.display = 'none';
    thinkingBubble.remove();
    return true;
  }

  function showStoredResponse(content, { reveal = true } = {}) {
    if (!shouldShowLiveResponse()) return false;
    const wasAtBottom = isAtBottom();
    placeResponseBubble();
    raw = content || '';
    if (nativeShell) {
      bubble.classList.add('shell-result');
      setShellResultMetadata(liveCtxSpan, raw);
      contentDiv.textContent = shellResultOutput(raw);
    } else {
      setAssistantMarkdown(contentDiv, raw);
    }
    if (reveal && wasAtBottom) scrollToRevealBubble(bubble);
    return true;
  }

  function shouldShowLiveResponse() {
    return shouldShowNewResponse({
      id: msgId, bookmarked: liveBookmarkState, topic, agent: resolvedAgent || agent, adhoc, flow_route: flowRoute,
    });
  }

  function addCompletionTimestamp() {
    if (!completionTimestampEl && !statsEl && doneTime && firstDataReceived) {
      completionTimestampEl = nativeShell
        ? addShellFooter(bubble, doneTime, liveCtxSpan)
        : addTimestamp(bubble, doneTime, false);
    }
  }

  function parkInterruptedPartial(content, reason = 'Connection interrupted.') {
    if (content) raw = content;
    if (reason && !statusBuf.includes(reason)) {
      statusBuf += (statusBuf ? '\n' : '') + reason;
    }
    updateThinkingPreview();
    thinkingFrozen = true;
    clearShellRunningStatus();
    killBtn.style.display = 'none';
    if (thinkingLoader.parentNode) thinkingLoader.remove();
    thinkingBubble.style.display = '';
    thinkingBubble.classList.add('msg-thinking-done');
    scrollToBottom();
  }

  function renderCancelledThinking(label) {
    thinkingFrozen = true;
    clearShellRunningStatus();
    if (removeUnbookmarkedLiveGroup()) return;
    killBtn.style.display = 'none';
    if (thinkingLoader.parentNode) thinkingLoader.remove();
    thinkingContent.className = '';
    thinkingContent.innerHTML = `<span class="msg-error">${label}</span>`;
    thinkingBubble.style.display = '';
    thinkingBubble.classList.add('msg-thinking-done');
    updateThinkingHeightButton(thinkingBubble);
    scrollToBottom();
  }

  function renderCompletionTools(tools) {
    if (!shouldShowLiveResponse()) return;
    const diffTools = changeTools(tools || []);
    // Anchor each block immediately after the previous one (starting from
    // statsEl/bubble) instead of tail-appending to `messages` — a concurrent
    // turn on another topic/agent can append its own bubble to `messages` in
    // the gap before this runs, and a tail-append would land after it,
    // stranding this turn's diffs below an unrelated later conversation.
    let anchor = statsEl || bubble;
    for (const tool of diffTools) {
      const block = makeToolBlock(tool, msgId, null, topic);
      block.classList.add('tool-block-history');
      anchor.after(block);
      anchor = block;
    }
    // force: this message's own GitDiff block is new (would get checked
    // regardless), but it can also retroactively flip earlier same-session
    // blocks from revertable to conflicting (see get_diff_revert_eligibility)
    // — those are already dataset.revertChecked='1' from their own render
    // and would otherwise sit stale until a full history reload re-creates
    // their DOM from scratch.
    refreshAllRevertButtons({ force: true });
  }

  function renderWorktreeBlockers(worktrees) {
    for (const wt of worktrees || []) {
      const ownerMsgId = Number.parseInt(wt.msg_id, 10);
      const conflicts = Array.isArray(wt.conflicts) ? wt.conflicts : [];
      const files = conflicts.length
        ? conflicts.map(path => ({ status: 'U', path }))
        : [{ status: 'M', path: 'worktree changes' }];
      const block = makeToolBlock({
        name: 'GitDiff',
        repo: wt.repo_root,
        source: wt.repo_root,
        worktree_repo: wt.worktree_path,
        worktree_status: wt.status || 'pending',
        worktree_conflicts: conflicts,
        integration_worktree_path: wt.integration_worktree_path || '',
        worktree_blocker: true,
        files,
        file_count: files.length,
        additions: 0,
        deletions: 0,
        diff: '',
      }, Number.isFinite(ownerMsgId) ? ownerMsgId : null, null, topic);
      block.classList.add('tool-block-history');
      messages.appendChild(block);
    }
    refreshAllRevertButtons();
    scrollToBottom();
  }

  let reportedContextIds;
  function renderLiveContext(isAdhoc = adhoc, turnCount = liveSessionTurnCount) {
    if (nativeShell) return;
    const ids = reportedContextIds ?? _contextIds;
    liveCtxSpan.dataset.pinnedIds = JSON.stringify(ids);
    setCtxLabel(liveCtxSpan, isAdhoc, ids.length, _includeTopicMemory, turnCount);
  }

  function acceptChatStart(contextIds) {
    consumeLookbackSelection();
    if (Array.isArray(contextIds)) {
      reportedContextIds = contextIds;
      renderLiveContext();
    }
  }

  function markSessionContextDelivered(sessionId, storedTurn) {
    const deliveredFiles = storedTurn?.prompt_context === undefined
      ? _attachedFiles.map(file => file.path)
      : historyPromptContext(storedTurn).attachedPaths;
    rememberSessionAttachments(sessionId, deliveredFiles);
    settleAttachments?.(true);
    if (storedTurn?.prompt_context !== undefined) reportedContextIds = historyPromptContext(storedTurn).pins;
    const deliveredPins = reportedContextIds ?? _contextIds;
    const memoryKeys = [
      _memoryInjectedKey(topic, _effectiveAgent),
      _memoryInjectedKey(topic, resolvedAgent),
    ];
    const changed = deliveredPins.length || _includeTopicMemory || _attachedFiles.length;

    if (deliveredPins.length) {
      if (!(adhoc && lookback === 0) && sessionId) {
        const injected = getInjectedInto();
        injected[sessionId] = [...new Set([...(injected[sessionId] || []), ...deliveredPins])];
        setInjectedInto(injected);
      }
    }
    if (_includeTopicMemory && !adhoc) {
      delete _memorySelectionOverrides[_memoryOverrideKey(topic, _effectiveAgent, false)];
      memoryKeys.forEach(key => {
        if (key) {
          _memoryInjectedInto[key] = _topicMemoryForSend.revision;
        }
      });
    }
    clearPendingContext();
    if (changed) {
      updatePinCount();
      if (pinPanel.classList.contains('open')) renderPinPanel();
    }
  }

  function saveCartTurn() {
    if (!msgId) return;
    const fileIds = _attachedFiles.map(file => file.id).filter(Boolean);
    const pinIds = nativeShell ? [] : adhoc ? (reportedContextIds ?? _contextIds) : _contextIds;
    const revision = !nativeShell && _includeTopicMemory ? _topicMemoryForSend.revision : null;
    const cartAgent = adhoc ? (resolvedAgent || _effectiveAgent) : _effectiveAgent;
    savePendingCartTurn(msgId, fileIds.length || pinIds.length || revision
      ? { topic, agent: cartAgent, adhoc, fileIds, pinIds, revision, lookback, lookbackItems: selectedLookbackItems }
      : null);
  }

  function markSessionContextPending() {
    if (nativeShell) return;
    saveCartTurn();
    clearPendingContext();
    clearPendingContext = trackPendingCartContext(
      { topic, agent: adhoc ? (resolvedAgent || _effectiveAgent) : _effectiveAgent, adhoc },
      adhoc ? (reportedContextIds ?? _contextIds) : _contextIds,
      _includeTopicMemory ? _topicMemoryForSend.revision : null,
      selectedLookbackItems,
    );
  }

  function startStatusFallback(id) {
    if (statusTimer || !id) return;
    const MAX_POLLS = 960;  // 32 min at 2s intervals — covers 30 min default timeout
    let count = 0;
    const timeoutFallback = () => {
      completedFromStatus = true;
      stopStatusFallback();
      if (raw || firstDataReceived) {
        parkInterruptedPartial(raw, 'Recovery timed out.');
      } else {
        freezeThinking();
        showError('Response timed out.');
      }
      finalizeQuotaTracking();
    };
    const doPoll = async () => {
      count++;
      try {
        const data = await readTurnStatus(id);
        if (!data) {
          if (count >= MAX_POLLS) timeoutFallback();
          return;
        }
        if (data.status === 'done') {
          liveBookmarkState = data.bookmarked;
          if (completionRendered || completedFromStatus) return;
          resolvedAgent = data.agent || resolvedAgent;
          const completedSessionId = data.session_id || data.stats?.session_id || lastSessionId;
          if (completedSessionId && !adhoc) _sessionIds[`${topic}@${resolvedAgent || '_'}`] = completedSessionId;
          markSessionContextDelivered(completedSessionId, data);
          turnStatus = 'done';
          if (adoptCompletedBubbleRenderedElsewhere()) {
            finalizeQuotaTracking();
            return;
          }
          completedFromStatus = true;
          completionRendered = true;
          stopStatusFallback();
          doneTime = new Date().toISOString();
          const reconnectMsg = 'Connection interrupted — recovering…';
          const ssePart = statusBuf.replace(reconnectMsg, '').trim();
          if (data.status_raw && data.status_raw.trim().length > ssePart.length) {
            statusBuf = data.status_raw;
          }
          const position = captureTranscriptPosition(thinkingBubble);
          const wasAtBottom = position.atBottom;
          removeThinking();
          if (!showStoredResponse(data.content || '', { reveal: false })) {
            controller.abort();
            finalizeQuotaTracking();
            return;
          }
          bubble.classList.add('history-item');
          if (resolvedAgent) bubble.dataset.agent = resolvedAgent;
          bubble._historyContent = raw;
          addPinButton(bubble, msgId, topic, resolvedAgent, data.session_id || null);
          addBookmarkButton(bubble, msgId, topic, resolvedAgent);
          if (!nativeShell) {
            addReplyButton(bubble, topic, resolvedAgent, !!adhoc);
            addBadResponseButton(bubble, msgId, topic, resolvedAgent, !!data.marked_bad);
          }
          const completedAt = data.completed_at || data.stats?.completed_at || doneTime;
          if (!statsEl && data.stats) statsEl = addStats(bubble, data.stats, completedAt);
          if (statsEl) {
            // Anchor to bubble, not messages.appendChild(statsEl) — a tail-append
            // would relocate statsEl to the end of `messages` and strand it below
            // any turn on another topic/agent that appended its own message
            // during this turn's polling interval (bubble was placed above by
            // showStoredResponse(), so this is just re-affirming adjacency).
            bubble.after(statsEl);
            addDeepDiveButton(bubble, topic, resolvedAgent, !!adhoc, statsEl, msgId, completedAt);
          }
          liveSessionTurnCount = parseInt(data.session_turn_count || '0', 10) || liveSessionTurnCount;
          _advisoryTurnCount = liveSessionTurnCount;
          liveCtxSpan.dataset.sessionTurnCount = String(liveSessionTurnCount);
          if (completedSessionId) liveCtxSpan.dataset.sessionId = completedSessionId;
          renderLiveContext(!!data.adhoc);
          if (!adhoc && !suppressChipTurnCount) _updateChipTurnCount(topic, resolvedAgent || null, completedSessionId || null, liveSessionTurnCount);
          if (chainMarker && !adhoc) updateRouteChainMarkerTurnCount(chainMarker, 'origin', liveSessionTurnCount);
          evaluateAdvisory();
          let storedTools = [];
          if (data.context) {
            try {
              storedTools = typeof data.context === 'string' ? JSON.parse(data.context) : data.context;
              if (!Array.isArray(storedTools)) storedTools = [];
            } catch {}
          }
          liveCtxSpan.dataset.hasTrace = _hasTraceContent(data.status_raw, storedTools.length ? storedTools : liveToolEvents, data.content || '') ? 'true' : 'false';
          renderCompletionTools(storedTools.length ? storedTools : liveToolEvents);
          addCompletionTimestamp();
          refreshContextIndicators({ force: true });
          if (wasAtBottom) scrollToRevealBubble(bubble);
          else restoreTranscriptPosition(position);
          if (flowRunId && msgId) watchFlowRun(flowRunId, msgId, flowRoute || route);
          if (flowRoute || route) refreshRouteTurnCounts(flowRoute || route, { force: true });
          controller.abort();
          finalizeQuotaTracking();
        } else if (data.status === 'error') {
          completedFromStatus = true;
          turnStatus = 'error';
          stopStatusFallback();
          liveBookmarkState = data.bookmarked;
          if (!String(data.content || '').trim() && !bookmarkOnlyHistory) {
            removeThinking();
            controller.abort();
            finalizeQuotaTracking();
            return;
          }
          if (removeUnbookmarkedLiveGroup()) {
            controller.abort();
            finalizeQuotaTracking();
            return;
          }
          if (raw || firstDataReceived) {
            parkInterruptedPartial(data.content || raw);
          } else {
            discardInterruptedStatusBubble(data.content) || freezeThinking();
            showError(data.content);
          }
          controller.abort();
          finalizeQuotaTracking();
        } else if (data.status === 'cancelled') {
          completedFromStatus = true;
          turnStatus = 'cancelled';
          stopStatusFallback();
          liveBookmarkState = data.bookmarked;
          renderCancelledThinking(cancelledTurnLabel(data.content));
          if (data.session_turn_count != null) {
            liveSessionTurnCount = parseInt(data.session_turn_count, 10) || liveSessionTurnCount;
            resolvedAgent = data.agent || resolvedAgent;
            const cancelledSessionId = data.session_id || lastSessionId;
            if (cancelledSessionId && !adhoc) _sessionIds[`${topic}@${resolvedAgent || '_'}`] = cancelledSessionId;
            if (!adhoc && !suppressChipTurnCount) _updateChipTurnCount(topic, resolvedAgent || null, cancelledSessionId || null, liveSessionTurnCount);
            if (chainMarker && !adhoc) updateRouteChainMarkerTurnCount(chainMarker, 'origin', liveSessionTurnCount);
            if (flowRoute || route) refreshRouteTurnCounts(flowRoute || route, { force: true });
          }
          controller.abort();
          finalizeQuotaTracking();
        } else if (data.status === 'pending') {
          if (data.content && !thinkingFrozen) raw = data.content;
          // Recover status from DB once. Use length comparison so the richer source
          // wins: DB status_raw beats a bare "Connection interrupted" message, but
          // SSE-delivered text that is longer than the DB snapshot is kept as-is.
          if (!thinkingFrozen && !statusRecoveredFromDb) {
            const reconnectMsg = 'Connection interrupted — recovering…';
            const ssePart = statusBuf.replace(reconnectMsg, '').trim();
            if (data.status_raw && data.status_raw.trim().length > ssePart.length) {
              statusBuf = data.status_raw + '\n' + reconnectMsg;
              statusRecoveredFromDb = true;
            } else if (data.context && !ssePart) {
              try {
                const dbTools = typeof data.context === 'string' ? JSON.parse(data.context) : data.context;
                if (Array.isArray(dbTools) && dbTools.length > liveToolEvents.length) {
                  statusBuf = dbTools.map(toolLabel).join('\n') + '\n' + reconnectMsg;
                  statusRecoveredFromDb = true;
                }
              } catch {}
            }
          }
          if (!thinkingFrozen) updateThinkingPreview();
        }
        if (count >= MAX_POLLS && !completedFromStatus && !completionRendered) timeoutFallback();
      } catch {
        if (count >= MAX_POLLS) timeoutFallback();
      }
    };
    _activePollImmediate = doPoll;
    doPoll();
    statusTimer = setInterval(doPoll, 2000);
  }

  // Compute pinned IDs to inject — works for both session and adhoc turns
  let _effectiveAgent = agent || (submittedChip?.topic === topic ? submittedChip.agent : null);
  if (!_effectiveAgent) {
    try {
      const topics = await _acTopics();
      _effectiveAgent = topics.find(t => t.name === topic)?.agent || null;
    } catch {}
  }
  const availability = opts.retryContext ? null : await checkAttachedFiles(topic, stagedFiles);
  const _topicMemoryForSend = await _topicMemoryStateForSend(
    topic, _effectiveAgent, adhoc, !opts.retryContext && stagedFiles.some(file => file.selected !== false),
  );
  const _includeTopicMemory = opts.retryContext?.mem ?? (_topicMemoryForSend.selected
    && !hasPendingCartMemory({ topic, agent: _effectiveAgent, adhoc }, _topicMemoryForSend.revision));
  let _contextIds;
  let _attachedFiles;
  if (opts.retryContext) {
    _contextIds = opts.retryContext.pins;
    _attachedFiles = opts.retryContext.attachedFiles
      ?? opts.retryContext.attachedPaths.map(path => ({ path }));
  } else {
    const pinnedIds = nativeShell
      ? selectedPins.map(item => item.id)
      : _injectablePinnedIds(topic, _effectiveAgent, adhoc, selectedPins);
    const extraPinnedIds = Array.isArray(opts.extraPinnedIds) ? opts.extraPinnedIds : [];
    const excludedIds = new Set(serverLookbackExclusions ?? lookbackWindowIds);
    _contextIds = [...new Set([...lookbackIds, ...pinnedIds.filter(id => !excludedIds.has(id)), ...extraPinnedIds])];
    _attachedFiles = getAttachmentsForSend({ topic, agent: _effectiveAgent, adhoc }, stagedFiles, availability, opts.broadcastTarget);
  }
  if (!nativeShell) {
    const activeSessionId = !adhoc ? (_sessionIds[`${topic}@${_effectiveAgent || '_'}`] || null) : null;
    const activeSessionTurns = activeSessionId ? (_sessionTurnCounts[activeSessionId] || 0) : 0;
    renderLiveContext(adhoc, activeSessionTurns);
    liveCtxSpan.dataset.mem = _includeTopicMemory ? 'true' : 'false';
    if (_effectiveAgent) liveCtxSpan.dataset.agent = _effectiveAgent;
    if (activeSessionId) liveCtxSpan.dataset.sessionId = activeSessionId;
    if (activeSessionTurns) liveCtxSpan.dataset.sessionTurnCount = String(activeSessionTurns);
  }
  const chatPayload = {
    message, topic, agent, lookback, adhoc, source,
    ...(parsed.loopPasses ? { loop_passes: parsed.loopPasses } : {}),
    ...(flowRoute ? { flow_route: flowRoute, ...(flowRunId ? { flow_run_id: flowRunId } : {}) } : {}),
    ...(!nativeShell && adhoc && lookback > 0
      ? (serverLookbackExclusions ? { lookback_excluded_ids: serverLookbackExclusions } : { lookback_via_pins: true })
      : {}),
    ...(_includeTopicMemory ? { include_topic_memory: true } : {}),
    ...(_contextIds.length ? { pinned_ids: _contextIds } : {}),
    ...(_attachedFiles.length ? { attached_paths: _attachedFiles.map(file => file.path) } : {}),
  };
  if (chatPayload.attached_paths) liveCtxSpan.dataset.attachedPaths = JSON.stringify(chatPayload.attached_paths);

  async function approveProvider(result) {
    if (result.error !== 'provider_approval_required' || !result.approval_token
        || chatPayload.provider_approval || controller.signal.aborted
        || document.getElementById('restart-modal').classList.contains('open')) return false;
    const approved = await confirmRestartWithRunningPrompts([], {
      header: 'Provider approval',
      title: 'Allow this provider for one turn?',
      copy: result.detail,
      confirmLabel: 'Allow once',
    });
    if (!approved || controller.signal.aborted) return false;
    chatPayload.provider_approval = result.approval_token;
    return true;
  }

  try {
    trackCartAttachments();
    markSessionContextPending();
    startProcPoll({ hold: true });
    const transportMode = await realtimeTransportMode;
    if (transportMode !== 'sse' && realtimeV1) {
      try {
        const startChat = () => realtimeV1.start(chatPayload, lateResult => {
          // The chat.start command timed out client-side (see the
          // "everSent" branch of rejectCommand) but actually reached the
          // server, and this is its delayed, authoritative reply arriving
          // after we already rendered a timeout error below. Attach the
          // real msg_id so the already-shown bubble is recognized as this
          // turn — reconcilePendingBubble (inside attachMsgId) also cleans
          // up a duplicate "pending" bubble if realtime discovery already
          // spawned one for this msg_id in the meantime — then recover the
          // real content the same way an interrupted stream does.
          if (lateResult?.ok && lateResult.msg_id) {
            acceptChatStart(lateResult.context_ids);
            if (msgId || completedFromStatus || completionRendered) return;
            if (!attachMsgId(lateResult.msg_id)) return;
            trackCartAttachments();
            markSessionContextPending();
            detachedPolling = true;
            startStatusFallback(msgId);
          }
        });
        let result = await startChat();
        if (!result.ok && await approveProvider(result)) result = await startChat();
        if (!result.ok) {
          if (result.msg_id) attachMsgId(result.msg_id);
          if (result.status === 409 && Array.isArray(result.worktrees) && result.worktrees.length) {
            freezeThinking();
            showError(result.error || 'Worktree sync requires attention before starting another turn.');
            renderWorktreeBlockers(result.worktrees);
            completionRendered = true;
            return;
          }
          const err = new Error(result.detail || result.error || 'Unable to start response.');
          err.realtimeCommandResult = true;
          throw err;
        }
        flowRunId = result.flow_run_id || flowRunId;
        if (opts.onFlowRunId) { opts.onFlowRunId(flowRunId); flowRunIdEmitted = true; }
        attachMsgId(result.msg_id);
        applyResolvedQuotaProvider(result);
        acceptChatStart(result.context_ids);
        markSessionContextPending();
        detachedPolling = true;
        // From here on, the WS reconnect flow (not this closure's thinking-preview
        // machinery) owns the wip bubble's lifecycle — including removing/replacing
        // it on completion. Mark thinkingFrozen so the early "reveal thinking bubble"
        // requestAnimationFrame (scheduled at bubble creation, before this branch
        // runs) no-ops if it fires late instead of clobbering the completion path's
        // own scroll positioning.
        thinkingFrozen = true;
        reconnectPendingItem({
          id: msgId,
          topic,
          agent: resolvedAgent || agent,
          adhoc,
          content: '',
          status: 'pending',
        }, thinkingBubble, {
          // Settle the turn even when there is no pending bubble to replace.
          onSettled: (data, streamEnded) => {
            if (!data || !['done', 'error', 'cancelled'].includes(data.status)) {
              // The end of the stream can bound a before/after sample even
              // if the stored response still needs to be recovered.
              if (streamEnded && gaugeTypeFor(quotaBackend) !== 'antigravity') {
                finalizeQuotaTracking({ statusKnown: false });
              }
              startStatusFallback(msgId);
              return;
            }
            lastSessionId = data.session_id || data.stats?.session_id || lastSessionId;
            turnStatus = data.status;
            if (turnStatus === 'done') {
              resolvedAgent = data.agent || resolvedAgent;
              if (lastSessionId && !adhoc && !nativeShell) {
                _sessionIds[`${topic}@${resolvedAgent || '_'}`] = lastSessionId;
              }
              markSessionContextDelivered(lastSessionId, data);
            }
            finalizeQuotaTracking();
          },
          onProcessing: startShellRunningStatus,
        });
        return { flowRunId, msgId };
      } catch (err) {
        if (transportMode === 'websocket' || err.realtimeCommandResult) throw err;
        // A transport failure before command.result may fall back in auto mode.
        // A command.result is authoritative and must never be submitted again.
      }
    } else if (transportMode === 'websocket') {
      throw new Error('WebSocket transport is unavailable in this browser.');
    }
    const postChat = () => fetch('/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatPayload),
      // For UI sends, !N is resolved into explicit pinned_ids from the current list.
      signal: controller.signal,
    });
    let res = await postChat();
    let err = res.ok ? null : await res.json().catch(() => ({}));
    if (err && await approveProvider(err)) {
      res = await postChat();
      err = res.ok ? null : await res.json().catch(() => ({}));
    }
    if (err) {
      if (res.status === 400 && err.error && err.error.includes('not found')) {
        freezeThinking();
        showAgentCreatePrompt(agent, () => sendMessage(text));
        return;
      }
      if (res.status === 409 && Array.isArray(err.worktrees) && err.worktrees.length) {
        freezeThinking();
        showError(err.error || 'Worktree sync requires attention before starting another turn.');
        renderWorktreeBlockers(err.worktrees);
        completionRendered = true;
        return;
      }
      throw new Error(err.detail || err.error || `HTTP ${res.status}`);
    }
    if (!res.body) throw new Error(`HTTP ${res.status}`);
    const responseFlowRunId = res.headers.get('X-Squid-Flow-Run-Id');
    if (flowRoute && responseFlowRunId) {
      flowRunId = responseFlowRunId;
      liveCtxSpan.dataset.flowRunId = flowRunId;
      if (chainMarker) chainMarker.dataset.flowRunId = flowRunId;
      thinkingBubble.dataset.flowRunId = flowRunId;
      bubble.dataset.flowRunId = flowRunId;
    }
    // Origin Broadcast: hand the flow_run_id back to the orchestrator as soon
    // as headers arrive — not after this whole turn finishes streaming — so
    // sibling targets can fire without waiting on this one to complete.
    if (opts.onFlowRunId) { opts.onFlowRunId(flowRunId); flowRunIdEmitted = true; }
    if (!msgId) attachMsgId(res.headers.get('X-Squid-Msg-Id'));
    consumeLookbackSelection();
    if (!adhoc) markSessionContextPending();

    const reader  = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let eventName = null;
    let dataLineCount = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();

      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
          dataLineCount = 0;
        } else if (line.startsWith('data:')) {
          // Match EventSource parsing: one optional space after "data:" is a
          // field separator, not payload content.
          const field = line.slice(5);
          const data = field.startsWith(' ') ? field.slice(1) : field;
          dataLineCount++;

          if (eventName === 'meta') {
            try {
              const meta = JSON.parse(data);
              if (nativeShell && Number.isFinite(meta.shell_timeout) && meta.shell_timeout > 0) {
                shellTimeoutSeconds = meta.shell_timeout;
                refreshShellWaitingStatus();
              }
              if (Array.isArray(meta.context_ids)) reportedContextIds = meta.context_ids;
              resolvedAgent = meta.agent || null;
              if (adhoc) markSessionContextPending();
              const metaRuntime = runtimeRef(meta.harness || '', meta.provider || null);
              applyResolvedQuotaProvider(meta);
              const resolvedAdhoc = adhoc; // server echoes back what we sent; use closure as reliable source
              const newTag = makeTopicTag(topic, resolvedAgent, { adhoc: resolvedAdhoc, clickable: true, lookback, backend: metaRuntime || null });
              responseHeaderTag.replaceWith(newTag);
              responseHeaderTag = newTag;
              const newThinkingTag = makeTopicTag(topic, resolvedAgent, { adhoc: resolvedAdhoc, clickable: true, lookback, backend: metaRuntime || null });
              thinkingHeaderTag.replaceWith(newThinkingTag);
              thinkingHeaderTag = newThinkingTag;
              // Flow/broadcast user bubbles show the full live route, not
              // whichever single agent reported meta first.
              if (userBubble && !broadcastAgents && !displayFlowRoute) {
                const newUserTag = makeTopicTag(topic, resolvedAgent, { adhoc: resolvedAdhoc, clickable: true, lookback, backend: metaRuntime || null });
                if (userTopicTag) {
                  userTopicTag.replaceWith(newUserTag);
                } else if (resolvedAgent || topic !== 'default') {
                  const content = userBubble.firstElementChild;
                  if (content) {
                    content.insertBefore(document.createTextNode(' '), content.firstChild);
                    content.insertBefore(newUserTag, content.firstChild);
                  }
                }
              }
              if (updateComposerRoute && stickyChip === submittedChip) {
                const resolvedLookbackKey = _lookbackSelectionKey(topic, lookback, resolvedAgent);
                const currentSelection = _lookbackSelections.get(lookbackKey);
                if (adhoc && lookback > 0 && resolvedLookbackKey !== lookbackKey && currentSelection) {
                  _lookbackSelections.set(resolvedLookbackKey, currentSelection);
                  _lookbackSelections.delete(lookbackKey);
                }
                setTopicChip(topic, resolvedAgent, resolvedAdhoc, lookback, {
                  route,
                  chainTarget,
                  chainTargetFresh,
                  chainOperator,
                  chainRounds,
                  chainTargetTopic,
                  followHistoryFilter: !(adhoc && lookback > 0),
                  suppressTurnCount: suppressChipTurnCount,
                });
              }
              if (meta.msg_id) {
                queuePosition = null;
                attachMsgId(meta.msg_id);
                renderLiveContext();
                bubble.dataset.topic = topic;
                if (resolvedAgent) {
                  bubble.dataset.agent = resolvedAgent;
                  thinkingBubble.dataset.agent = resolvedAgent;
                  // Agent wasn't known at send time (e.g. default agent) — now that it's
                  // resolved, re-check whether this live group matches the active filter.
                  if (!searchActive && (hasHistoryFilterScope() || hasResponseOnlyFilter())) setLiveGroupHidden(true);
                }
                addPinButton(bubble, msgId, topic, resolvedAgent);
                addBookmarkButton(bubble, msgId, topic, resolvedAgent);
                if (!nativeShell) {
                  addReplyButton(bubble, topic, resolvedAgent, !!adhoc);
                  addBadResponseButton(bubble, msgId, topic, resolvedAgent);
                }
              }
            } catch {}
            eventName = null;

          } else if (eventName === 'queued') {
            try {
              const info = JSON.parse(data);
              queuePosition = info.position;
              if (msgId != null) liveQueuedTurnHandlers.set(msgId, markDequeued);
              shellWaitingQueued = true;
              killBtn.style.display = '';
              setThinkingText(`#${info.topic} · queued — position ${info.position}`);
              refreshShellWaitingStatus();
            } catch {}
            pollProcs();
            eventName = null;

          } else if (eventName === 'processing') {
            try {
              const info = JSON.parse(data);
              unregisterQueuedTurnHandler();
              queuePosition = null;
              shellWaitingQueued = false;
              setThinkingText(`#${info.topic || topic} · processing…`);
              startShellRunningStatus();
            } catch {}
            pollProcs();
            eventName = null;

          } else if (eventName === 'loading') {
            // ADR-0037: local-model (e.g. Ollama) active load/unload visibility.
            try {
              const info = JSON.parse(data);
              setThinkingText(info.from
                ? `#${topic} · switching ${info.from} → ${info.to}…`
                : `#${topic} · loading ${info.to}…`);
            } catch {}
            eventName = null;

          } else if (eventName === 'stats') {
            try {
              const stats = JSON.parse(data);
              turnStatus = 'done';
              lastSessionId = stats.session_id ?? null;
              if (stats.session_id && !adhoc) {
                _sessionIds[`${topic}@${resolvedAgent || '_'}`] = stats.session_id;
                bubble.dataset.sessionId = stats.session_id;
              }
              const statsTimestamp = stats.completed_at || new Date().toISOString();
              statsEl = addStats(bubble, stats, statsTimestamp);
              addDeepDiveButton(bubble, topic, resolvedAgent, !!adhoc, statsEl, msgId, statsTimestamp);
              if (completionTimestampEl) {
                completionTimestampEl.remove();
                completionTimestampEl = null;
              }
              liveSessionTurnCount = parseInt(stats.session_turn_count || '0', 10) || 0;
              _advisoryTurnCount = liveSessionTurnCount;
              renderLiveContext(!!stats.adhoc);
              liveCtxSpan.dataset.sessionTurnCount = String(liveSessionTurnCount);
              if (stats.session_id) liveCtxSpan.dataset.sessionId = stats.session_id;
              if (!adhoc && !suppressChipTurnCount) _updateChipTurnCount(topic, resolvedAgent || null, stats.session_id || null, liveSessionTurnCount);
              if (chainMarker && !adhoc) updateRouteChainMarkerTurnCount(chainMarker, 'origin', liveSessionTurnCount);
              if (stats.cwd) liveCtxSpan.dataset.cwd = stats.cwd;
              if (resolvedAgent) liveCtxSpan.dataset.agent = resolvedAgent;
              if (stats.session_id && !adhoc && stickyChip && !stickyChip.adhoc) {
                localStorage.setItem(`squid_adv_lta_${stickyChip.topic}_${stickyChip.agent||'_'}_${stats.session_id}`, String(Date.now()));
              }
              evaluateAdvisory();
            } catch {}
            eventName = null;

          } else if (eventName === 'tool') {
            try {
              const tool = JSON.parse(data);
              liveToolEvents.push(tool);
              const label = toolLabel(tool);
              statusBuf += label + '\n';
              updateThinkingPreview();
            } catch {}
            eventName = null;

          } else if (eventName === 'status') {
            // Preserve streaming chunk boundaries exactly. Repeated data fields
            // within one SSE event represent newlines in the source text.
            if (dataLineCount > 1) statusBuf += '\n';
            statusBuf += data;
            updateThinkingPreview();
            // no eventName reset — allow multi-line accumulation

          } else if (eventName === 'done') {
            if (completionRendered) {
              eventName = null;
              continue;
            }
            completionRendered = true;
            turnStatus = 'done';
            stopStatusFallback();
            if (bookmarkOnlyHistory && msgId) {
              try {
                const status = await readTurnStatus(msgId, { signal: AbortSignal.timeout(2000) });
                liveBookmarkState = status?.bookmarked;
              } catch {}
            }
            liveCtxSpan.dataset.hasTrace = (statusBuf.trim() || liveToolEvents.length) ? 'true' : 'false';
            const position = captureTranscriptPosition(thinkingBubble);
            const wasAtBottom = position.atBottom;
            removeThinking();
            invalidateTopicsCache();
            invalidateTopicsManageCache();
            doneTime = new Date().toISOString();
            if (firstDataReceived) {
              if (nativeShell) {
                bubble.classList.add('shell-result');
                setShellResultMetadata(liveCtxSpan, raw);
                contentDiv.textContent = shellResultOutput(raw);
              } else {
                setAssistantMarkdown(contentDiv, raw);
              }
              bubble.classList.add('history-item');
              bubble._historyContent = raw;
              if (shouldShowLiveResponse()) {
                placeResponseBubble();
                // statsEl was created back at the 'stats' event, while bubble was
                // still detached (bubble only joins `messages` here, at 'done') —
                // addStats()'s own bubble.after(el) was a no-op at that time, so
                // this is statsEl's real first insertion. Anchor it to bubble
                // specifically, not messages.appendChild(statsEl): a concurrent
                // turn on another topic/agent can append its own bubble to
                // `messages` while this one is still streaming, and a tail-append
                // would land after it, stranding this turn's stats/diffs below an
                // unrelated later conversation.
                if (statsEl) bubble.after(statsEl);
                renderCompletionTools(liveToolEvents);
                addCompletionTimestamp();
                if (wasAtBottom) scrollToRevealBubble(bubble);
              }
            }
            if (!wasAtBottom) restoreTranscriptPosition(position);
            // Later chain steps (target handoff, "<>" return) are dispatched
            // server-side (agent/flow.py) — not sent from here anymore, so a
            // refresh mid-chain can't strand it. Just watch for them to keep
            // rendering live while this tab stays open.
            if (flowRunId && msgId) watchFlowRun(flowRunId, msgId, flowRoute || route);
            if (flowRoute || route) refreshRouteTurnCounts(flowRoute || route, { force: true });
            // Update ctx label with pin count and store IDs for popup
            renderLiveContext();
            liveCtxSpan.dataset.mem = _includeTopicMemory ? 'true' : 'false';
            markSessionContextDelivered(lastSessionId);
            refreshContextIndicators({ force: true });
            eventName = null;

          } else if (eventName === 'error') {
            turnStatus = 'error';
            stopStatusFallback();
            const errLine = data.trim();
            if (raw || firstDataReceived) {
              parkInterruptedPartial(null, errLine || 'Connection interrupted.');
            } else {
              discardInterruptedStatusBubble(errLine) || freezeThinking();
              showError(errLine);
            }
            if (msgId && !userAborted) {
              detachedPolling = true;
              startStatusFallback(msgId);
            } else {
              completedFromStatus = true;
              completionRendered = true;
            }
            eventName = null;

          } else {
            // Actual response content — accumulate and show in thinking preview
            startShellRunningStatus();
            if (!firstDataReceived) revealResponseBubble();
            if (dataLineCount > 1) raw += '\n';
            else if (raw.length && data.length && /[.!?]$/.test(raw) && /^[A-Z]/.test(data)) raw += ' ';
            raw += data;
            updateThinkingPreview();
          }

        } else if (line === '') {
          eventName = null;
          dataLineCount = 0;
        }
      }
    }
  } catch (err) {
    // Safety net: if this target's request failed before headers ever
    // arrived, don't leave sibling broadcast targets awaiting an id forever.
    if (opts.onFlowRunId && !flowRunIdEmitted) { opts.onFlowRunId(null); flowRunIdEmitted = true; }
    if (!completedFromStatus && err.name !== 'AbortError') {
      // A submitted chat.start can time out while its accepted turn is only
      // just becoming visible after a server restart. Reconcile briefly with
      // authoritative process state before committing a terminal error.
      const recoveredSubmittedTurn = err.realtimeCommandTimedOut
        ? await waitForSubmittedTurnRecovery()
        : false;
      if (msgId || recoveredSubmittedTurn || await recoverMsgIdFromProcesses()) {
        detachedPolling = true;
        statusBuf += (statusBuf ? '\n' : '') + 'Connection interrupted — recovering…';
        updateThinkingPreview();
        startStatusFallback(msgId);
      } else {
        // Freeze/remove the still-live thinkingBubble before showError places its
        // own separate bubble — otherwise finally's `if (!thinkingFrozen)` block
        // below sees an unfrozen bubble and independently retries
        // recoverMsgIdFromProcesses(), and if the process row has since appeared
        // server-side, revives thinkingBubble into a second "Connection
        // interrupted — recovering…" bubble alongside the error already shown.
        // Leave completedFromStatus/completionRendered untouched: a WS
        // chat.start timeout still has a live onLateResult side-channel (see
        // realtimeV1.start above) that must still be able to reconcile this
        // bubble if the server's delayed, authoritative result arrives after.
        discardInterruptedStatusBubble(err?.message) || freezeThinking();
        showError(err?.message || 'Unable to start response stream.');
      }
    }
  } finally {
    // A transport can close while the backend item is still queued, leaving
    // the frozen queue-status row visible. Keep its dequeue registration
    // alive so the status popup can still terminate that exact row.
    if (queuePosition === null) unregisterQueuedTurnHandler();
    releaseProcPoll();
    if (!detachedPolling) stopStatusFallback();
    if (!thinkingFrozen) {
      if (!detachedPolling) {
        // Stream ended without a 'done' event — switch to polling if we have a msgId
        if (!completedFromStatus && !msgId && !userAborted) {
          await recoverMsgIdFromProcesses();
        }
        if (!completedFromStatus && msgId && !userAborted) {
          detachedPolling = true;
          statusBuf += (statusBuf ? '\n' : '') + 'Connection interrupted — recovering…';
          updateThinkingPreview();
          startStatusFallback(msgId);
        } else if (!completedFromStatus) {
          if (!userAborted && raw) {
            parkInterruptedPartial(raw, 'Stream ended — response may be incomplete.');
          } else {
            freezeThinking();
          }
        }
      }
    }
    if (!detachedPolling && !userAborted && !firstDataReceived && !completedFromStatus) {
      if (shouldShowLiveResponse()) {
        placeResponseBubble();
        contentDiv.innerHTML = '<span class="msg-error">No response — backend may be rate-limited or unavailable.</span>';
      }
    }
    if (!detachedPolling && turnStatus !== 'done') removeUnbookmarkedLiveGroup();
    addCompletionTimestamp();
    // A failed or rejected turn can still move the account quota meter, and the
    // before/after snapshot is already in hand — finalize (and record) it here so
    // every path out of sendMessage captures it, not only the successful one.
    if (!detachedPolling) await finalizeQuotaTracking();
  }

  return { flowRunId, msgId };
}

// Origin Broadcast (ADR-0032): sends the same prompt to each listed agent as
// an independent origin turn — no chain envelope, no dispatch coupling
// between them. This is sugar over N normal sendMessage calls, fired in
// parallel: the first call's request goes out immediately and, as soon as
// its response headers arrive (not once its whole turn finishes), hands its
// server-allocated flow_run_id to the rest via onFlowRunId — so siblings
// start within one header round-trip of each other instead of waiting for
// each prior turn to fully complete. agent/flow.py never sees or dispatches
// any of this, since a bare comma-separated route has no operator to
// recognize. Only the first target renders the (shared) user prompt bubble —
// see suppressUserBubble in sendMessage — since every target got the same
// literal prompt and repeating it per agent would just be visual noise.
async function sendOriginBroadcast(text, opts = {}) {
  const parsed = opts.parsedInput ?? parseInput(text);
  const originTargets = parsed.broadcastAgents || parsed.flowOrigins || null;
  if (!originTargets) return;
  const displayFlowRoute = parsed.route || (topicChipEl?.classList.contains('route-chain') ? topicChipEl.textContent.trim() : null);
  if ((opts.source || 'human') === 'human' && opts.updateComposerRoute !== false) {
    if (parsed.broadcastAgents) {
      setTopicChip(parsed.topic, null, false, 0, { route: parsed.route, broadcastAgents: parsed.broadcastAgents });
    } else {
      setTopicChip(parsed.topic, parsed.agent, parsed.adhoc, 0, {
        route: parsed.route,
        chainTarget: parsed.chainTarget,
        chainTargetFresh: parsed.chainTargetFresh,
        chainOperator: parsed.chainOperator,
        chainRounds: parsed.chainRounds,
        chainTargetTopic: parsed.chainTargetTopic,
        flowOrigins: parsed.flowOrigins,
      });
    }
  }
  let resolveSharedFlowRunId;
  const sharedFlowRunId = new Promise(resolve => { resolveSharedFlowRunId = resolve; });
  const sends = originTargets.map((target, i) => {
    const cartSnapshot = opts.cartSnapshots?.get(target.topic) || contextCartSnapshot(target.topic);
    if (i === 0) {
      return sendMessage(text, {
        ...opts,
        parsedInput: parsed,
        cartSnapshot,
        broadcastTarget: target,
        flowRoute: parsed.route,
        displayFlowRoute,
        updateComposerRoute: false,
        onFlowRunId: resolveSharedFlowRunId,
      });
    }
    return sharedFlowRunId.then(flowRunId => sendMessage(text, {
      ...opts,
      parsedInput: parsed,
      cartSnapshot,
      broadcastTarget: target,
      flowRoute: parsed.route,
      displayFlowRoute,
      flowRunId,
      updateComposerRoute: false,
      suppressUserBubble: true,
    }));
  });
  await Promise.all(sends);
}

// ── tooltip ───────────────────────────────────────────────────────────────────
const _ttEl = document.getElementById('app-tooltip');
let _ttAnchor = null;

function _ttPosition(anchor) {
  const r = anchor.getBoundingClientRect();
  const tw = _ttEl.offsetWidth, th = _ttEl.offsetHeight;
  const GAP = 8, MARGIN = 10;
  const top = r.top - th - GAP >= MARGIN ? r.top - th - GAP : r.bottom + GAP;
  const left = Math.max(MARGIN, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - MARGIN));
  _ttEl.style.top = top + 'px';
  _ttEl.style.left = left + 'px';
}

function showTooltip(anchor, text) {
  _ttAnchor = anchor;
  _ttEl.textContent = text;
  _ttEl.classList.add('show');
  _ttPosition(anchor);
}

function hideTooltip() {
  _ttEl.classList.remove('show');
  _ttAnchor = null;
}

document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-tooltip]');
  if (el) showTooltip(el, el.dataset.tooltip);
});
document.addEventListener('mouseout', e => {
  const el = e.target.closest('[data-tooltip]');
  if (el && !el.contains(e.relatedTarget)) hideTooltip();
});
document.addEventListener('touchstart', e => {
  const el = e.target.closest('[data-tooltip]');
  if (el) {
    if (_ttAnchor === el) { hideTooltip(); return; }
    e.preventDefault();
    showTooltip(el, el.dataset.tooltip);
  } else if (_ttAnchor) {
    hideTooltip();
  }
}, { passive: false });

// ── helpers ──────────────────────────────────────────────────────────────────

function toolLabel(tool) {
  const name = tool.name || '';
  if (name === 'GitDiff') {
    const n = tool.file_count ?? (tool.files || []).length;
    return `Changed files: ${n} file${n !== 1 ? 's' : ''}`;
  }
  if (name === 'WorktreeSync') return `Worktree sync: ${tool.status || 'unknown'}`;
  if (name === 'Read' || name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'Diff')
    return `${name}: ${tool.file || ''}`;
  if (name === 'Bash') {
    return `Bash: ${truncate(tool.command || '', bashPreviewLimit())}`;
  }
  if (name === 'Agent') return `Agent: ${truncate(tool.description || '', 70)}`;
  if (name === 'WebFetch' || name === 'WebSearch') return `${name}: ${truncate(tool.query || '', 70)}`;
  if (name === 'TodoWrite') { const n = (tool.todos || []).length; return `TodoWrite: ${n} item${n !== 1 ? 's' : ''}`; }
  return name + (tool.key ? ': ' + truncate(tool.value || '', 50) : '');
}

function changeTools(tools) {
  tools = dedupeToolRecords(tools);
  const syncByWorktree = new Map();
  for (const tool of tools || []) {
    if (tool.name === 'WorktreeSync' && tool.worktree_repo && tool.status) {
      syncByWorktree.set(tool.worktree_repo, tool);
    }
  }
  const gitTools = tools.filter(t => t.name === 'GitDiff');
  if (gitTools.length) {
    return gitTools
      .filter(t => (t.file_count ?? (t.files || []).length) > 0)
      .map(t => {
        const syncTool = t.worktree_repo ? syncByWorktree.get(t.worktree_repo) : null;
        return syncTool
          ? {
              ...t,
              worktree_status: syncTool.status,
              worktree_conflicts: syncTool.conflicts || t.worktree_conflicts || [],
              integration_worktree_path: syncTool.integration_worktree_path || t.integration_worktree_path || '',
            }
          : t;
      });
  }
  return tools.filter(t => t.name === 'Edit' || t.name === 'Write' || t.name === 'MultiEdit' || t.name === 'Diff');
}

// Whether a message has anything worth showing in the "thought trace" popup —
// the free-text status/reasoning stream and/or any recorded tool calls.
function _traceStatusText(statusRaw, finalContent) {
  const trace = String(statusRaw || '').trim();
  const finalText = String(finalContent || '').trim();
  if (!trace || !finalText) return trace;
  if (trace === finalText) return '';
  let stripped = trace;
  while (stripped.endsWith(finalText)) {
    stripped = stripped.slice(0, -finalText.length).trimEnd();
    if (!stripped) return '';
  }
  if (stripped !== trace) return stripped;
  return trace;
}

function _hasTraceContent(statusRaw, contextVal, finalContent = '') {
  if (_traceStatusText(statusRaw, finalContent)) return true;
  try {
    const arr = typeof contextVal === 'string' ? JSON.parse(contextVal) : contextVal;
    return Array.isArray(arr) && arr.length > 0;
  } catch { return false; }
}

function dedupeToolRecords(tools) {
  const seen = new Set();
  const deduped = [];
  for (const tool of tools || []) {
    if (!tool || typeof tool !== 'object') continue;
    const id = tool.tool_use_id;
    if (id) {
      const key = `${tool.name || ''}\0${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    deduped.push(tool);
  }
  return deduped;
}


const DIFF_LCS_MAX_CELLS = 4_000_000;

function diffLineOps(oldLines, newLines) {
  const n = oldLines.length, m = newLines.length;
  if (n * m > DIFF_LCS_MAX_CELLS) return null;
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'same', line: oldLines[i] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'remove', line: oldLines[i] });
      i++;
    } else {
      ops.push({ type: 'add', line: newLines[j] });
      j++;
    }
  }
  for (; i < n; i++) ops.push({ type: 'remove', line: oldLines[i] });
  for (; j < m; j++) ops.push({ type: 'add', line: newLines[j] });
  return ops;
}

function renderDiffLines(container, oldStr, newStr) {
  const oldLines = (oldStr || '').split('\n');
  const newLines = (newStr || '').split('\n');
  const ops = diffLineOps(oldLines, newLines) || [
    ...oldLines.map(line => ({ type: 'remove', line })),
    ...newLines.map(line => ({ type: 'add', line })),
  ];
  const prefix = { same: '  ', remove: '- ', add: '+ ' };
  const cls = { same: 'diff-line diff-same', remove: 'diff-line diff-remove', add: 'diff-line diff-add' };
  for (const op of ops) {
    const el = document.createElement('span');
    el.className = cls[op.type];
    el.textContent = prefix[op.type] + op.line;
    container.appendChild(el);
  }
}

function splitUnifiedDiff(diff) {
  const map = new Map();
  if (!diff) return map;
  const lines = diff.split('\n');
  let path = null, chunk = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (path !== null) map.set(path, chunk.join('\n'));
      const m = line.match(/^diff --git a\/.+ b\/(.+)$/);
      path = m ? m[1] : line;
      chunk = [line];
    } else if (path !== null) {
      chunk.push(line);
    }
  }
  if (path !== null) map.set(path, chunk.join('\n'));
  return map;
}

function _countDiffStats(chunk) {
  let add = 0, del = 0;
  for (const line of chunk.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) add++;
    else if (line.startsWith('-') && !line.startsWith('---')) del++;
  }
  return { add, del };
}

function _allChangedNewLines(chunk) {
  const lines = new Set();
  let newLine = null;
  for (const line of (chunk || '').split('\n')) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = parseInt(hunk[1], 10); continue; }
    if (newLine == null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) { lines.add(newLine++); }
    else if (line.startsWith('-') && !line.startsWith('---')) { /* skip */ }
    else { newLine++; }
  }
  return lines;
}

function _firstChangedNewRange(chunk) {
  let newLine = null;
  let fallback = null;
  let start = null;
  let end = null;
  for (const line of (chunk || '').split('\n')) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      if (start) return { line: start, endLine: end };
      if (fallback) return fallback;
      newLine = parseInt(hunk[1], 10);
      fallback = { line: newLine, endLine: newLine };
      continue;
    }
    if (newLine == null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (!start) start = newLine;
      end = newLine;
      newLine++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      continue;
    } else {
      if (start) return { line: start, endLine: end };
      newLine++;
    }
  }
  if (start) return { line: start, endLine: end };
  return fallback;
}

function renderUnifiedDiffLines(container, diff) {
  let headerDetails = null;
  for (const line of (diff || '').split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('index ') ||
        line.startsWith('--- ') || line.startsWith('+++ ')) {
      if (line.startsWith('diff --git ')) {
        headerDetails = document.createElement('details');
        headerDetails.className = 'diff-header';
        const summary = document.createElement('summary');
        summary.className = 'diff-line diff-file diff-header-summary';
        summary.textContent = line;
        headerDetails.appendChild(summary);
        container.appendChild(headerDetails);
      } else if (headerDetails) {
        const el = document.createElement('span');
        el.className = 'diff-line diff-file';
        el.textContent = line;
        headerDetails.appendChild(el);
      }
      continue;
    }
    headerDetails = null;
    const el = document.createElement('span');
    if (line.startsWith('+')) {
      el.className = 'diff-line diff-add';
    } else if (line.startsWith('-')) {
      el.className = 'diff-line diff-remove';
    } else if (line.startsWith('@@')) {
      el.className = 'diff-line diff-hunk';
    } else {
      el.className = 'diff-line';
    }
    el.textContent = line;
    container.appendChild(el);
  }
}

function _gitDiffFullDisplayPath(file) {
  return file?.old_path ? `${file.old_path} → ${file.path}` : (file?.path || '');
}

function _pathSegments(path) {
  return String(path || '').split(/[\\/]+/).filter(Boolean);
}

function _shortestUniquePathLabels(paths) {
  const segments = paths.map(_pathSegments);
  const depths = segments.map(parts => parts.length ? 1 : 0);
  let changed = true;
  while (changed) {
    changed = false;
    const labels = segments.map((parts, i) => parts.slice(-depths[i]).join('/'));
    const counts = new Map();
    labels.forEach(label => counts.set(label, (counts.get(label) || 0) + 1));
    labels.forEach((label, i) => {
      if (label && counts.get(label) > 1 && depths[i] < segments[i].length) {
        depths[i]++;
        changed = true;
      }
    });
  }
  return segments.map((parts, i) => parts.slice(-depths[i]).join('/'));
}

function _gitDiffDisplayPaths(files) {
  const fullLabels = files.map(_gitDiffFullDisplayPath);
  if (!window.matchMedia?.('(max-width: 768px)').matches) return fullLabels;
  const newLabels = _shortestUniquePathLabels(files.map(file => file.path || ''));
  const oldLabels = _shortestUniquePathLabels(files.map(file => file.old_path || ''));
  return files.map((file, i) => file.old_path ? `${oldLabels[i]} → ${newLabels[i]}` : newLabels[i]);
}

function _isSquidWorktreePath(path) {
  return /(^|\/)\.squid\/worktrees\//.test(path || '');
}

function _gitDiffSourceRepo(tool) {
  if (!tool) return '';
  if (tool.source) return tool.source;
  if (tool.repo && !_isSquidWorktreePath(tool.repo)) return tool.repo;
  if (tool.cwd && !_isSquidWorktreePath(tool.cwd)) return tool.cwd;
  return '';
}

function markVisibleWorktreeResolved(msgId, sourceRepo, message) {
  if (!msgId) return;
  const terminalLabel = /discarded/i.test(message)
    ? 'Discarded'
    : /synced/i.test(message) && !/resolved/i.test(message)
      ? 'Synced'
      : 'Resolved';
  const toggleLabel = terminalLabel === 'Resolved' ? 'Conflict Resolved' : terminalLabel;
  const selector = `.tool-block[data-worktree-msg-id="${CSS.escape(String(msgId))}"]`;
  document.querySelectorAll(selector).forEach(block => {
    if (sourceRepo && _normalizeRealtimeRepo(block.dataset.worktreeRepo) !== _normalizeRealtimeRepo(sourceRepo)) return;
    block.dataset.worktreeStatus = terminalLabel.toLowerCase();
    const notice = block.querySelector('.gitdiff-sync-notice');
    if (notice) notice.textContent = message;
    const actions = block.querySelector('.gitdiff-sync-actions');
    if (actions) {
      const label = document.createElement('span');
      label.className = 'gitdiff-resolved-label';
      label.textContent = terminalLabel;
      actions.replaceWith(label);
    }
    const toggle = block.querySelector('.tool-toggle');
    if (toggle) {
      toggle.textContent = toggle.textContent.replace(/ · (conflict|promotion_failed|pending|active)\b/, ` · ${toggleLabel}`);
    }
  });
}

const realtimeWorktreeStates = new Map();

function _normalizeRealtimeRepo(repo) {
  const value = String(repo || '');
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

function _realtimeWorktreeKey(msgId, repo) {
  return `${msgId}\0${_normalizeRealtimeRepo(repo)}`;
}

function applyRealtimeWorktreeChange(frame) {
  const msgId = Number(frame.msg_id);
  const repo = frame.payload?.repo || '';
  const status = frame.payload?.status;
  if (!Number.isFinite(msgId) || !status) return;
  realtimeWorktreeStates.set(_realtimeWorktreeKey(msgId, repo), status);
  while (realtimeWorktreeStates.size > 1000) {
    realtimeWorktreeStates.delete(realtimeWorktreeStates.keys().next().value);
  }
  const messagesByStatus = {
    synced: 'Worktree synced. Future turns for this topic can start normally.',
    resolved: 'Worktree resolved and synced. Future turns for this topic can start normally.',
    discarded: `Discarded — this turn's changes were never applied to the main checkout.`,
  };
  if (messagesByStatus[status]) {
    markVisibleWorktreeResolved(msgId, repo, messagesByStatus[status]);
    refreshAllRevertButtons({ force: true });
  } else if (frame.payload?.auto_resolve_finished) {
    const selector = `.tool-block[data-worktree-msg-id="${CSS.escape(String(msgId))}"]`;
    document.querySelectorAll(selector).forEach(block => {
      if (repo && _normalizeRealtimeRepo(block.dataset.worktreeRepo) !== _normalizeRealtimeRepo(repo)) return;
      const button = [...block.querySelectorAll('.gitdiff-resolve-worktree-btn')]
        .find(candidate => candidate.textContent === 'Resolving...');
      if (button) {
        button.disabled = false;
        button.textContent = 'Auto-Resolve';
        if (frame.payload?.error) button.title = frame.payload.error;
      }
      const notice = block.querySelector('.gitdiff-sync-notice');
      if (notice) notice.textContent = frame.payload?.error
        ? `Auto-resolve failed: ${frame.payload.error}`
        : 'Auto-resolve finished with unresolved conflicts. Review the files and retry.';
    });
  }
}

// Revert is "undo what I just saw," not time travel — past this window other
// work has almost certainly built on top of the file, so the eligibility
// check (which scans every later message in the topic) is skipped entirely.
const REVERT_WINDOW_MS = 24 * 60 * 60 * 1000;

function _withinRevertWindow(timestamp) {
  if (!timestamp) return true;  // no timestamp (e.g. a just-finished live response) is always "now"
  const t = new Date(timestamp).getTime();
  return Number.isFinite(t) && Date.now() - t < REVERT_WINDOW_MS;
}

function makeDeferredDiff(endpoint, toggle, container, expandedClass) {
  const scroll = document.createElement('div');
  scroll.className = 'diff-scroll';
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Diff');
  const lines = document.createElement('div');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'btn-ghost';
  more.hidden = true;
  scroll.append(lines, status, more);

  let started = false;
  toggle.setAttribute('aria-expanded', 'false');
  let offset = 0;
  let cursor = null;
  async function loadPage() {
    if (more.getAttribute('aria-disabled') === 'true') return;
    more.setAttribute('aria-disabled', 'true');
    status.textContent = 'Loading diff…';
    try {
      const url = new URL(endpoint, location.href);
      url.searchParams.set('offset', offset);
      if (cursor !== null) url.searchParams.set('cursor', cursor);
      const response = await fetch(url);
      const data = await response.json();
      if (response.status === 409) {
        offset = 0;
        cursor = null;
        lines.replaceChildren();
        status.textContent = data.error;
        more.textContent = 'Reload diff';
        more.hidden = false;
        return;
      }
      if (!response.ok || typeof data.diff !== 'string') {
        throw new Error(data.error || 'Unable to load diff');
      }
      renderUnifiedDiffLines(lines, data.diff.replace(/\n$/, ''));
      status.textContent = '';
      offset = data.next_offset;
      cursor = data.next_cursor ?? null;
      if (offset == null && document.activeElement === more) {
        scroll.focus({ preventScroll: true });
      }
      more.hidden = offset == null;
      more.textContent = 'Load more';
    } catch (error) {
      status.textContent = error.message || 'Unable to load diff';
      more.textContent = 'Retry';
      more.hidden = false;
    } finally {
      more.removeAttribute('aria-disabled');
    }
  }

  more.addEventListener('click', loadPage);
  toggle.addEventListener('click', () => {
    const expanded = container.classList.toggle(expandedClass);
    toggle.setAttribute('aria-expanded', String(expanded));
    if (expanded && !started) {
      started = true;
      void loadPage();
    }
  });
  return scroll;
}

function makeToolBlock(tool, msgId, timestamp, messageTopic = null) {
  const name = tool.name || '';
  const block = document.createElement('div');
  block.className = 'tool-block';

  const hasDiff = name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'Diff' || name === 'GitDiff';
  if (!hasDiff) {
    const label = document.createElement('span');
    label.className = 'tool-label';
    if (name === 'Read')   label.textContent = 'Read: ' + (tool.file || '');
    else if (name === 'Bash')  label.textContent = 'Bash: ' + truncate(tool.command || '', bashPreviewLimit());
    else if (name === 'Agent') label.textContent = 'Agent: ' + truncate(tool.description || '', 80);
    else if (name === 'WebFetch' || name === 'WebSearch')
      label.textContent = name + ': ' + truncate(tool.query || '', 80);
    else if (name === 'TodoWrite') {
      const n = (tool.todos || []).length;
      label.textContent = `TodoWrite: ${n} item${n !== 1 ? 's' : ''}`;
    } else label.textContent = name + (tool.key ? ': ' + truncate(tool.value || '', 60) : '');
    block.appendChild(label);
    return block;
  }

  const toggle = document.createElement('button');
  toggle.className = 'tool-toggle';
  const body = document.createElement('div');
  body.className = 'tool-body';
  if (Number.isInteger(tool.detail_index) && msgId) {
    toggle.textContent = toolLabel(tool);
    body.appendChild(makeDeferredDiff(
      `/chat/${msgId}/diff-tool/${tool.detail_index}`, toggle, block, 'tool-expanded',
    ));
    block.append(toggle, body);
    return block;
  }

  const scroll = document.createElement('div');
  scroll.className = 'diff-scroll';
  if (name !== 'GitDiff') body.appendChild(scroll);

  if (name === 'Edit') {
    toggle.textContent = 'Edit: ' + (tool.file || '');
    renderDiffLines(scroll, tool.old || '', tool.new || '');
  } else if (name === 'MultiEdit') {
    toggle.textContent = 'MultiEdit: ' + (tool.file || '');
    (tool.edits || []).forEach((edit, i) => {
      if (i > 0) { const sep = document.createElement('div'); sep.className = 'diff-sep'; scroll.appendChild(sep); }
      renderDiffLines(scroll, edit.old_string || '', edit.new_string || '');
    });
  } else if (name === 'Write') {
    toggle.textContent = 'Write: ' + (tool.file || '');
    for (const line of (tool.content || '').split('\n')) {
      const el = document.createElement('span');
      el.className = 'diff-line diff-add';
      el.textContent = '+ ' + line;
      scroll.appendChild(el);
    }
  } else if (name === 'Diff') {
    toggle.textContent = 'Diff: ' + (tool.file || 'working tree');
    renderUnifiedDiffLines(scroll, tool.diff || '');
  } else if (name === 'GitDiff') {
    const count = tool.file_count ?? (tool.files || []).length;
    const additions = tool.additions ?? 0;
    const deletions = tool.deletions ?? 0;
    const sourceRepo = _gitDiffSourceRepo(tool);
    const worktreeStatus = tool.worktree_repo
      ? realtimeWorktreeStates.get(_realtimeWorktreeKey(msgId, sourceRepo)) || tool.worktree_status
      : null;
    const worktreeBlocked = !!worktreeStatus && worktreeStatus !== 'synced';
    if (worktreeStatus) block.dataset.worktreeStatus = worktreeStatus;
    const statusLabel = worktreeStatus === 'resolved' ? 'Conflict Resolved' : worktreeStatus;
    const statusSuffix = worktreeBlocked ? ` · ${statusLabel}` : '';
    toggle.textContent = `Changed files: ${count} file${count !== 1 ? 's' : ''}, +${additions} -${deletions}${statusSuffix}`;

    // Track eligibility even while sync is blocked so a later realtime
    // resolved event can populate revert controls without rebuilding the block.
    const revertTrackable = msgId && sourceRepo && _withinRevertWindow(timestamp);
    if (revertTrackable) {
      block.dataset.msgId = String(msgId);
      block.dataset.repo = sourceRepo;
      const revertBar = document.createElement('div');
      revertBar.className = 'gitdiff-revert-bar';
      body.appendChild(revertBar);
    }

    if (worktreeBlocked) {
      if (msgId) block.dataset.worktreeMsgId = String(msgId);
      if (sourceRepo) block.dataset.worktreeRepo = sourceRepo;
      const notice = document.createElement('div');
      notice.className = 'gitdiff-sync-notice';
      const conflicts = Array.isArray(tool.worktree_conflicts) ? tool.worktree_conflicts : [];
      const conflictText = conflicts.length ? conflicts.join(', ') : 'changed files';
      notice.textContent = worktreeStatus === 'conflict'
        ? `Worktree sync conflict: ${conflictText}. New turns for this topic are blocked until the integration worktree is resolved or discarded.`
        : worktreeStatus === 'promotion_failed'
          ? `Worktree sync failed. New turns for this topic are blocked until this worktree is resolved or discarded.`
          : worktreeStatus === 'discarded'
            ? `Discarded — this turn's changes were never applied to the main checkout.`
            : worktreeStatus === 'resolved'
              ? `Conflict resolved — final state applied to the main checkout.`
              : `Worktree sync ${worktreeStatus}. Squid is still promoting this turn; retry or refresh if it does not clear.`;
      if (worktreeStatus === 'discarded') notice.classList.add('gitdiff-sync-notice-discarded');
      if (worktreeStatus === 'resolved') notice.classList.add('gitdiff-sync-notice-resolved');
      body.appendChild(notice);

      const worktreeActionable = worktreeStatus !== 'discarded' && worktreeStatus !== 'resolved';
      if (msgId && sourceRepo && messageTopic && worktreeActionable) {
        const actions = document.createElement('div');
        actions.className = 'gitdiff-sync-actions';
        const firstConflictPath = conflicts[0] || (tool.files || [])[0]?.path || '';
        const targetTurn = msgId ? `turn #${msgId}` : 'this turn';
        const blockerPrefix = tool.worktree_blocker
          ? `This later blocked message points at ${targetTurn}. `
          : `Targets ${targetTurn}. `;
        if (worktreeStatus === 'conflict' && tool.integration_worktree_path && firstConflictPath) {
          const openConflictBtn = document.createElement('button');
          openConflictBtn.type = 'button';
          openConflictBtn.className = 'gitdiff-resolve-worktree-btn';
          openConflictBtn.textContent = 'Conflicts';
          openConflictBtn.title = `${blockerPrefix}Open the conflicted file in the integration worktree.`;
          openConflictBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const conflictFile = `${tool.integration_worktree_path}/${firstConflictPath}`;
            let markerLine = null;
            try {
              const res = await fetch('/localfile?' + new URLSearchParams({ path: conflictFile, _t: Date.now() }));
              if (res.ok) {
                const text = await res.text();
                const idx = text.split('\n').findIndex(line => line.startsWith('<<<<<<<'));
                if (idx >= 0) markerLine = idx + 1;
              }
            } catch {}
            openFileViewer(conflictFile, markerLine, null, null, null, null, { search: '<<<<<<<' });
          });
          actions.appendChild(openConflictBtn);
        }

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'gitdiff-resolve-worktree-btn';
        const retryLabel = worktreeStatus === 'conflict' || worktreeStatus === 'promotion_failed' ? 'Resolve' : 'Retry Sync';
        retryBtn.textContent = retryLabel;
        retryBtn.title = worktreeStatus === 'conflict' || worktreeStatus === 'promotion_failed'
          ? `${blockerPrefix}Apply the saved integration worktree resolution back to the main checkout.`
          : `${blockerPrefix}Retry promoting this isolated turn's changes to the main checkout.`;
        retryBtn.addEventListener('click', async e => {
          e.stopPropagation();
          if (retryBtn.disabled) return;
          retryBtn.disabled = true;
          retryBtn.textContent = 'Resolving...';
          const postRetry = force => fetch(`/chat/${msgId}/worktree/retry`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ topic: messageTopic, repo: sourceRepo, force }),
          }).then(async res => ({ res, data: await res.json().catch(() => ({})) }));
          try {
            let { res, data } = await postRetry(false);
            if (!res.ok && data.conflict_markers_remain) {
              const files = (data.files || []).join(', ') || 'the conflicted file(s)';
              const proceed = await confirmRestartWithRunningPrompts([], {
                header: 'Resolve Conflict',
                title: 'Conflict markers still present',
                copy: `${files} still look${data.files?.length === 1 ? 's' : ''} like they contain conflict-marker ` +
                  `text (<<<<<<< / ======= / >>>>>>>). Promote anyway?`,
                confirmLabel: 'Promote Anyway',
              });
              if (!proceed) {
                retryBtn.disabled = false;
                retryBtn.textContent = retryLabel;
                return;
              }
              ({ res, data } = await postRetry(true));
            }
            if (!res.ok || !data.ok) throw new Error(data.error || 'Resolve failed');
            const resolvedMessage = data.already_resolved
              ? 'Worktree was already resolved. Future turns for this topic can start normally.'
              : worktreeStatus === 'conflict' || worktreeStatus === 'promotion_failed'
                ? 'Worktree resolved and synced. Future turns for this topic can start normally.'
                : 'Worktree synced. Future turns for this topic can start normally.';
            markVisibleWorktreeResolved(msgId, sourceRepo, resolvedMessage);
          } catch (err) {
            const msg = err?.message || 'Resolve failed';
            retryBtn.disabled = false;
            retryBtn.textContent = retryLabel;
            retryBtn.title = msg;
            notice.textContent = `${retryLabel} failed: ${msg}`;
          }
        });
        actions.appendChild(retryBtn);

        if (worktreeStatus === 'conflict') {
          const sep = document.createElement('span');
          sep.className = 'gitdiff-sync-actions-sep';
          actions.appendChild(sep);

          const autoResolveBtn = document.createElement('button');
          autoResolveBtn.type = 'button';
          autoResolveBtn.className = 'gitdiff-resolve-worktree-btn';
          autoResolveBtn.textContent = 'Auto-Resolve';
          autoResolveBtn.title = `${blockerPrefix}Ask the model to merge both sides directly in the integration worktree, using the original turn as context.`;
          autoResolveBtn.addEventListener('click', async e => {
            e.stopPropagation();
            if (autoResolveBtn.disabled) return;
            autoResolveBtn.disabled = true;
            autoResolveBtn.textContent = 'Resolving...';
            let thinkingBubble = null, thinkingContent = null, loader = null;
            const fail = msg => {
              autoResolveBtn.disabled = false;
              autoResolveBtn.textContent = 'Auto-Resolve';
              autoResolveBtn.title = msg;
              notice.textContent = `Auto-resolve failed: ${msg}`;
              if (thinkingBubble) {
                thinkingBubble.classList.remove('msg-thinking');
                if (loader?.parentNode) loader.remove();
                const errEl = document.createElement('div');
                errEl.className = 'msg-error';
                errEl.textContent = msg;
                thinkingBubble.appendChild(errEl);
              }
            };
            try {
              const transportMode = await realtimeTransportMode;
              if (transportMode !== 'sse' && realtimeV1) {
                try {
                  const result = await realtimeV1.autoResolveWorktree(msgId, messageTopic, sourceRepo);
                  if (!result.ok) {
                    const error = new Error(result.detail || result.error || 'Auto-resolve failed');
                    error.realtimeCommandResult = true;
                    throw error;
                  }
                  if (result.already_resolved) {
                    markVisibleWorktreeResolved(msgId, sourceRepo,
                      'Worktree was already resolved. Future turns for this topic can start normally.');
                    return;
                  }
                  const resolveMsgId = Number(result.msg_id);
                  const userBubble = makeUserBubble(
                    'Auto-resolve merge conflict', messageTopic, null, null, true, 0, 'diff_viewer',
                  );
                  const existingBubble = messages.querySelector(`[data-msg-id="${resolveMsgId}"]`);
                  if (existingBubble) messages.insertBefore(userBubble, existingBubble);
                  else messages.appendChild(userBubble);
                  addTimestamp(userBubble, new Date().toISOString(), true);
                  // Global discovery can publish and attach this assistant turn
                  // before command.result reaches the initiating tab. Its own
                  // reconnectPendingItem already owns an existing pending bubble;
                  // a completed bubble needs no watch at all.
                  if (existingBubble) {
                    if (existingBubble.classList.contains('msg-thinking')) thinkingBubble = existingBubble;
                    return;
                  }
                  const pendingItem = {
                    id: resolveMsgId,
                    topic: messageTopic,
                    agent: result.agent || null,
                    provider: result.provider || null,
                    backend: result.provider || null,
                    adhoc: true,
                    prompt: 'Auto-resolve merge conflict',
                    source: 'diff_viewer',
                    status: 'pending',
                    timestamp: new Date().toISOString(),
                  };
                  thinkingBubble = insertPendingHistoryItem(pendingItem);
                  reconnectPendingItem(pendingItem, thinkingBubble);
                  return;
                } catch (error) {
                  if (transportMode === 'websocket' || error?.realtimeCommandResult) throw error;
                }
              } else if (transportMode === 'websocket') {
                throw new Error('WebSocket transport is unavailable in this browser.');
              }
              const res = await fetch(`/chat/${msgId}/worktree/auto-resolve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ topic: messageTopic, repo: sourceRepo }),
              });
              const isStream = res.ok && (res.headers.get('content-type') || '').includes('text/event-stream');
              if (!isStream) {
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data.ok) throw new Error(data.error || 'Auto-resolve failed');
                const resolvedMessage = data.already_resolved
                  ? 'Worktree was already resolved. Future turns for this topic can start normally.'
                  : 'Auto-resolved by the model. Future turns for this topic can start normally.';
                markVisibleWorktreeResolved(msgId, sourceRepo, resolvedMessage);
                return;
              }

              // Real model work is happening now — render it as a normal chat
              // turn (prompt + live thinking + streamed response) instead of
              // hiding it behind a bare button spinner.
              const userBubble = makeUserBubble('Auto-resolve merge conflict', messageTopic, null, null, true, 0, 'diff_viewer');
              messages.appendChild(userBubble);
              addTimestamp(userBubble, new Date().toISOString(), true);

              thinkingBubble = document.createElement('div');
              thinkingBubble.className = 'msg assistant msg-thinking';
              thinkingBubble.dataset.topic = messageTopic;
              const thinkingHeader = document.createElement('div');
              thinkingHeader.className = 'response-header';
              const thinkingHeaderText = document.createElement('span');
              thinkingHeaderText.className = 'response-header-text';
              thinkingHeaderText.appendChild(makeTopicTag(messageTopic, null, { adhoc: true }));
              thinkingHeader.appendChild(thinkingHeaderText);
              thinkingBubble.appendChild(thinkingHeader);
              thinkingContent = document.createElement('div');
              thinkingContent.className = 'thinking-live';
              thinkingBubble.appendChild(thinkingContent);
              loader = addLoader(thinkingContent);
              messages.appendChild(thinkingBubble);
              const attachResolveMsgId = value => {
                const resolveMsgId = parseInt(value || '', 10);
                if (!Number.isFinite(resolveMsgId) || resolveMsgId <= 0) return;
                thinkingBubble.dataset.msgId = String(resolveMsgId);
                reconcilePendingBubble(resolveMsgId, thinkingBubble);
              };
              attachResolveMsgId(res.headers.get('X-Squid-Msg-Id'));
              scrollToBottom();

              let raw = '';
              let statusBuf = '';
              const orderedPreview = createWipPreview();
              const updatePreview = () => {
                if (loader?.parentNode) loader.remove();
                thinkingContent.textContent = orderedPreview(statusBuf, raw);
                scrollToBottom();
              };

              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              let buf = '';
              let eventName = null;
              let resolveResult = null;

              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split('\n');
                buf = lines.pop();
                for (const line of lines) {
                  if (line.startsWith('event:')) {
                    eventName = line.slice(6).trim();
                  } else if (line.startsWith('data:')) {
                    const field = line.slice(5);
                    const data = field.startsWith(' ') ? field.slice(1) : field;
                    if (eventName === 'resolve_result') {
                      try { resolveResult = JSON.parse(data); } catch {}
                    } else if (eventName === 'status') {
                      statusBuf += (statusBuf ? '\n' : '') + data;
                      updatePreview();
                    } else if (eventName === 'tool') {
                      let label = data;
                      try { label = toolLabel(JSON.parse(data)); } catch {}
                      statusBuf += (statusBuf ? '\n' : '') + label;
                      updatePreview();
                    } else if (eventName === 'processing') {
                      try {
                        const info = JSON.parse(data);
                        statusBuf = `#${info.topic || messageTopic} · processing…`;
                      } catch { statusBuf = 'processing…'; }
                      updatePreview();
                    } else if (eventName === 'queued') {
                      try {
                        const info = JSON.parse(data);
                        statusBuf += (statusBuf ? '\n' : '') + `#${info.topic || messageTopic} · queued — position ${info.position}`;
                      } catch {}
                      updatePreview();
                    } else if (eventName === 'error') {
                      throw new Error(data.trim() || 'Auto-resolve failed');
                    } else if (eventName === 'meta') {
                      try { attachResolveMsgId(JSON.parse(data).msg_id); } catch {}
                    } else if (eventName === 'done' || eventName === 'stats' || eventName === 'loading') {
                      // internal turn — no per-event UI beyond the live text below
                    } else {
                      raw += data;
                      updatePreview();
                    }
                  } else if (line === '') {
                    eventName = null;
                  }
                }
              }

              if (!resolveResult || !resolveResult.ok) {
                // The stream closed without a final resolve_result event
                // (dropped connection, backgrounded tab, proxy buffering) —
                // the server may have already finished the resolve before
                // that happened, so check real state before declaring failure.
                let liveStatus = null;
                try {
                  const statusRes = await fetch(`/chat/${msgId}/worktree/status?` +
                    new URLSearchParams({ topic: messageTopic, repo: sourceRepo }));
                  if (statusRes.ok) liveStatus = (await statusRes.json())?.status;
                } catch {}
                if (liveStatus === 'resolved' || liveStatus === 'synced') {
                  thinkingBubble.classList.remove('msg-thinking');
                  if (loader?.parentNode) loader.remove();
                  thinkingContent.innerHTML = raw ? renderAssistantMarkdown(raw) : '';
                  thinkingBubble.classList.add('history-item');
                  markVisibleWorktreeResolved(msgId, sourceRepo,
                    'Auto-resolved by the model. Future turns for this topic can start normally.');
                  return;
                }
                throw new Error(resolveResult?.error || 'Auto-resolve failed');
              }

              thinkingBubble.classList.remove('msg-thinking');
              if (loader?.parentNode) loader.remove();
              thinkingContent.innerHTML = raw ? renderAssistantMarkdown(raw) : '';
              thinkingBubble.classList.add('history-item');
              markVisibleWorktreeResolved(msgId, sourceRepo, 'Auto-resolved by the model. Future turns for this topic can start normally.');
            } catch (err) {
              fail(err?.message || 'Auto-resolve failed');
            }
          });
          actions.appendChild(autoResolveBtn);
        }

        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'gitdiff-discard-worktree-btn';
        discardBtn.textContent = 'Discard Turn';
        discardBtn.title = `${blockerPrefix}Discard only this isolated turn's pending worktree changes; already-applied main checkout changes are not reverted.`;
        discardBtn.addEventListener('click', async e => {
          e.stopPropagation();
          if (discardBtn.disabled) return;
          discardBtn.disabled = true;
          discardBtn.textContent = 'Discarding...';
          try {
            const res = await fetch(`/chat/${msgId}/worktree/discard`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ topic: messageTopic, repo: sourceRepo }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.ok) throw new Error(data.error || 'Discard failed');
            const resolvedMessage = data.already_resolved
              ? 'Worktree was already resolved. Future turns for this topic can start normally.'
              : 'Worktree discarded. Future turns for this topic can start normally.';
            markVisibleWorktreeResolved(msgId, sourceRepo, resolvedMessage);
          } catch (err) {
            const msg = err?.message || 'Discard failed';
            discardBtn.disabled = false;
            discardBtn.textContent = 'Discard Turn';
            discardBtn.title = msg;
            notice.textContent = `Discard failed: ${msg}`;
          }
        });
        actions.appendChild(discardBtn);
        body.appendChild(actions);
      }

      if (tool.integration_worktree_path) {
        const pathLine = document.createElement('div');
        pathLine.className = 'gitdiff-sync-path';
        pathLine.textContent = tool.integration_worktree_path;
        body.appendChild(pathLine);
      }
    }

    const fileList = document.createElement('div');
    fileList.className = 'gitdiff-file-list';
    body.appendChild(fileList);
    const fileDiffs = splitUnifiedDiff(tool.diff || '');
    const omittedPaths = new Set(tool.omitted_paths || []);
    const files = tool.files || [];
    const displayPaths = _gitDiffDisplayPaths(files);
    const fullDisplayPaths = files.map(_gitDiffFullDisplayPath);
    for (const [i, file] of files.entries()) {
      const status = file.status || '?';
      const displayPath = displayPaths[i];
      const fullDisplayPath = fullDisplayPaths[i];
      const chunk = fileDiffs.get(file.path) || fileDiffs.get(file.old_path) || '';
      const isOmitted = omittedPaths.has(file.path) || (file.old_path && omittedPaths.has(file.old_path));
      const firstChangedRange = _firstChangedNewRange(chunk);
      const allChangedLines = _allChangedNewLines(chunk);

      const row = document.createElement('div');
      row.className = 'gitdiff-file-row';
      if (revertTrackable) row.dataset.file = file.path;

      const fileToggle = document.createElement('button');
      fileToggle.className = 'gitdiff-file-toggle';
      fileToggle.title = fullDisplayPath;
      const statusLabel = document.createElement('span');
      statusLabel.textContent = status + ' ';
      const pathLabel = document.createElement('span');
      pathLabel.className = 'gitdiff-file-path';
      pathLabel.textContent = displayPath;
      fileToggle.append(statusLabel, pathLabel);

      // git's own content-based binary detection wins when we have diff text to
      // check; only fall back to the extension guess when there's no chunk to look at
      const isBinary = file.binary ?? (chunk
        ? /\n(?:Binary files |GIT binary patch)/.test(chunk)
        : !_isTextPath(file.path || ''));
      const needsFetch = tool.diff_deferred || isOmitted || (!chunk && file.additions != null);
      let counts = '';
      let fileBody = null;
      if (needsFetch && file.binary !== true && (!isBinary || !chunk)) {
        if (file.additions != null && file.deletions != null) {
          counts = `+${file.additions} -${file.deletions}`;
        }
        if (msgId && sourceRepo) {
          const query = new URLSearchParams({ repo: tool.repo || sourceRepo, path: file.path });
          fileBody = document.createElement('div');
          fileBody.className = 'gitdiff-file-body';
          fileBody.appendChild(makeDeferredDiff(
            `/chat/${msgId}/diff-file?${query}`, fileToggle, row, 'gitdiff-file-expanded',
          ));
        } else {
          fileToggle.classList.add('gitdiff-file-toggle--no-diff');
        }
      } else if (isBinary) {
        fileToggle.classList.add('gitdiff-file-toggle--no-diff');
        const badge = document.createElement('span');
        badge.className = 'gitdiff-binary-badge';
        badge.textContent = 'binary';
        fileToggle.appendChild(badge);
      } else if (chunk) {
        const { add, del } = _countDiffStats(chunk);
        counts = `+${add} -${del}`;
        fileBody = document.createElement('div');
        fileBody.className = 'gitdiff-file-body';
        const fileScroll = document.createElement('div');
        fileScroll.className = 'diff-scroll';
        renderUnifiedDiffLines(fileScroll, chunk);
        fileBody.appendChild(fileScroll);
        fileToggle.addEventListener('click', () => row.classList.toggle('gitdiff-file-expanded'));
      } else {
        fileToggle.classList.add('gitdiff-file-toggle--no-diff');
      }

      if (counts) {
        const countsLabel = document.createElement('span');
        countsLabel.className = 'gitdiff-file-counts';
        countsLabel.textContent = ' ' + counts;
        fileToggle.appendChild(countsLabel);
      }
      row.appendChild(fileToggle);

      const _absPath = file.path
        ? (file.path.startsWith('/') ? file.path : sourceRepo ? sourceRepo + '/' + file.path : null)
        : null;
      if (status !== 'D' && _absPath && !isBinary && !worktreeBlocked) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'gitdiff-file-open';
        openBtn.title = 'Open in file viewer';
        openBtn.setAttribute('aria-label', `Open ${file.path} in file viewer`);
        openBtn.textContent = 'view';
        openBtn.addEventListener('click', e => {
          e.stopPropagation();
          openFileViewer(_absPath, firstChangedRange?.line, firstChangedRange?.endLine, null, allChangedLines);
        });
        row.appendChild(openBtn);
      }

      if (fileBody) row.appendChild(fileBody);

      fileList.appendChild(row);
    }

    if (files.length > 15) {
      fileList.classList.add('gitdiff-file-list--collapsed');
      const showAll = document.createElement('button');
      showAll.type = 'button';
      showAll.className = 'gitdiff-show-all';
      showAll.textContent = `Show all ${files.length} files`;
      showAll.addEventListener('click', () => {
        fileList.classList.remove('gitdiff-file-list--collapsed');
        showAll.remove();
      });
      body.appendChild(showAll);
    }

    if (count <= 10) block.classList.add('tool-expanded');
  }

  toggle.addEventListener('click', () => block.classList.toggle('tool-expanded'));
  block.appendChild(toggle);
  block.appendChild(body);
  return block;
}

async function _doRevert(msgId, repo, filePath) {
  const body = filePath ? { repo, file_path: filePath } : { repo };
  const res = await fetch(`/chat/${msgId}/revert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

function _revertFailureText(data, fallback = 'failed') {
  return data?.failed?.[0]?.error || data?.error || fallback;
}

function confirmDiffRevert({ filePath = null, count = 1 } = {}) {
  const title = filePath ? `Revert ${filePath}?` : `Revert ${count} files?`;
  const copy = filePath
    ? 'This applies a reverse patch directly to the main checkout.'
    : `This applies reverse patches for ${count} files directly to the main checkout.`;
  return confirmRestartWithRunningPrompts([], {
    header: 'Revert Changes',
    title,
    copy,
    confirmLabel: 'Revert',
  });
}

const _revertChecks = new Map();
let _revertChecksActive = 0;
const REVERT_CHECK_CONCURRENCY = 4;

function fetchRevertEligibility(block, { force = false } = {}) {
  const { msgId, repo, worktreeStatus } = block.dataset;
  if (!msgId || !repo) return;
  block.dataset.revertChecked = '1';
  if (worktreeStatus && worktreeStatus !== 'synced' && worktreeStatus !== 'resolved') return;
  const key = JSON.stringify([msgId, repo]);
  const existing = _revertChecks.get(key);
  if (existing) {
    existing.blocks.add(block);
    // A revert during an in-flight read needs one fresh read afterward.
    if (force && existing.running) existing.dirty = true;
    return;
  }
  _revertChecks.set(key, { msgId, repo, blocks: new Set([block]), running: false, dirty: false });
  _drainRevertChecks();
}

function _drainRevertChecks() {
  for (const [key, check] of _revertChecks) {
    if (_revertChecksActive >= REVERT_CHECK_CONCURRENCY) break;
    if (check.running) continue;
    for (const block of check.blocks) {
      if (!block.isConnected) check.blocks.delete(block);
    }
    if (!check.blocks.size) {
      _revertChecks.delete(key);
      continue;
    }
    check.running = true;
    _revertChecksActive++;
    _runRevertCheck(key, check);
  }
}

async function _runRevertCheck(key, check) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`/chat/${check.msgId}/diff-revert-status?repo=${encodeURIComponent(check.repo)}`,
      { signal: controller.signal });
    if (res.ok) {
      const eligibility = await res.json();
      if (!check.dirty) {
        for (const block of check.blocks) {
          if (block.isConnected) _renderRevertEligibility(block, eligibility);
        }
      }
    }
  } catch { /* A later explicit refresh can retry failed checks. */ }
  finally {
    clearTimeout(timeout);
    _revertChecksActive--;
    _revertChecks.delete(key);
    if (check.dirty) {
      check.running = false;
      check.dirty = false;
      _revertChecks.set(key, check);
    }
    _drainRevertChecks();
  }
}

function _renderRevertEligibility(block, eligibility) {
  const { msgId, repo } = block.dataset;
  // Update per-file rows
  for (const row of block.querySelectorAll('.gitdiff-file-row[data-file]')) {
    const fpath = row.dataset.file;
    const status = eligibility[fpath];
    row.querySelector('.gitdiff-revert-btn')?.remove();
    row.classList.toggle('gitdiff-file-row--reverted', status === 'reverted');

    if (status === 'revertable') {
      const btn = document.createElement('button');
      btn.className = 'gitdiff-revert-btn';
      btn.textContent = 'revert';
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const confirmed = await confirmDiffRevert({ filePath: fpath });
        if (!confirmed) return;
        btn.disabled = true; btn.textContent = '…';
        try {
          const data = await _doRevert(msgId, repo, fpath);
          if (data.ok && data.reverted?.length) {
            refreshAllRevertButtons({ force: true });
          } else {
            btn.disabled = false; btn.textContent = 'revert';
            btn.title = _revertFailureText(data);
          }
        } catch { btn.disabled = false; btn.textContent = 'revert'; }
      });
      const openBtn = row.querySelector('.gitdiff-file-open');
      if (openBtn) row.insertBefore(btn, openBtn);
      else {
        const _fb = row.querySelector('.gitdiff-file-body');
        if (_fb) row.insertBefore(btn, _fb); else row.appendChild(btn);
      }
    }
  }

  // Update collection-level revert bar
  const bar = block.querySelector('.gitdiff-revert-bar');
  if (!bar) return;
  bar.innerHTML = '';
  const revertableFiles = Object.entries(eligibility).filter(([, s]) => s === 'revertable');
  if (revertableFiles.length > 1) {
    const btn = document.createElement('button');
    btn.className = 'gitdiff-revert-all-btn';
    btn.textContent = `Revert all ${revertableFiles.length} files`;
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const confirmed = await confirmDiffRevert({ count: revertableFiles.length });
      if (!confirmed) return;
      btn.disabled = true; btn.textContent = '…';
      try {
        const data = await _doRevert(msgId, repo, null);
        if (data.ok && data.reverted?.length) { refreshAllRevertButtons({ force: true }); }
        else {
          btn.disabled = false;
          btn.textContent = `Revert all ${revertableFiles.length} files`;
          btn.title = _revertFailureText(data);
        }
      } catch { btn.disabled = false; btn.textContent = `Revert all ${revertableFiles.length} files`; }
    });
    bar.appendChild(btn);
  }
}

// Revert-eligibility is per-block static info (does a git diff exist / is it
// still revertable) except right after an actual revert, where the working
// tree changed and every block's eligibility may have shifted - hence `force`.
function refreshAllRevertButtons({ force = false } = {}) {
  for (const block of document.querySelectorAll('.tool-block[data-msg-id][data-repo]')) {
    if (!force && block.dataset.revertChecked === '1') continue;
    fetchRevertEligibility(block, { force });
  }
}

function historyPromptTruncateLimit() {
  return window.matchMedia?.('(max-width: 600px)').matches ? 24 : 55;
}

function makeHistoryPromptToggle(prompt) {
  const promptToggle = document.createElement('span');
  promptToggle.className = 'history-prompt';
  const promptToggleText = document.createElement('span');
  promptToggleText.className = 'history-prompt-truncated';
  promptToggleText.textContent = truncate(prompt || '', historyPromptTruncateLimit());
  const promptCaret = document.createElement('span');
  promptCaret.className = 'history-prompt-caret';
  promptCaret.textContent = '▼';
  promptToggle.appendChild(promptToggleText);
  promptToggle.appendChild(promptCaret);
  const promptFullDiv = document.createElement('div');
  promptFullDiv.className = 'history-prompt-full';
  promptFullDiv.textContent = prompt || '';
  const togglePrompt = () => {
    const expanded = promptToggle.classList.toggle('expanded');
    promptCaret.textContent = expanded ? '▲' : '▼';
    promptFullDiv.classList.toggle('visible', expanded);
  };
  promptToggle.addEventListener('click', togglePrompt);
  return { promptToggle, promptFullDiv };
}

function historyRouteChainFromPrompt(prompt) {
  const match = String(prompt || '').match(new RegExp(`(?:^|\\n)Route:\\s*(#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:(?:<>)|=>|>)(?:#${TOPIC_SLUG_SRC})?@${AGENT_SLUG_SRC}!?)(?:\\s|$)`));
  return match ? normalizePromptHistoryRoute(match[1]) : '';
}

function routeChainParts(route) {
  return parseRouteChain(route);
}

function historyItemMatchesRouteOrigin(item, parts) {
  return !!parts
    && (item?.topic || 'default') === parts.topic
    && (item?.agent || null) === parts.origin
    && !!item?.adhoc === parts.originFresh;
}

function historyRouteChainMarkerForItem(item, nextItem, prevItem) {
  const ownRoute = normalizePromptHistoryRoute(item?.flow_route || item?.flowRoute || '');
  if (historyItemMatchesRouteOrigin(item, routeChainParts(ownRoute))) {
    return ownRoute;
  }
  const nextRoute = (nextItem?.prompt_source === 'workflow' || nextItem?.prompt_source === 'system')
    ? historyRouteChainFromPrompt(nextItem.prompt)
    : '';
  const nextParts = routeChainParts(nextRoute);
  if (historyItemMatchesRouteOrigin(item, nextParts)) {
    return nextRoute;
  }
  return '';
}

function appendHistoryRouteChainMarker(route, item, container) {
  if (!route || !container) return null;
  const marker = makeRouteChainMarker(route);
  marker.classList.add('history-item');
  marker.dataset.topic = item.topic || 'default';
  if (item.agent) marker.dataset.agent = item.agent;
  if (item.adhoc) marker.dataset.adhoc = '1';
  container.appendChild(marker);
  return marker;
}

function addThinkingHeightButton(bubble) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'thinking-height-btn hidden';
  btn.title = 'Double thinking height';
  btn.setAttribute('aria-label', 'Double thinking height');
  btn.textContent = '▼';
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const expanded = bubble.classList.toggle('thinking-tall');
    btn.title = expanded ? 'Normal thinking height' : 'Double thinking height';
    btn.setAttribute('aria-label', btn.title);
    btn.textContent = expanded ? '▲' : '▼';
    updateThinkingHeightButton(bubble);
  });
  bubble.appendChild(btn);
  requestAnimationFrame(() => updateThinkingHeightButton(bubble));
  return btn;
}

function updateThinkingHeightButton(bubble) {
  const btn = bubble.querySelector('.thinking-height-btn');
  if (!btn) return;
  const target = bubble.querySelector('.thinking-live, .thinking-expanded .thinking-body');
  const canGrow = !!target && (bubble.classList.contains('thinking-tall') || target.scrollHeight > target.clientHeight + 1);
  btn.classList.toggle('hidden', !canGrow);
}

function cancelledTurnLabel(content) {
  return /before start/i.test(String(content || '')) ? 'Dequeued.' : 'Cancelled.';
}


function monitorStateLabel(w, fresh = true) {
  const terminal = { cancelled: 'Cancelled', completed: 'Completed', expired: 'Expired' };
  if (terminal[w.status]) return terminal[w.status];
  if (!fresh) return 'Status unavailable';
  if (w.status === 'proposed') return 'Awaiting activation';
  if (w.status === 'paused') return `Paused${w.pause_reason ? ` · ${w.pause_reason}` : ''}`;
  if (!w.monitoring) return 'Monitoring offline';
  if (w.error) return 'Read failed · waiting to retry';
  return w.polling ? 'Checking' : 'Monitoring · waiting';
}

function updateMonitorBubble(bubble, w, fresh = true) {
  bubble.dataset.monitorId = w.id;
  bubble.dataset.monitorState = w.status;
  const body = bubble.querySelector('.monitor-body');
  body.replaceChildren();
  const addLine = (text, className = '') => {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    body.appendChild(line);
  };
  addLine(monitorStateLabel(w, fresh), 'monitor-state');
  addLine(w.target || '');
  if (w.instructions) addLine(w.instructions);
  if (w.last_checked_at != null) addLine(`Last check: ${new Date(w.last_checked_at * 1000).toLocaleString()}`);
  if (fresh && w.status === 'active' && w.monitoring && !w.polling && w.next_poll != null) {
    addLine(`Next check in ${Math.max(0, Math.ceil(w.next_poll - Date.now() / 1000))}s`);
  }
  if (w.latest_msg_id) {
    const job = document.createElement('button');
    job.type = 'button';
    job.className = 'proc-watch-job';
    job.textContent = `Latest job · ${w.latest_run_state || 'open'}`;
    job.addEventListener('click', () => jumpToStatusMessage(Number(w.latest_msg_id)));
    body.appendChild(job);
  }
  if (fresh && ['active', 'paused', 'proposed'].includes(w.status) && Number.isInteger(w.version)) {
    for (const action of w.status === 'active' ? ['pause', 'cancel'] : ['cancel']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'proc-deq-btn';
      button.textContent = action === 'pause' ? 'Pause monitor' : 'Cancel monitor';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const response = await fetch(`/watch-status/${encodeURIComponent(w.id)}/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: w.version }),
          });
          if (!response.ok) throw new Error('Unable to update monitor. Refresh and retry.');
          await refreshWatchStatus();
        } catch (error) {
          button.disabled = false;
          button.textContent = 'Retry';
          button.title = error.message;
        }
      });
      body.appendChild(button);
    }
  }
}

function appendMonitorItem(item, container) {
  let saved;
  try { saved = JSON.parse(item.content); } catch { return; }
  if (!saved?.watch_id) return;
  const bubble = document.createElement('div');
  bubble.className = 'msg assistant history-item monitor-bubble';
  bubble._historySnapshot = historySnapshot(item);
  bubble.dataset.msgId = String(item.id);
  bubble.dataset.topic = item.topic || 'default';
  bubble.dataset.monitorId = saved.watch_id;
  if (item.timestamp) bubble.dataset.orderAt = item.timestamp;
  const header = document.createElement('div');
  header.className = 'response-header';
  header.textContent = `#${item.topic || 'default'} · Monitor`;
  const body = document.createElement('div');
  body.className = 'monitor-body';
  bubble.append(header, body);
  container.appendChild(bubble);
  const current = cachedWatchRows.find(w => w.id === saved.watch_id);
  bubble._monitorSnapshot = current || { id: saved.watch_id, ...saved };
  updateMonitorBubble(bubble, current || { id: saved.watch_id, ...saved }, !!current && watchStatusFresh);
  queueMicrotask(() => refreshWatchStatus());
  return bubble;
}

// Compare server snapshots independently of rendered Markdown and key order.
function historySnapshot(item) {
  return JSON.stringify(item, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
}

function historyPromptContext(item) {
  const empty = { pins: [], mem: false, attachedPaths: [] };
  try {
    const value = JSON.parse(item.prompt_context || 'null');
    if (Array.isArray(value)) return { ...empty, pins: value };
    if (value) return {
      pins: value.pins || [],
      mem: !!value.mem,
      attachedPaths: value.attached_paths || [],
    };
  } catch {}
  return empty;
}

function makeHistoryContextControl(item, nativeShell) {
  const _pc = historyPromptContext(item);
  const ctxSpan = document.createElement('span');
  ctxSpan.className = 'user-ctx';
  if (item.id != null) ctxSpan.dataset.msgId = String(item.id);
  const sessionTurnCount = parseInt(item.session_turn_count || '0', 10) || 0;
  if (item.session_turn_count != null && item.agent && !item.adhoc) {
    _setKnownSessionTurnCount(item.topic || 'default', item.agent, sessionTurnCount, item.session_id || null);
  }
  if (sessionTurnCount > 0 && item.session_id && !item.adhoc) {
    const prev = _sessionTurnCounts[item.session_id] || 0;
    if (sessionTurnCount > prev) {
      _sessionTurnCounts[item.session_id] = sessionTurnCount;
      const taKey = `${item.topic || 'default'}@${item.agent || '_'}`;
      if (stickyChip && !stickyChip.adhoc && stickyChip.topic === (item.topic || 'default') &&
          !stickyChip.route &&
          (stickyChip.agent || null) === (item.agent || null) &&
          _sessionIds[taKey] === item.session_id) {
        _renderChipTurnCount(sessionTurnCount);
      }
    }
  }
  if (nativeShell) {
    ctxSpan.textContent = 'ctx: shell';
    ctxSpan.dataset.shell = 'true';
  } else {
    setCtxLabel(ctxSpan, !!item.adhoc, _pc.pins.length, _pc.mem, sessionTurnCount);
  }
  ctxSpan.dataset.sessionId = item.session_id || '';
  ctxSpan.dataset.flowRunId = item.flow_run_id || '';
  ctxSpan.dataset.cwd = item.stats?.cwd || '';
  ctxSpan.dataset.agent = item.agent || '';
  ctxSpan.dataset.topic = item.topic || '';
  ctxSpan.dataset.sessionTurnCount = String(sessionTurnCount);
  ctxSpan.dataset.pinnedIds = JSON.stringify(_pc.pins);
  ctxSpan.dataset.attachedPaths = JSON.stringify(_pc.attachedPaths);
  ctxSpan.dataset.mem = _pc.mem ? 'true' : 'false';
  ctxSpan.dataset.hasTrace = nativeShell ? 'false' : (_hasTraceContent(item.status_raw, item.context, item.content || '') ? 'true' : 'false');
  if (nativeShell) setShellResultMetadata(ctxSpan, item.content || '');
  ctxSpan.addEventListener('click', e => { e.stopPropagation(); showCtxPopup(ctxSpan); });
  return ctxSpan;
}

function appendHistoryItem(item, container) {
  if (item.source === 'monitor') return appendMonitorItem(item, container);
  const lb = item.stats?.lookback ?? 0;
  const asstBubble = document.createElement('div');
  asstBubble.className = 'msg assistant history-item';
  asstBubble._historySnapshot = historySnapshot(item);
  const nativeShell = item.source === 'shell' || String(item.prompt || '').trimStart().startsWith('!');
  if (nativeShell) asstBubble.classList.add('shell-result');
  if (item.id) asstBubble.dataset.msgId = String(item.id);
  asstBubble.dataset.topic = item.topic || 'default';
  if (item.agent) asstBubble.dataset.agent = item.agent;
  asstBubble.dataset.lookbackEligible = String(!item.status || item.status === 'done');
  if (item.session_id) asstBubble.dataset.sessionId = item.session_id;

  const asstHeader = document.createElement('div');
  asstHeader.className = 'response-header';
  const asstLabel = item.agent || item.backend;
  const asstTag = makeTopicTag(item.topic || 'default', asstLabel, { clickable: true, adhoc: !!item.adhoc, lookback: lb, backend: item.backend || null });
  const asstHeaderText = document.createElement('span');
  asstHeaderText.className = 'response-header-text';
  asstHeaderText.appendChild(asstTag);
  asstHeaderText.appendChild(document.createTextNode('  '));
  const { promptToggle, promptFullDiv } = makeHistoryPromptToggle(item.prompt);
  asstHeaderText.appendChild(promptToggle);
  asstHeader.appendChild(asstHeaderText);

  const ctxSpan = makeHistoryContextControl(item, nativeShell);
  asstHeader.appendChild(ctxSpan);

  asstBubble.appendChild(asstHeader);
  asstBubble.appendChild(promptFullDiv);

  const asstContent = document.createElement('div');
  if (nativeShell) asstContent.className = 'shell-output';
  if (item.status === 'error') {
    const authReq = parseAuthRequiredError(item.content || '');
    const raw = ((authReq ? authReq.message : item.content) || '').split('\n')[0].replace(/^CLI exited \d+:\s*/, '').trim();
    asstContent.innerHTML = (authReq ? authActionButtonHtml(authReq.harness, authReq.message, authReq.provider) : '')
      + `<span class="msg-error">${escapeHtml(raw) || 'Response interrupted.'}</span>`;
    if (authReq) {
      const retry = typeof item.prompt === 'string' && item.prompt.trim() && item.agent
        ? () => sendMessage(item.prompt, {
          parsedInput: {
            message: item.prompt,
            topic: item.topic || 'default',
            agent: item.agent,
            adhoc: !!item.adhoc,
            lookback: item.prompt_lookback ?? lb,
          },
          displayFlowRoute: item.flow_route,
          updateComposerRoute: false,
          retryContext: historyPromptContext(item),
        })
        : null;
      wireAuthLoginButtons(asstContent, retry);
    }
  } else if (item.status === 'cancelled') {
    asstContent.innerHTML = `<span class="msg-error">${cancelledTurnLabel(item.content)}</span>`;
  } else {
    if (nativeShell) asstContent.textContent = shellResultOutput(item.content || '');
    else setAssistantMarkdown(asstContent, item.content || '');
  }
  asstBubble.appendChild(asstContent);
  if (item.timestamp) asstBubble.dataset.ts = item.timestamp;
  if (item.completed_at || item.timestamp) {
    asstBubble.dataset.completedAt = item.completed_at || item.timestamp;
    asstBubble.dataset.orderAt = item.completed_at || item.timestamp;
  }
  if (item.id) addPinButton(asstBubble, item.id, item.topic || 'default', item.agent || null, item.session_id || null);
  if (item.id) addBookmarkButton(asstBubble, item.id, item.topic || 'default', item.agent || null);
  if (item.id && !nativeShell) addReplyButton(asstBubble, item.topic || 'default', item.agent || null, !!item.adhoc);
  if (item.id && !nativeShell) addBadResponseButton(asstBubble, item.id, item.topic || 'default', item.agent || null, !!item.marked_bad);

  if (container) container.appendChild(asstBubble);

  if (nativeShell) {
    const completedAt = item.completed_at || item.timestamp;
    const footerEl = addShellFooter(asstBubble, completedAt, ctxSpan);
    if (footerEl) footerEl.classList.add('history-item');
  } else if (item.stats) {
    const completedAt = item.completed_at || item.stats?.completed_at || item.timestamp;
    const statsEl = addStats(asstBubble, item.stats, completedAt);
    statsEl.classList.add('history-item');
    addDeepDiveButton(asstBubble, item.topic || 'default', item.agent || null, !!item.adhoc, statsEl, item.id, completedAt, item.status || 'done');
  } else if (item.completed_at || item.timestamp) {
    // Completed history is ordered by completed_at. Label it with the same
    // authoritative time so slow turns do not appear chronologically inverted.
    const tsEl = addTimestamp(asstBubble, item.completed_at || item.timestamp);
    if (tsEl) tsEl.classList.add('history-item');
  }

  if (item.context) {
    try {
      const tools = typeof item.context === 'string' ? JSON.parse(item.context) : item.context;
      const diffTools = changeTools(tools);
      let lastEl = asstBubble;
      for (const tool of diffTools) {
        // A "worktree blocker" GitDiff tool describes another (earlier) turn's
        // still-unresolved worktree, not this message's own — resolve/discard
        // actions and status lookups must target that original turn's id.
        const toolMsgId = tool.worktree_blocker && tool.worktree_msg_id != null
          ? tool.worktree_msg_id
          : item.id;
        const block = makeToolBlock(tool, toolMsgId, item.timestamp, item.topic || 'default');
        block.classList.add('history-item', 'tool-block-history');
        if (container) container.appendChild(block);
        else { lastEl.after(block); lastEl = block; }
      }
    } catch {}
  }

  return asstBubble;
}

function completedTurnKey(item) {
  return [String(item.completed_at || item.timestamp || ''), Number(item.id) || 0];
}

function compareCompletedTurnKeys(left, right) {
  const timeOrder = left[0].localeCompare(right[0]);
  return timeOrder || left[1] - right[1];
}

function insertCompletedHistoryItem(item, { reconcile = false, followBottom = isAtBottom() } = {}) {
  const wasAtBottom = followBottom;
  const previousHeight = messages.scrollHeight;
  const fragment = document.createDocumentFragment();
  const bubble = promptOnlyHistory ? appendPromptOnlyHistoryItem(item, fragment) : appendHistoryItem(item, fragment);
  if (!bubble) return null;
  const key = completedTurnKey(item);
  let anchor = [...messages.querySelectorAll(':scope > .msg.assistant.history-item[data-msg-id], :scope > .prompt-only-history-item[data-msg-id]')]
    .find(existing => compareCompletedTurnKeys([
      existing.dataset.orderAt || existing.dataset.completedAt || existing.dataset.ts || '',
      Number(existing.dataset.msgId) || 0,
    ], key) > 0) || bottomSentinel;
  if (anchor?.classList.contains('msg-thinking')) anchor = liveGroupElements(anchor)[0];
  const anchorAboveViewport = !!anchor && anchor.getBoundingClientRect().top < messages.getBoundingClientRect().top;
  messages.insertBefore(fragment, anchor || null);
  restoreBootBannerPositions();
  // Snapshot rows reconcile the bounded HTTP history already on screen. They
  // are not newly completed responses, so revealing an older inserted row can
  // yank a refreshed transcript away from its newest message.
  if (wasAtBottom) {
    if (reconcile) messages.scrollTop = messages.scrollHeight;
    else scrollToRevealBubble(bubble);
  }
  else if (anchorAboveViewport) messages.scrollTop += messages.scrollHeight - previousHeight;
  refreshContextIndicators({ force: true });
  return bubble;
}

function makeWipBubble(item) {
  const bubble = document.createElement('div');
  bubble.className = 'msg assistant msg-thinking history-item';
  bubble.dataset.msgId = String(item.id);
  bubble.dataset.topic = item.topic || 'default';
  if (item.flow_route) bubble.dataset.flowRoute = item.flow_route;
  if (item.agent) bubble.dataset.agent = item.agent;
  if (item.adhoc != null) bubble.dataset.adhoc = item.adhoc ? 'true' : 'false';
  if (item.timestamp) bubble.dataset.orderAt = item.timestamp;

  // Recovered pending rows have no preceding user bubble after a refresh, so
  // give them the same prompt-bearing header as completed history responses.
  const header = document.createElement('div');
  header.className = 'response-header';
  const headerText = document.createElement('span');
  headerText.className = 'response-header-text';
  const content = document.createElement('div');
  content.className = 'thinking-live';
  const asstLabel = item.agent || item.backend || '';
  headerText.appendChild(makeTopicTag(item.topic || 'default', asstLabel, {
    clickable: true,
    adhoc: !!item.adhoc,
    lookback: item.stats?.lookback ?? 0,
    backend: item.backend || null,
  }));
  headerText.appendChild(document.createTextNode('  '));
  const { promptToggle, promptFullDiv } = makeHistoryPromptToggle(item.prompt);
  headerText.appendChild(promptToggle);
  header.appendChild(headerText);
  const nativeShell = item.source === 'shell' || String(item.prompt || '').trimStart().startsWith('!');
  header.appendChild(makeHistoryContextControl(item, nativeShell));
  bubble.appendChild(header);
  bubble.appendChild(promptFullDiv);
  addLoader(content);
  bubble.appendChild(content);
  const killBtn = document.createElement('button');
  killBtn.type = 'button';
  killBtn.className = 'thinking-kill-btn';
  killBtn.title = 'Stop this process';
  killBtn.textContent = '×';
  killBtn.addEventListener('click', async () => {
    killBtn.disabled = true;
    clearCancellationError(bubble);
    try {
      await cancelRealtimeMessage(item.id, item.topic, item.agent, 'history_bubble_stop');
    } catch (error) {
      killBtn.disabled = false;
      showCancellationError(bubble, error);
    }
  });
  bubble.appendChild(killBtn);
  addThinkingHeightButton(bubble);
  return bubble;
}

function clearCancellationError(container) {
  container?.querySelector(':scope > .cancel-error')?.remove();
}

function showCancellationError(container, error) {
  clearCancellationError(container);
  const message = document.createElement('div');
  message.className = 'msg-error cancel-error';
  message.textContent = error?.message || 'Unable to cancel response.';
  container?.appendChild(message);
}

function insertPendingHistoryItem(item) {
  const wasAtBottom = isAtBottom();
  const previousHeight = messages.scrollHeight;
  const bubble = makeWipBubble(item);
  const key = [String(item.timestamp || ''), Number(item.id) || 0];
  let anchor = [...messages.querySelectorAll(':scope > .msg.assistant.history-item[data-msg-id]')]
    .find(existing => compareCompletedTurnKeys([
      existing.dataset.orderAt || existing.dataset.completedAt || existing.dataset.ts || '',
      Number(existing.dataset.msgId) || 0,
    ], key) > 0) || bottomSentinel;
  if (anchor?.classList.contains('msg-thinking')) anchor = liveGroupElements(anchor)[0];
  const anchorAboveViewport = !!anchor && anchor.getBoundingClientRect().top < messages.getBoundingClientRect().top;
  messages.insertBefore(bubble, anchor || null);
  if (wasAtBottom) scrollToRevealBubble(bubble);
  else if (anchorAboveViewport) messages.scrollTop += messages.scrollHeight - previousHeight;
  return bubble;
}

// Quota untracking and onSettled run on every exit — including early returns
// that skip onStored — so per-turn cleanup can't be stranded; callers only get
// here once the turn has signalled completion and stop watching it after.
async function replacePendingWithStoredItem(item, wipBubble, onStored = null, onSettled = null) {
  let data;
  try {
    data = await readTurnStatus(item.id);
    if (!data || !wipBubble.parentNode) return;
    if (data.status !== 'done' && data.status !== 'error' && data.status !== 'cancelled') return;
    if (data.status === 'error' && !String(data.content || '').trim() && !bookmarkOnlyHistory) return;
    onStored?.(data);
    const position = captureTranscriptPosition(wipBubble);
    const rows = bookmarkOnlyHistory ? liveGroupElements(wipBubble) : [wipBubble];
    rows.forEach(row => row.remove());
    if (!shouldShowNewResponse(data)) {
      restoreTranscriptPosition(position);
      return;
    }
    insertCompletedHistoryItem(data, { followBottom: position.atBottom });
    if (!position.atBottom) restoreTranscriptPosition(position);
    if (data.agent && !data.adhoc) refreshComposerSessionCount(data.topic || item.topic || 'default', data.agent);
    refreshAllRevertButtons();
  } catch {} finally {
    // Local WS sends already refresh through their completion callbacks.
    // Discovered turns have no such owner now that agy active polling is off.
    const refreshDiscovered = data?.status === 'done' && !onStored && !onSettled
      && item.source !== 'shell' && quotaTrackedMsgIds.has(Number(item.id));
    untrackQuotaForTurn(item.id);
    onSettled?.(data);
    if (refreshDiscovered) {
      try {
        const backend = splitAgentRef(data.stats?.backend).provider;
        if (gaugeTypeFor(backend) === 'antigravity') await fetchQuotaForBackend(backend, true, Number(item.id));
      } catch { /* quota lookup must not fail completed-turn rendering */ }
    }
  }
}

const _flowRunWatchers = new Set();

// ADR-0040: one shared socket carries migrated chat commands and watches.
const realtimeV1 = (() => {
  if (!window.WebSocket) return null;
  const clientIdKey = 'squid-realtime-v1-client-id';
  let clientId = localStorage.getItem(clientIdKey);
  if (!clientId) {
    clientId = window.crypto?.randomUUID?.().replaceAll('-', '')
      || `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(clientIdKey, clientId);
  }
  let socket = null;
  let reconnectTimer = null;
  let reconnectDelay = 500;
  let needsSnapshot = true;
  let subscribed = false;
  let heartbeatTimer = null;
  let heartbeatMs = 30000;
  let socketGeneration = 0;
  const armHeartbeat = () => {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
      if (document.hidden) return;
      connectionMessage('lost', 'Connection lost · reconnecting to Squid');
      realtimeV1?.resume();
    }, heartbeatMs * 2 + 1000);
  };
  let cursor = Number(localStorage.getItem('squid-realtime-v1-cursor') || 0);
  let globalEnabled = false;
  let onDiscover = null;
  let onAuthFrame = null;
  // request_id of the auth.start command for the currently-open auth panel,
  // once it has resolved ok — kept out of `commands`' normal delete-on-resolve
  // path (see the command.result handler below) so a reconnect resends the
  // same idempotent request and the server re-attaches this socket to the
  // still-live PTY (agent/server.py _handle_realtime_mutation replay).
  // Cleared in clearAuth().
  let activeAuthRequestId = null;
  const watches = new Map();
  const commands = new Map();
  const commandTimeoutMs = 5000;
  // Server-side chat preparation includes isolated worktree setup and can
  // legitimately outlast the ordinary command acknowledgement timeout by
  // minutes. Keep the idempotent request correlation long enough to receive
  // that authoritative result while still bounding abandoned entries.
  const lateResultGraceMs = 5 * 60 * 1000;

  const rejectCommand = (requestId, message, authoritative = false, timedOut = false) => {
    const command = commands.get(requestId);
    if (!command) return;
    clearTimeout(command.timeout);
    const error = new Error(message);
    if (authoritative) error.realtimeCommandResult = true;
    if (timedOut) error.realtimeCommandTimedOut = true;
    // A command that reached the server (everSent) before timing out client-side
    // may still complete — its late command.result carries the real msg_id. Keep
    // the entry around briefly so that frame reaches onLateResult instead of
    // being silently dropped, which used to leave the turn unrecognized and let
    // realtime discovery spawn a second "pending" bubble for the same turn once
    // its events arrived. Bounded so a server that never answers doesn't leak
    // this into the subscribed scopes forever.
    if (timedOut && command.everSent && command.onLateResult) {
      command.timedOut = true;
      command.timeout = setTimeout(() => commands.delete(requestId), lateResultGraceMs);
    } else {
      commands.delete(requestId);
    }
    command.reject(error);
  };

  const scopes = () => [...new Map([
    ...(globalEnabled ? [['__global_lifecycle__', null]] : []),
    ...[...watches.values()].map(watch => [watch.topic, watch.agent]),
    ...[...commands.values()].filter(command => !command.unscoped).map(command => [command.topic, command.agent]),
  ].map(([topic, agent]) => [
    `${topic}\0${agent || ''}`,
    topic === '__global_lifecycle__'
      ? { lifecycle: 'global' }
      : { topic, ...(agent ? { agent } : {}) },
  ])).values()];

  const subscribe = (freshScope = false) => {
    if (socket?.readyState !== WebSocket.OPEN || !scopes().length) return;
    socket.send(JSON.stringify({
      v: 1,
      type: 'subscribe',
      payload: { client_id: clientId, scopes: scopes(), ...(freshScope ? {} : { cursor }) },
    }));
  };

  const markApplied = (frame, { resetCursor = false } = {}) => {
    const appliedCursor = Number(frame.event_id || frame.payload?.cursor || 0);
    cursor = resetCursor ? appliedCursor : Math.max(cursor, appliedCursor);
    localStorage.setItem('squid-realtime-v1-cursor', String(cursor));
    if (socket?.readyState === WebSocket.OPEN && cursor) {
      socket.send(JSON.stringify({ v: 1, type: 'ack', payload: { event_id: cursor } }));
    }
  };

  const dispatchSnapshot = frame => {
    const resetCursor = frame.payload?.cursor_reset === true;
    if (Number(frame.event_id || 0) < cursor && !resetCursor) return;
    applyRealtimeProcessState(frame.payload?.processes, frame.payload?.queue);
    for (const conversation of frame.payload?.conversations || []) {
      for (const message of conversation.messages || []) {
        if (message.role === 'assistant') onDiscover?.(message, { reconcile: true });
        const watch = watches.get(Number(message.id));
        if (watch) {
          watch.runSeq = resetCursor
            ? Number(message.run_seq || 0)
            : Math.max(watch.runSeq, Number(message.run_seq || 0));
          watch.onSnapshot(message);
        }
      }
    }
    scheduleComposerHistoryRefresh();
    markApplied(frame, { resetCursor });
  };

  const dispatchEvent = frame => {
    if (Number(frame.event_id || 0) <= cursor) return;
    if (frame.type === 'process.changed') {
      applyRealtimeProcessState(frame.payload?.processes, null);
    } else if (frame.type === 'queue.changed') {
      applyRealtimeProcessState(null, frame.payload?.queue);
    } else if (frame.type === 'composer.history.changed' || (frame.type === 'message.changed' && frame.payload?.role === 'user')) {
      scheduleComposerHistoryRefresh();
    } else if (frame.type === 'message.changed' && frame.payload?.role === 'assistant') {
      onDiscover?.({ ...frame.payload, id: frame.msg_id, ...frame.scope });
      if (frame.payload.status && frame.payload.status !== 'pending' && frame.scope?.agent) {
        refreshComposerSessionCount(frame.scope.topic || 'default', frame.scope.agent);
      }
    } else if (frame.type === 'worktree.changed') {
      applyRealtimeWorktreeChange(frame);
    } else if (frame.type === 'diff.reverted') {
      refreshAllRevertButtons({ force: true });
    } else if (frame.type === 'flow.step.created') {
      const msgId = Number(frame.payload?.assistant_msg_id ?? frame.msg_id);
      if (Number.isFinite(msgId)) attachFlowStep(msgId);
    } else if (frame.type?.startsWith('chat.') && frame.msg_id != null && !watches.has(Number(frame.msg_id))) {
      onDiscover?.({ id: frame.msg_id, status: 'pending', ...frame.scope });
    }
    const watch = watches.get(Number(frame.msg_id));
    if (watch) {
      const hasRunSeq = frame.run_seq != null || frame.payload?.run_seq != null;
      const runSeq = Number(frame.run_seq ?? frame.payload?.run_seq);
      if (frame.type !== 'chat.text' || !hasRunSeq || runSeq > watch.runSeq) {
        watch.onEvent(frame);
        if (frame.type === 'chat.text' && hasRunSeq) watch.runSeq = runSeq;
      }
    }
    markApplied(frame);
  };

  const connect = () => {
    if ((!globalEnabled && !watches.size && !commands.size) || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connectingSocket = new WebSocket(`${scheme}//${location.host}/ws/v1`);
    socket = connectingSocket;
    socketGeneration++;
    connectingSocket.onopen = () => {
      reconnectDelay = 500;
      armHeartbeat();
      for (const watch of watches.values()) watch.onAvailable?.();
    };
    connectingSocket.onmessage = event => {
      if (socket !== connectingSocket) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame.type === 'hello' && Number(frame.payload?.heartbeat_seconds) > 0) {
        heartbeatMs = Number(frame.payload.heartbeat_seconds) * 1000;
      }
      armHeartbeat();
      if (frame.type === 'hello') {
        subscribe(needsSnapshot);
        needsSnapshot = false;
      }
      else if (frame.type === 'subscribed') {
        subscribed = true;
        scheduleComposerHistoryRefresh();
        void checkConnectionHealth();
        void reconcileRenderedHistory();
        for (const watch of watches.values()) watch.onAvailable?.();
        for (const command of commands.values()) {
          if (!command.sent) {
            command.sent = true;
            command.everSent = true;
            socket.send(JSON.stringify(command.frame));
          }
        }
      }
      else if (frame.type === 'history.chunk') {
        const command = commands.get(frame.request_id);
        if (command?.frame.type !== 'history.check' || !command.frame.payload.chunked) return;
        const { index, text } = frame.payload || {};
        command.historyChunks ??= [];
        if (index !== command.historyChunks.length || typeof text !== 'string') {
          rejectCommand(frame.request_id, 'Invalid history chunk.', true);
          return;
        }
        command.historyChunks.push(text);
        command.armTimeout();
      }
      else if (frame.type === 'command.result' && commands.has(frame.request_id)) {
        const command = commands.get(frame.request_id);
        let payload = frame.payload || {};
        if (command.frame.type === 'history.check' && (command.historyChunks || payload.chunk_count != null)) {
          try {
            if (!payload.ok || !command.historyChunks?.length || payload.chunk_count !== command.historyChunks.length) {
              throw new Error('Incomplete history result.');
            }
            payload = JSON.parse(command.historyChunks.join(''));
          } catch {
            rejectCommand(frame.request_id, 'Incomplete history result.', true);
            return;
          }
        }
        clearTimeout(command.timeout);
        if (command.timedOut) {
          // Late arrival for a command whose own timeout already rejected the
          // caller's promise — that promise is settled and further resolve()
          // calls on it are no-ops, so hand the payload to the side-channel
          // the caller registered instead.
          commands.delete(frame.request_id);
          command.onLateResult?.(frame.payload || {});
          return;
        }
        // A successful auth.start is kept (not deleted) so a future reconnect
        // resends this same request_id — see activeAuthRequestId above. Every
        // other command (and a failed auth.start, which spawned nothing to
        // reattach to) is removed as before.
        if (command.frame.type === 'auth.start' && frame.payload?.ok) {
          activeAuthRequestId = frame.request_id;
        } else {
          commands.delete(frame.request_id);
        }
        if (!command.resolved) {
          command.resolved = true;
          command.resolve(payload);
        }
      }
      else if (frame.type === 'error' && frame.request_id && commands.has(frame.request_id)) {
        rejectCommand(frame.request_id, frame.payload?.code || 'WebSocket command failed', true);
      }
      else if (frame.type === 'snapshot') dispatchSnapshot(frame);
      else if (frame.event_id) dispatchEvent(frame);
      else if (frame.type === 'auth.output' || frame.type === 'auth.done') {
        onAuthFrame?.(frame);
      }
      else if (frame.type === 'ping') {
        socket.send(JSON.stringify({ v: 1, type: 'pong', payload: {} }));
        // Liveness and transcript verification are separate from application health.
        void reconcileRenderedHistory();
      }
    };
    connectingSocket.onclose = () => {
      if (socket !== connectingSocket) return;
      socket = null;
      socketGeneration++;
      clearTimeout(heartbeatTimer);
      connectionHealthPending = null;
      if (!document.hidden) connectionMessage('lost', 'Connection lost · reconnecting to Squid');
      if (globalEnabled) {
        realtimeTransportMode.then(mode => {
          if (mode !== 'websocket') releaseRealtimeProcessState();
        }).catch(() => {});
      }
      const unavailable = !subscribed;
      subscribed = false;
      if (unavailable) {
        for (const watch of [...watches.values()]) watch.onUnavailable?.();
        for (const [requestId, command] of [...commands]) {
          if (!command.everSent) {
            rejectCommand(requestId, 'WebSocket connection failed');
          }
        }
      } else {
        for (const command of commands.values()) {
          command.sent = false;
          delete command.historyChunks;
        }
      }
      if (!globalEnabled && !watches.size && !commands.size) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, reconnectDelay + Math.random() * 250);
      reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    };
  };

  const sendCommand = ({ type, payload, topic, agent = null, freshScope = false, timeoutMessage, unscoped = false, onLateResult = null, reuseSubscription = false }) => {
    const requestId = window.crypto?.randomUUID?.()
      || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const promise = new Promise((resolve, reject) => {
      const command = {
        topic,
        agent,
        unscoped,
        frame: { v: 1, type, request_id: requestId, payload },
        sent: false,
        everSent: false,
        resolved: false,
        timedOut: false,
        onLateResult,
        resolve,
        reject,
        timeout: null,
      };
      command.armTimeout = () => {
        clearTimeout(command.timeout);
        command.timeout = setTimeout(() => {
          rejectCommand(
            requestId,
            command.everSent ? timeoutMessage : 'WebSocket connection timed out.',
            command.everSent,
            command.everSent,
          );
        }, commandTimeoutMs);
      };
      command.armTimeout();
      commands.set(requestId, command);
    });
    if (freshScope) needsSnapshot = true;
    connect();
    if (socket?.readyState === WebSocket.OPEN) {
      if (reuseSubscription && subscribed) {
        const command = commands.get(requestId);
        command.sent = true;
        command.everSent = true;
        socket.send(JSON.stringify(command.frame));
      } else subscribe(freshScope);
    }
    return promise;
  };

  return {
    generation() { return socketGeneration; },
    isActive() {
      return subscribed && socket?.readyState === WebSocket.OPEN;
    },
    resume() {
      connectionHealthPending = null;
      if (!globalEnabled && !watches.size && !commands.size) return;
      needsSnapshot = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearTimeout(heartbeatTimer);
      if (socket) {
        socketGeneration++;
        const staleSocket = socket;
        socket = null;
        subscribed = false;
        // socket is nulled before close() so the stale socket's own onclose
        // handler no-ops (`socket !== connectingSocket`) instead of racing
        // this reconnect — but that also skips onclose's `sent = false`
        // reset, so do it here too or a resolved-but-kept command (e.g. a
        // live auth.start, see activeAuthRequestId) would never get resent
        // on the new connection.
        for (const command of commands.values()) {
          command.sent = false;
          delete command.historyChunks;
        }
        staleSocket.close(1000, 'foreground resume');
      }
      connect();
    },
    enableGlobal(discover) {
      globalEnabled = true;
      onDiscover = discover;
      needsSnapshot = true;
      connect();
      if (socket?.readyState === WebSocket.OPEN) {
        subscribe(true);
        needsSnapshot = false;
      }
    },
    health() {
      return sendCommand({ type: 'health.check', payload: {},
        topic: '__global_lifecycle__', reuseSubscription: true,
        timeoutMessage: 'WebSocket health check timed out.' });
    },
    checkHistory(ids, filters = {}) {
      return sendCommand({ type: 'history.check', payload: { ids, ...filters, chunked: ids.length === 1 },
        unscoped: true, freshScope: false, reuseSubscription: true,
        timeoutMessage: 'History verification timed out.' });
    },
    start(payload, onLateResult) {
      return sendCommand({
        type: 'chat.start',
        payload,
        topic: payload.topic,
        agent: payload.agent || null,
        freshScope: true,
        timeoutMessage: 'WebSocket command timed out after submission.',
        onLateResult,
      });
    },
    cancel(msgId, topic, agent, source = 'unspecified') {
      return sendCommand({
        type: 'chat.cancel',
        payload: { msg_id: msgId, source },
        topic,
        agent: agent || null,
        timeoutMessage: 'WebSocket cancellation timed out after submission.',
      });
    },
    autoResolveWorktree(msgId, topic, repo, agent = null) {
      return sendCommand({
        type: 'worktree.auto_resolve',
        payload: { msg_id: Number(msgId), topic, repo },
        topic,
        agent,
        freshScope: true,
        timeoutMessage: 'WebSocket auto-resolve command timed out after submission.',
      });
    },
    startAuth(payload, onFrame, onLateResult) {
      onAuthFrame = onFrame;
      // auth.start is `unscoped` (filtered out of scopes()), so it does not itself
      // keep subscribe() from no-oping, and sendCommand only flushes a queued
      // command after a `subscribed` frame. It therefore depends on enableGlobal()
      // having run at boot in websocket mode — that keeps the global lifecycle
      // scope present so subscribe() actually sends and a `subscribed` reply
      // arrives to flush the queued auth.start. If that boot subscription is ever
      // made conditional, auth.start will sit unsent until the command timeout and
      // then fall back to HTTP (auto) or fail outright (websocket).
      return sendCommand({
        type: 'auth.start',
        payload,
        topic: null,
        agent: null,
        unscoped: true,
        onLateResult,
        freshScope: false,
        timeoutMessage: 'WebSocket command timed out after submission.',
      });
    },
    authSend(type, payload) {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({
        v: 1,
        type,
        request_id: window.crypto?.randomUUID?.()
          || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        payload,
      }));
      return true;
    },
    clearAuth() {
      onAuthFrame = null;
      if (activeAuthRequestId) {
        commands.delete(activeAuthRequestId);
        activeAuthRequestId = null;
      }
    },
    watch(item, callbacks) {
      const hadScope = globalEnabled || [...watches.values()].some(watch => watch.topic === item.topic && watch.agent === item.agent);
      watches.set(Number(item.id), {
        topic: item.topic,
        agent: item.agent || null,
        runSeq: item.run_seq == null ? -1 : Number(item.run_seq),
        ...callbacks,
      });
      if (!hadScope) needsSnapshot = true;
      connect();
      if (socket?.readyState === WebSocket.OPEN) {
        subscribe(needsSnapshot);
        needsSnapshot = false;
      }
      return () => {
        watches.delete(Number(item.id));
        if (!globalEnabled && !watches.size && socket) socket.close(1000, 'no subscriptions');
      };
    },
  };
})();

async function cancelRealtimeMessage(msgId, topic = 'default', agent = null, source = 'unspecified') {
  const transportMode = await realtimeTransportMode;
  if (transportMode !== 'sse' && realtimeV1) {
    try {
      const result = await realtimeV1.cancel(Number(msgId), topic || 'default', agent, source);
      if (!result.ok) {
        const error = new Error(result.error || 'Unable to cancel response.');
        error.realtimeCommandResult = true;
        throw error;
      }
      return true;
    } catch (error) {
      if (transportMode === 'websocket' ||
          (error.realtimeCommandResult && !error.realtimeCommandTimedOut)) throw error;
    }
  } else if (transportMode === 'websocket') {
    throw new Error('WebSocket transport is unavailable in this browser.');
  }
  const response = await fetch('/cmd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'stop_msg', topic, msg_id: Number(msgId), source }),
  });
  if (!response.ok) throw new Error('Unable to cancel response.');
  return true;
}

// Verify exact rendered IDs: absence from a bounded lifecycle snapshot is not
// proof of deletion. Never replace the whole transcript during recovery.
let renderedHistoryCheckBusy = false;
let renderedHistoryCheckAgain = false;
let renderedHistoryCheckFailed = false;
async function reconcileRenderedHistory() {
  if (renderedHistoryCheckBusy) { renderedHistoryCheckAgain = true; return; }
  if (document.hidden || currentView !== 'chat' || searchActive) return;
  const rows = [...messages.querySelectorAll(':scope > .assistant.history-item[data-msg-id]:not(.msg-thinking), :scope > .prompt-only-history-item[data-msg-id]')];
  if (!rows.length || !realtimeV1?.isActive()) return;
  renderedHistoryCheckBusy = true;
  const generation = historyGeneration;
  try {
    const batches = [];
    for (let offset = 0; offset < rows.length; offset += 100) batches.push(rows.slice(offset, offset + 100));
    for (let index = 0; index < batches.length; index++) {
      const batch = batches[index];
      const snapshots = new Map(batch.map(row => [row, row._historySnapshot]));
      const result = await realtimeV1.checkHistory(batch.map(row => Number(row.dataset.msgId)), {
        bookmarked: bookmarkOnlyHistory, marked_bad: badOnlyHistory,
      });
      if (generation !== historyGeneration || searchActive || currentView !== 'chat' || document.hidden) return;
      if (result.error === 'history_result_too_large' && batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        batches.splice(index + 1, 0, batch.slice(0, middle), batch.slice(middle));
        continue;
      }
      if (!result.ok || !Array.isArray(result.items)) throw new Error(result.error || 'Invalid history result');
      const items = new Map(result.items.map(item => [Number(item.id), item]));
      // Capture after the await so a reader's intervening navigation wins.
      const position = captureTranscriptPosition();
      let changed = false;
      for (const row of batch) {
        if (row.parentNode !== messages || row._historySnapshot !== snapshots.get(row)) continue;
        const item = items.get(Number(row.dataset.msgId));
        if (item && ((item.status === 'pending' && !row.classList.contains('prompt-only-history-item')) ||
            row._historySnapshot === historySnapshot(item))) continue;
        // Seed locally streamed completions without replacing their presentation.
        if (item && row._historySnapshot === undefined && row._historyContent === item.content) {
          row._historySnapshot = historySnapshot(item);
          continue;
        }
        // Recovery updates an existing presentation in place. Sorting it as a
        // newly completed turn can move it below a newer live prompt/WIP group.
        const replacement = document.createDocumentFragment();
        if (item && itemMatchesFilter(item, historyFilter)) {
          if (row.classList.contains('prompt-only-history-item')) appendPromptOnlyHistoryItem(item, replacement);
          else appendHistoryItem(item, replacement);
        }
        changed = true;
        // Only remove this response's ancillary rows, never its live prompt or
        // adjacent banners, date dividers, pagination edges, or another turn.
        let next = row.nextElementSibling;
        while (next && next.matches('.stats, .msg-time, .tool-block-history')) {
          const following = next.nextElementSibling;
          next.remove();
          next = following;
        }
        row.remove();
        messages.insertBefore(replacement, next);
      }
      if (changed) {
        refreshContextIndicators({ force: true });
        refreshDateDividers();
        restoreTranscriptPosition(position);
        updateScrollButtonVisibility();
      }
    }
    if (renderedHistoryCheckFailed) {
      renderedHistoryCheckFailed = false;
      connectionLatest.hidden = true;
      connectionMessage('reachable', 'Squid reachable');
    }
  } catch {
    if (generation !== historyGeneration || searchActive || currentView !== 'chat' || document.hidden) return;
    // Leave loaded content intact and provide an explicit recovery action.
    renderedHistoryCheckFailed = true;
    connectionLatest.hidden = false;
    connectionMessage('waiting', 'History recovery unavailable · jump to latest to refresh');
  } finally {
    renderedHistoryCheckBusy = false;
    if (renderedHistoryCheckAgain) {
      renderedHistoryCheckAgain = false;
      void reconcileRenderedHistory();
    }
  }
}

const realtimeDiscoveries = new Set();

async function discoverRealtimeTurn(message, { reconcile = false } = {}) {
  const msgId = Number(message.id);
  if (!Number.isFinite(msgId)) return;
  const existing = messages.querySelector(`:scope > .assistant[data-msg-id="${msgId}"], :scope > .prompt-only-history-item[data-msg-id="${msgId}"]`);
  if (existing) {
    if (!existing.classList.contains('msg-thinking')) void reconcileRenderedHistory();
    return;
  }
  if (realtimeDiscoveries.has(msgId)) return;
  realtimeDiscoveries.add(msgId);
  try {
    let item = null;
    for (const delay of [0, 150, 500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (messages.querySelector(`[data-msg-id="${msgId}"]`)) return;
      try {
        item = await readTurnStatus(msgId);
        if (item) break;
      } catch {}
    }
    if (!item) return;
    if (messages.querySelector(`[data-msg-id="${msgId}"]`)) return;
    if (!(item.status === 'pending' ? shouldShowPendingTurn(item) : shouldShowNewResponse(item))) return;
    if (item.status === 'pending' && !promptOnlyHistory) {
      const bubble = insertPendingHistoryItem(item);
      reconnectPendingItem(item, bubble);
    } else if (item.status !== 'error' || String(item.content || '').trim()) {
      insertCompletedHistoryItem(item, { reconcile });
      if (item.agent && !item.adhoc) refreshComposerSessionCount(item.topic || 'default', item.agent);
    }
  } catch {
  } finally {
    realtimeDiscoveries.delete(msgId);
  }
}

async function attachFlowStep(msgId) {
  if (messages.querySelector(`[data-msg-id="${msgId}"]`)) return;
  try {
    const data = await readTurnStatus(msgId);
    if (!data) return;
    if (messages.querySelector(`[data-msg-id="${msgId}"]`)) return;
    if (!(data.status === 'pending' ? shouldShowPendingTurn(data) : shouldShowNewResponse(data))) return;
    if (data.status === 'pending') {
      const wipBubble = insertPendingHistoryItem(data);
      reconnectPendingItem(data, wipBubble);
    } else {
      insertCompletedHistoryItem(data);
    }
  } catch {}
}

// Squid Flow route chain steps after the origin (target handoff, "<>" return)
// are dispatched server-side (agent/flow.py) with no client request involved —
// poll for them while this tab is open so they render live, same as a step
// this tab sent itself. Purely cosmetic: the chain completes server-side
// with or without a watcher.
function watchFlowRun(flowRunId, afterId, route = null) {
  if (!flowRunId || _flowRunWatchers.has(flowRunId)) return;
  _flowRunWatchers.add(flowRunId);
  let cursor = afterId;
  let ticks = 0;
  const MAX_TICKS = 400; // ~10 min at 1.5s — bounds active and dormant watchers
  let timer = null;

  async function tick() {
    ticks++;
    if (ticks >= MAX_TICKS) {
      clearInterval(timer);
      _flowRunWatchers.delete(flowRunId);
      return;
    }
    const transportMode = await realtimeTransportMode;
    if (transportMode === 'websocket') {
      clearInterval(timer);
      _flowRunWatchers.delete(flowRunId);
      return;
    }
    // In auto mode the timer remains dormant while realtime is healthy so it
    // can resume HTTP recovery immediately if the socket disconnects.
    if (transportMode === 'auto' && realtimeV1?.isActive()) return;
    try {
      const res = await fetch(`/chat/flow/${encodeURIComponent(flowRunId)}/steps?after_id=${cursor}`);
      if (res.ok) {
        const data = await res.json();
        for (const row of data.messages || []) {
          cursor = Math.max(cursor, row.id);
          if (row.role === 'assistant') await attachFlowStep(row.id);
        }
        if (data.complete) {
          clearInterval(timer);
          _flowRunWatchers.delete(flowRunId);
          if (route) refreshRouteTurnCounts(route, { force: true });
          return;
        }
      }
    } catch {}
  }
  realtimeTransportMode.then(mode => {
    if (mode === 'websocket') {
      _flowRunWatchers.delete(flowRunId);
      return;
    }
    timer = setInterval(tick, 1500);
    tick();
  }).catch(() => {
    timer = setInterval(tick, 1500);
    tick();
  });
}

function isChatStatusTerminal(data) {
  return data.status === 'done' || data.status === 'cancelled'
    || (data.status === 'error' && String(data.content || '').trim());
}

async function reconnectPendingItem(item, wipBubble, { forceSse = false, onStored = null, onSettled = null, onProcessing = null } = {}) {
  if (item.source !== 'shell') trackQuotaForPendingTurn(item.id, item.topic, item.agent);
  const transportMode = forceSse ? 'sse' : await realtimeTransportMode;
  if (!wipBubble.isConnected) return;
  const useWebSocket = transportMode !== 'sse' && !!realtimeV1;
  if (!window.EventSource && !useWebSocket) {
    if (transportMode === 'websocket') {
      const live = wipBubble.querySelector('.thinking-live');
      if (live) live.textContent = 'WebSocket transport is unavailable in this browser.';
      return;
    }
    pollPendingItem(item, wipBubble, onStored, onSettled);
    return;
  }

  const live = wipBubble.querySelector('.thinking-live');
  let loader = live?.querySelector('.loader');
  let raw = '';
  let statusBuf = '';
  let closed = false;
  let waitingForUpdates = false;
  const orderedPreview = createWipPreview();

  const updatePreview = () => {
    if (!live) return;
    const wasAtBottom = isAtBottom();
    const text = orderedPreview(statusBuf, raw);
    if (text.trim()) {
      waitingForUpdates = false;
      live.textContent = text.trim();
      loader = null;
    } else if (waitingForUpdates) {
      live.textContent = '';
      loader = addLoader(live);
      const waiting = document.createElement('span');
      waiting.className = 'thinking-waiting';
      waiting.textContent = 'Waiting for new updates…';
      live.appendChild(waiting);
    }
    live.scrollTop = live.scrollHeight;
    updateThinkingHeightButton(wipBubble);
    if (wasAtBottom) scrollToBottom(true);
  };

  if (item.content && live) {
    const wasAtBottom = isAtBottom();
    if (loader?.parentNode) loader.remove();
    live.textContent = item.content;
    updateThinkingHeightButton(wipBubble);
    if (wasAtBottom) scrollToBottom(true);
  }

  if (useWebSocket) {
    let stop = () => {};
    let finishing = false;
    let stopped = false;
    let unavailableHandled = false;
    // Push frames (chat.tool/chat.status/chat.done/...) are fire-and-forget —
    // no ack/retry like commands get. If the one frame announcing completion
    // is dropped mid-transit (same transient hiccup that can also drop a
    // command ack), this bubble would otherwise wait forever even though the
    // turn already finished server-side. Reconcile against stored status if
    // nothing has arrived in a while; any real frame resets the streak, so an
    // actively-updating turn never hits the network for it.
    const IDLE_MS = 20000;
    const MAX_IDLE_CHECKS = 96; // ~32 min of continuous silence, matching pollPendingItem's cap
    let idleTimer = null;
    let idleChecks = 0;
    function armIdleWatchdog() {
      clearTimeout(idleTimer);
      if (idleChecks >= MAX_IDLE_CHECKS) return;
      idleTimer = setTimeout(checkIdleFallback, IDLE_MS);
    }
    // Called on every real frame — a live turn resets the streak instead of
    // just postponing the next check, so intermittent gaps (e.g. a multi-step
    // tool-calling turn with ~20s between updates) can't burn through
    // MAX_IDLE_CHECKS and disable the fallback while the turn is still healthy.
    function noteActivity() {
      idleChecks = 0;
      armIdleWatchdog();
    }
    async function checkIdleFallback() {
      if (finishing || stopped) return;
      idleChecks++;
      try {
        const res = await fetch(`/chat/${item.id}/status`);
        if (stopped || finishing) return;
        if (res.ok) {
          const data = await res.json();
          if (stopped || finishing) return;
          if (isChatStatusTerminal(data)) {
            finish();
            return;
          }
        }
      } catch {}
      if (!stopped && !finishing) armIdleWatchdog();
    }
    const stopWatch = realtimeV1.watch(item, {
      onSnapshot(message) {
        noteActivity();
        raw = message.content || '';
        waitingForUpdates = !raw && !statusBuf;
        updatePreview();
        if (message.status !== 'pending') finish();
      },
      onEvent(frame) {
        noteActivity();
        const text = frame.payload?.text || '';
        if (frame.type === 'chat.text') raw += text;
        else if (frame.type === 'chat.status') statusBuf += text;
        else if (frame.type === 'chat.tool') statusBuf += (statusBuf && !statusBuf.endsWith('\n') ? '\n' : '') + toolLabel(frame.payload) + '\n';
        else if (frame.type === 'chat.loading') statusBuf = (frame.payload.from
          ? `switching ${frame.payload.from} → ${frame.payload.to}…`
          : `loading ${frame.payload.to}…`) + '\n';
        else if (frame.type === 'chat.processing') {
          statusBuf = `#${frame.payload.topic || item.topic} · processing…\n`;
          onProcessing?.();
        }
        else if (frame.type === 'chat.queued') statusBuf += (statusBuf && !statusBuf.endsWith('\n') ? '\n' : '') + `#${frame.payload.topic} · queued — position ${frame.payload.position}\n`;
        if (frame.type === 'chat.done') finish(true);
        else if (frame.type === 'chat.error' && String(frame.payload?.text || '').trim()) finish();
        else if (frame.type === 'message.changed' && frame.payload.status !== 'pending') finish();
        else updatePreview();
      },
      onUnavailable() {
        if (unavailableHandled) return;
        unavailableHandled = true;
        if (transportMode === 'auto' && window.EventSource) {
          stop();
          pendingPollTimers.delete(wipBubble);
          reconnectPendingItem(item, wipBubble, { forceSse: true, onStored, onSettled });
        } else {
          statusBuf = 'WebSocket connection failed; retrying…';
          updatePreview();
        }
      },
      onAvailable() {
        unavailableHandled = false;
        if (statusBuf === 'WebSocket connection failed; retrying…') {
          statusBuf = '';
          // Replace the connection error already rendered in the live node;
          // without a new event updatePreview() would otherwise leave it there.
          waitingForUpdates = true;
          updatePreview();
        }
      },
    });
    stop = () => { stopped = true; clearTimeout(idleTimer); stopWatch(); };
    armIdleWatchdog();
    async function finish(streamEnded = false) {
      if (finishing) return;
      finishing = true;
      clearTimeout(idleTimer);
      stop();
      pendingPollTimers.delete(wipBubble);
      await replacePendingWithStoredItem(
        item, wipBubble, onStored, onSettled && (data => onSettled(data, streamEnded)),
      );
    }
    pendingPollTimers.set(wipBubble, stop);
    return;
  }

  const es = new EventSource(`/chat/${item.id}/events`);
  // Same fire-and-forget risk as the WebSocket branch above: an SSE 'done'
  // event dropped mid-transit would otherwise leave this bubble spinning
  // forever even though the turn finished server-side. Idle watchdog mirrors
  // the WS one — any real event resets the streak, so a healthy stream never
  // hits the network for it.
  const IDLE_MS = 20000;
  const MAX_IDLE_CHECKS = 96; // ~32 min of continuous silence, matching pollPendingItem's cap
  let idleTimer = null;
  let idleChecks = 0;
  function armIdleWatchdog() {
    clearTimeout(idleTimer);
    if (idleChecks >= MAX_IDLE_CHECKS) return;
    idleTimer = setTimeout(checkIdleFallback, IDLE_MS);
  }
  function noteActivity() {
    idleChecks = 0;
    armIdleWatchdog();
  }
  async function finishSse() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    es.close();
    pendingPollTimers.delete(wipBubble);
    await replacePendingWithStoredItem(item, wipBubble, onStored, onSettled);
  }
  async function checkIdleFallback() {
    if (closed) return;
    idleChecks++;
    try {
      const res = await fetch(`/chat/${item.id}/status`);
      if (closed) return;
      if (res.ok) {
        const data = await res.json();
        if (closed) return;
        if (isChatStatusTerminal(data)) {
          await finishSse();
          return;
        }
      }
    } catch {}
    if (!closed) armIdleWatchdog();
  }
  pendingPollTimers.set(wipBubble, () => {
    closed = true;
    clearTimeout(idleTimer);
    es.close();
  });
  armIdleWatchdog();

  es.onmessage = event => {
    noteActivity();
    raw += event.data;
    updatePreview();
  };
  es.addEventListener('status', event => {
    noteActivity();
    // event.data already has real embedded newlines rejoined by SSE
    // multi-data-line parsing — don't add another one between chunks.
    statusBuf += event.data;
    updatePreview();
  });
  es.addEventListener('tool', event => {
    noteActivity();
    try {
      statusBuf += (statusBuf && !statusBuf.endsWith('\n') ? '\n' : '') + toolLabel(JSON.parse(event.data)) + '\n';
      updatePreview();
    } catch {}
  });
  es.addEventListener('loading', event => {
    noteActivity();
    // ADR-0037: local-model (e.g. Ollama) active load/unload visibility.
    try {
      const info = JSON.parse(event.data);
      statusBuf = (info.from
        ? `switching ${info.from} → ${info.to}…`
        : `loading ${info.to}…`) + '\n';
      updatePreview();
    } catch {}
  });
  es.addEventListener('processing', event => {
    noteActivity();
    try {
      const info = JSON.parse(event.data);
      statusBuf = `#${info.topic || item.topic} · processing…\n`;
      updatePreview();
    } catch {}
  });
  es.addEventListener('queued', event => {
    noteActivity();
    // ADR-0037: provider-scoped FIFO lane — replayed so a flow-dispatched
    // sibling turn (no live client) still shows it's waiting, not loading.
    try {
      const info = JSON.parse(event.data);
      statusBuf += (statusBuf && !statusBuf.endsWith('\n') ? '\n' : '') + `#${info.topic} · queued — position ${info.position}\n`;
      updatePreview();
    } catch {}
  });
  es.addEventListener('done', finishSse);
  es.addEventListener('error', async event => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    es.close();
    pendingPollTimers.delete(wipBubble);
    if (event.data) {
      if (live) live.innerHTML = `<span class="msg-error">${event.data}</span>`;
      updateThinkingHeightButton(wipBubble);
      await replacePendingWithStoredItem(item, wipBubble, onStored, onSettled);
      return;
    }
    pollPendingItem(item, wipBubble, onStored, onSettled);
  });
}

async function pollPendingItem(item, wipBubble, onStored = null, onSettled = null) {
  const MAX_POLLS = 960;
  let count = 0;
  const timer = setInterval(async () => {
    if (!wipBubble.isConnected) {
      cancelPendingPoll(wipBubble);
      untrackQuotaForTurn(item.id);
      onSettled?.();
      return;
    }
    count++;
    try {
      const res = await fetch(`/chat/${item.id}/status`);
      if (!res.ok) return;
      const data = await res.json();
      if (isChatStatusTerminal(data)) {
        cancelPendingPoll(wipBubble);
        await replacePendingWithStoredItem(item, wipBubble, onStored, onSettled);
      } else if (count >= MAX_POLLS) {
        cancelPendingPoll(wipBubble);
        untrackQuotaForTurn(item.id);
        onSettled?.();
        const content = wipBubble.querySelector('.thinking-live');
        if (content) content.innerHTML += '<br><span class="msg-error">Timed out.</span>';
        updateThinkingHeightButton(wipBubble);
      } else if (data.content) {
        // Show partial content while still generating, as a growing/scrolling
        // block (mirrors the live SSE preview) rather than a single truncated
        // line. The header span stays on top; partial output streams below and
        // the .thinking-live container scrolls once it exceeds its max-height.
        const live = wipBubble.querySelector('.thinking-live');
        if (live) {
          const wasAtBottom = isAtBottom();
          const loader = live.querySelector('.loader');
          if (loader) loader.remove();
          let stream = live.querySelector('.thinking-stream');
          if (!stream) {
            stream = document.createElement('div');
            stream.className = 'thinking-stream';
            live.appendChild(stream);
          }
          stream.textContent = data.content;
          live.scrollTop = live.scrollHeight;
          updateThinkingHeightButton(wipBubble);
          if (wasAtBottom) scrollToBottom(true);
        }
      }
    } catch {}
  }, 2000);
  pendingPollTimers.set(wipBubble, timer);
}

function recoverPendingBubbles() {
  document.querySelectorAll('#messages > .msg-thinking.history-item:not(.msg-thinking-done)[data-msg-id]').forEach(bubble => {
    const id = parseInt(bubble.dataset.msgId || '', 10);
    if (!Number.isFinite(id) || id <= 0) return;
    cancelPendingPoll(bubble);
    reconnectPendingItem({
      id,
      topic: bubble.dataset.topic || 'default',
      agent: bubble.dataset.agent || null,
      adhoc: bubble.dataset.adhoc === 'true',
    }, bubble);
  });
}

async function pollMessageStatus(msgId, contentEl, bubbleEl, stopBtn = null) {
  const MAX_POLLS = 960;  // 32 min at 2s intervals — covers 30 min default timeout
  let count = 0;
  const timer = setInterval(async () => {
    count++;
    try {
      const res = await fetch(`/chat/${msgId}/status`);
      if (!res.ok) { clearInterval(timer); return; }
      const data = await res.json();
      if (data.status === 'done') {
        clearInterval(timer);
        if (stopBtn) stopBtn.remove();
        contentEl.style.paddingRight = '';
        setAssistantMarkdown(contentEl, data.content || '');
      } else if (data.status === 'error') {
        clearInterval(timer);
        if (stopBtn) stopBtn.remove();
        contentEl.style.paddingRight = '';
        const raw = (data.content || '').split('\n')[0].replace(/^CLI exited \d+:\s*/, '').trim();
        contentEl.innerHTML = `<span class="msg-error">${raw || 'Response interrupted.'}</span>`;
      } else if (count >= MAX_POLLS) {
        clearInterval(timer);
        if (stopBtn) stopBtn.remove();
        contentEl.innerHTML = '<span class="msg-error">Response timed out.</span>';
      } else if (data.content) {
        // Polling redraws this every two seconds; render diagrams only at completion.
        contentEl.innerHTML = renderAssistantMarkdown(data.content);
        addLoader(contentEl);
      }
    } catch {
      clearInterval(timer);
    }
  }, 2000);
}

function makeUserBubble(text, topic, agent, backendFallback = null, adhoc = false, lookback = 0, source = 'human', broadcastAgents = null, flowRoute = null) {
  const div = document.createElement('div');
  div.className = 'msg user';
  if (['workflow', 'diff_viewer', 'continuation'].includes(source)) {
    div.classList.add('user-system-generated');
    div.dataset.source = source;
    const label = document.createElement('div');
    label.className = 'user-source-label';
    label.textContent = ({ diff_viewer: 'DIFF VIEWER', workflow: 'WORKFLOW', continuation: 'CONTINUATION' })[source];
    div.appendChild(label);
  }
  const content = document.createElement('div');
  const showTag = flowRoute || broadcastAgents || (topic && (topic !== 'default' || agent || adhoc));
  if (showTag) {
    const tag = flowRoute
      ? makeFlowRouteTag(flowRoute)
      : broadcastAgents
      ? makeBroadcastRouteTag(broadcastAgents)
      : makeTopicTag(topic, agent || backendFallback, { clickable: true, adhoc, lookback });
    content.appendChild(tag);
    content.appendChild(document.createTextNode(' '));
  }
  content.appendChild(document.createTextNode(text));
  div.appendChild(content);
  return div;
}

function appendRouteChainTurnCount(parent, count, step) {
  if (count == null || count < 0) return;
  const countSpan = document.createElement('span');
  countSpan.className = 'chip-turn-count route-chain-turn-count';
  countSpan.dataset.routeStep = step;
  countSpan.textContent = `·${count}t`;
  countSpan.classList.toggle('mid', count > 10 && count <= 20);
  countSpan.classList.toggle('high', count > 20);
  parent.appendChild(countSpan);
}

function updateRouteChainMarkerTurnCount(marker, step, count) {
  const countSpan = marker?.querySelector(`.route-chain-turn-count[data-route-step="${step}"]`);
  if (!countSpan || count == null || count < 0) return;
  countSpan.textContent = `·${count}t`;
  countSpan.classList.toggle('mid', count > 10 && count <= 20);
  countSpan.classList.toggle('high', count > 20);
}

function makeRouteChainMarker(route, opts = {}) {
  const div = document.createElement('div');
  div.className = 'route-chain-marker';
  const chain = parseRouteChain(route);
  if (!chain) {
    div.textContent = route || '';
    return div;
  }
  if (chain.complex) {
    appendColoredRouteTokens(div, chain.route || route || '', {
      topicClass: 'tag-topic',
      agentClass: 'tag-agent',
      freshClass: 'tag-adhoc',
    });
    return div;
  }
  const { topic, origin: originAgent, originFresh, operator, target: targetAgent, targetFresh, targetTopic } = chain;
  const topicSpan = document.createElement('span');
  topicSpan.className = 'tag-topic';
  topicSpan.textContent = `#${topic}`;
  div.appendChild(topicSpan);

  const originSpan = document.createElement('span');
  originSpan.className = 'tag-agent';
  originSpan.textContent = `@${originAgent}`;
  setAgentSlugColor(originSpan, originAgent);
  div.appendChild(originSpan);

  if (originFresh) {
    const freshSpan = document.createElement('span');
    freshSpan.className = 'tag-adhoc';
    freshSpan.textContent = '!';
    setAgentSlugColor(freshSpan, originAgent);
    div.appendChild(freshSpan);
  }
  appendRouteChainTurnCount(div, opts.turnCounts?.origin, 'origin');

  const arrowSpan = document.createElement('span');
  arrowSpan.className = 'route-chain-arrow';
  arrowSpan.textContent = operator;
  div.appendChild(arrowSpan);

  if (targetTopic && targetTopic !== topic) {
    const targetTopicSpan = document.createElement('span');
    targetTopicSpan.className = 'tag-topic';
    targetTopicSpan.textContent = `#${targetTopic}`;
    div.appendChild(targetTopicSpan);
  }

  const targetSpan = document.createElement('span');
  targetSpan.className = 'tag-agent';
  targetSpan.textContent = `@${targetAgent}`;
  setAgentSlugColor(targetSpan, targetAgent);
  div.appendChild(targetSpan);

  if (targetFresh) {
    const freshSpan = document.createElement('span');
    freshSpan.className = 'tag-adhoc';
    freshSpan.textContent = '!';
    setAgentSlugColor(freshSpan, targetAgent);
    div.appendChild(freshSpan);
  }
  appendRouteChainTurnCount(div, opts.turnCounts?.target, 'target');
  return div;
}

function routeChainMarkerRouteForHead(route, topic, agent, adhoc) {
  const chain = parseRouteChain(route);
  // A '+' join gates the target on *every* joined origin completing (see
  // agent/flow.py next_chain_steps: a branch is skipped until none of its
  // origins resolve to None) — collapsing to "thisOrigin > target" would
  // draw an edge that doesn't exist yet (or isn't from this origin alone).
  // Comma-separated multi-origin fanout has no such gate — each origin
  // independently and immediately dispatches to the target — so collapsing
  // stays correct there.
  if (!chain?.multiOrigin || chain.join || chain.targets.length !== 1) return route;
  const origin = chain.origins.find(o =>
    o.topic === topic && o.agent === agent && !!o.fresh === !!adhoc
  );
  if (!origin) return route;
  const target = chain.targets[0];
  return _chainRouteText(origin.topic, origin.agent, target.agent, !!target.fresh, !!origin.fresh, chain.operator, target.topic);
}

// ---- Squid Flow playground view (ui/flow-lang.js) ------------------------
// Standalone grammar/compiler for Squid Flow route expressions — see
// docs/decisions/0032-route-chains-with-cwd-profile-agents.md. Not wired
// into the composer or backend yet; this view is for exploring the syntax.

const FLOW_EXAMPLES = [
  '#squid@codex<2>@review!',
  '#squid@codex>@review!',
  '#topic1@agent1,#topic2@agent1>#topic3',
  '#topic1@agent1,#topic2@agent2<>#topic3,#topic4@agentx',
  '#topic1@agent1+#topic2@agent1>#topic3',
  '#topic1@agent1<>#topic2+#topic3',
  '#squid@codex>#hive@review!',
  '#squid@codex>#hive',
  '#topic1@agent1=5:1d>@agent2',
  '#topic1@agent1=:5m>@agent2',
  '#topic1@agent1,@agent2',
  '#topic1@agent2,#topic3@agent1,#topic4@agent2',
  '#topic1@agent1!,@agent2!',
  '#topic1@agent1<3:1h>@agent2!',
];

let _flowViewInitialized = false;

function flowRouteLineEl(text, note, continuation) {
  const div = document.createElement('div');
  div.className = continuation ? 'flow-route-line flow-route-line-continuation' : 'flow-route-line';
  const tokenRe = /(#[A-Za-z0-9_.-]+)|(@[A-Za-z0-9_.-]+!?)|(<[^>]*>)|(=[^>]*>)|(>)|(\+)|(,)|(;)|(…)/g;
  let m;
  while ((m = tokenRe.exec(text))) {
    const span = document.createElement('span');
    if (m[1]) {
      span.className = 'tag-topic';
      span.textContent = m[1];
    } else if (m[2]) {
      const fresh = m[2].endsWith('!');
      const agentName = m[2].replace(/^@/, '').replace(/!$/, '');
      span.className = 'tag-agent';
      span.textContent = fresh ? `@${agentName}` : m[2];
      setAgentSlugColor(span, agentName);
      div.appendChild(span);
      if (fresh) {
        const freshSpan = document.createElement('span');
        freshSpan.className = 'tag-adhoc';
        freshSpan.textContent = '!';
        setAgentSlugColor(freshSpan, agentName);
        div.appendChild(freshSpan);
      }
      continue;
    } else if (m[3] || m[4]) {
      span.className = 'route-chain-arrow';
      span.textContent = m[0];
    } else if (m[5]) {
      span.className = 'route-chain-arrow';
      span.textContent = '>';
    } else if (m[6]) {
      span.className = 'route-chain-arrow';
      span.textContent = '+';
    } else if (m[7]) {
      span.className = 'route-chain-arrow';
      span.textContent = ',';
    } else if (m[8]) {
      span.className = 'route-chain-arrow';
      span.textContent = ';';
    } else if (m[9]) {
      span.className = 'route-chain-arrow';
      span.textContent = '…';
    }
    div.appendChild(span);
  }
  if (note) {
    const noteSpan = document.createElement('span');
    noteSpan.className = 'flow-route-note';
    noteSpan.textContent = ` · ${note}`;
    div.appendChild(noteSpan);
  }
  return div;
}

function renderFlowView() {
  const input = document.getElementById('flow-input');
  const statusEl = document.getElementById('flow-status');
  const keyLine = document.getElementById('flow-key-line');
  const canonicalList = document.getElementById('flow-canonical-list');
  const expandedList = document.getElementById('flow-expanded-list');
  const canonicalCount = document.getElementById('flow-canonical-count');
  const expandedCount = document.getElementById('flow-expanded-count');
  if (!input) return;

  const text = input.value.trim();
  keyLine.innerHTML = '';
  canonicalList.innerHTML = '';
  expandedList.innerHTML = '';
  canonicalCount.textContent = '';
  expandedCount.textContent = '';

  if (!text) {
    statusEl.className = 'flow-status idle';
    statusEl.textContent = 'Type an expression above.';
    return;
  }

  const result = SquidFlow.parse(text);
  if (!result.ok) {
    statusEl.className = 'flow-status err';
    statusEl.textContent = result.error;
    return;
  }

  statusEl.className = 'flow-status ok';
  statusEl.textContent = `Valid — ${result.canonical.length} independent branch${result.canonical.length === 1 ? '' : 'es'}.`;
  const keyEl = flowRouteLineEl(result.key);
  keyEl.classList.add('flow-key-line');
  keyLine.appendChild(keyEl);
  canonicalCount.textContent = `(${result.canonical.length})`;
  expandedCount.textContent = `(${result.expanded.length})`;
  for (const c of result.canonical) canonicalList.appendChild(flowRouteLineEl(c));
  for (const e of result.expanded) expandedList.appendChild(flowRouteLineEl(e.text, e.note, e.continuation));
}

// Pre-fills the Squid Flow view with a route and switches to it — for a
// future composer icon that sends the current route in for validation.
function openFlowView(routeText) {
  navigateView('flow');
  const input = document.getElementById('flow-input');
  if (input && routeText) {
    input.value = routeText;
    renderFlowView();
  }
}

function initFlowView() {
  if (_flowViewInitialized) return;
  _flowViewInitialized = true;
  const input = document.getElementById('flow-input');
  const examplesEl = document.getElementById('flow-examples');
  for (const ex of FLOW_EXAMPLES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flow-example-btn';
    btn.textContent = ex;
    btn.addEventListener('click', () => {
      input.value = ex;
      renderFlowView();
    });
    examplesEl.appendChild(btn);
  }
  input.addEventListener('input', renderFlowView);
  input.value = FLOW_EXAMPLES[0];
  renderFlowView();
}

function appendPromptOnlyHistoryItem(item, container) {
  if (!String(item.prompt || '').trim()) return null;
  const bubble = makeUserBubble(
    item.prompt,
    item.topic || 'default',
    item.agent || null,
    item.backend || null,
    !!item.adhoc,
    item.stats?.lookback ?? 0,
    item.prompt_source || 'human',
  );
  bubble.classList.add('history-item', 'prompt-only-history-item');
  bubble._historySnapshot = historySnapshot(item);
  if (item.id) bubble.dataset.msgId = String(item.id);
  bubble.dataset.topic = item.topic || 'default';
  if (item.agent) bubble.dataset.agent = item.agent;
  if (item.session_id) bubble.dataset.sessionId = item.session_id;
  if (item.timestamp) bubble.dataset.ts = item.timestamp;
  if (item.completed_at || item.timestamp) bubble.dataset.orderAt = item.completed_at || item.timestamp;
  if (item.id) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'prompt-only-open-btn';
    openBtn.title = 'Open full response';
    openBtn.setAttribute('aria-label', 'Open full response');
    openBtn.textContent = '↗';
    openBtn.addEventListener('click', e => {
      e.stopPropagation();
      openMsgModal(item.id);
    });
    bubble.appendChild(openBtn);
  }
  if (container) container.appendChild(bubble);
  if (item.timestamp) {
    const tsEl = addTimestamp(bubble, item.timestamp, true);
    if (tsEl) tsEl.classList.add('history-item');
  }
  return bubble;
}


// Preserve a visible, surviving row across removal and insertion. Saving only
// scrollTop loses the reading position when content above the viewport moves.
function captureTranscriptPosition(replacedBubble) {
  const viewport = messages.getBoundingClientRect();
  let anchor = [...messages.children].find(el => {
    if (el === replacedBubble) return false;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
  });
  // Footer rows have no ID; use their owning message as the durable anchor.
  if (anchor && !anchor.dataset.msgId && !anchor.classList.contains('boot-banner')) {
    let previous = anchor.previousElementSibling;
    while (previous && previous !== replacedBubble && !previous.dataset.msgId &&
           !previous.classList.contains('boot-banner')) previous = previous.previousElementSibling;
    if (previous && previous !== replacedBubble && previous.dataset.msgId) anchor = previous;
  }
  return {
    atBottom: isAtBottom(),
    top: messages.scrollTop,
    anchor,
    msgId: anchor?.dataset.msgId,
    role: anchor?.classList.contains('assistant') ? 'assistant'
      : anchor?.classList.contains('user') ? 'user' : null,
    anchorTop: anchor?.getBoundingClientRect().top,
  };
}

function restoreTranscriptPosition(position) {
  if (position.atBottom) {
    scrollToBottom(true);
    return;
  }
  const anchor = position.anchor?.parentNode === messages ? position.anchor
    : position.msgId ? messages.querySelector(`:scope > ${position.role ? `.msg.${position.role}` : ''}[data-msg-id="${position.msgId}"]`) : null;
  if (anchor) {
    messages.scrollTop += anchor.getBoundingClientRect().top - position.anchorTop;
  } else {
    // The message may have been deleted. Keep the nearest valid offset;
    // only an explicit latest/refresh action should jump to the bottom.
    messages.scrollTop = position.top;
  }
  messagesPinnedToBottom = isAtBottom();
}

// Keep live output in arrival order while retaining separate response/trace buffers.
function createWipPreview() {
  let previousStatus = '', previousRaw = '';
  let segments = [];
  return (status, raw) => {
    for (const [kind, value, previous] of [['status', status, previousStatus], ['text', raw, previousRaw]]) {
      if (value === previous) continue;
      const appended = value.startsWith(previous);
      if (!appended) segments = segments.filter(segment => segment.kind !== kind);
      const delta = appended ? value.slice(previous.length) : value;
      if (!delta) continue;
      const last = segments[segments.length - 1];
      if (last?.kind === kind) last.text += delta;
      else segments.push({ kind, text: delta });
    }
    previousStatus = status;
    previousRaw = raw;
    return segments.map((segment, index) =>
      (index && segments[index - 1].kind !== segment.kind ? '\n\n' : '') + segment.text
    ).join('');
  };
}

function isAtBottom() {
  // Allow only subpixel rounding, so scrolling up opts out of following.
  return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 1;
}

function scrollToBottom(force = false) {
  if (force || isAtBottom()) {
    messages.scrollTop = messages.scrollHeight;
    messagesPinnedToBottom = true;
  }
}

// Following a new bubble to the literal bottom skips past its own content
// when the bubble is taller than the viewport, forcing a scroll back up to
// read it from the top. Land on the bubble's top instead in that case, so
// the user sees the head of the response and scrolls down through it —
// same direction as reading the rest of the transcript.
function scrollToRevealBubble(bubble) {
  if (bubble.offsetHeight > messages.clientHeight) {
    messagesPinnedToBottom = false;
    messages.scrollTop += bubble.getBoundingClientRect().top - messages.getBoundingClientRect().top;
  } else {
    scrollToBottom(true);
  }
}

function addLoader(bubble) {
  const el = document.createElement('span');
  el.className = 'loader';
  el.innerHTML = '<span></span><span></span><span></span>';
  bubble.appendChild(el);
  return el;
}

function addStats(bubble, stats, timestamp) {
  const el = document.createElement('div');
  el.className = 'stats';

  const input      = stats.input_tokens       || 0;
  const out        = stats.output_tokens      || 0;
  // ── Token semantics differ by backend (authoritative source: runners.py) ────────────
  // Claude: input_tokens is a ~2–4 token uncacheable residual. The user's actual message
  //   lands in cache_write (cache_creation_input_tokens). True total = input + cacheWrite
  //   + cacheRead. Seeing "3 new tokens" is correct, not a bug.
  // Codex: input_tokens is the FULL total; cache_read is a subset already inside it.
  //   Adding cache_read would double-count. output_tokens already includes reasoning.
  // We have gone back and forth on this — do not "fix" by treating input alone as total.
  // Heuristic to tell them apart (see _splitInputTokens): Claude has
  // input < (cacheRead + cacheWrite).
  // ─────────────────────────────────────────────────────────────────────────────────────
  const { isSplit, newInput: newThis, cacheRead, cacheWrite, total: inp } = _splitInputTokens(stats);
  const inputKnown  = _tokenInputKnown(stats);
  const outputKnown = _tokenOutputKnown(stats);
  const detailLabel = isSplit ? ` (${fmtNum(newThis)} new)`
                    : cacheRead > 0 ? ` (${fmtNum(newThis)} uncached)`
                    : '';
  const hasCost    = stats.cost_usd != null;
  const cost       = hasCost ? `$${stats.cost_usd.toFixed(4)}` : '';
  const cacheStr   = cacheRead ? ` · ${fmtNum(cacheRead)} cached` : '';
  const dur        = stats.duration_ms ? ` · ${(stats.duration_ms / 1000).toFixed(1)}s` : '';
  const timePrefix = timestamp ? fmtTime(timestamp) + '  ·  ' : '';

  const inputTokenClass = inp > 1_000_000 ? 'stats-token-danger'
                         : inp >= 500_000 ? 'stats-token-warn'
                         : '';

  el.appendChild(document.createTextNode(timePrefix));
  const inpSpan = document.createElement('span');
  inpSpan.className = inputTokenClass;
  inpSpan.textContent = inputKnown ? `↑ ${fmtNum(inp)}` : '↑ —';
  el.appendChild(inpSpan);
  if (detailLabel) {
    const detailSpan = document.createElement('span');
    detailSpan.className = 'stats-token-detail';
    detailSpan.textContent = detailLabel;
    el.appendChild(detailSpan);
  }
  if (cacheStr) {
    const cacheSpan = document.createElement('span');
    cacheSpan.className = 'stats-cache-str';
    cacheSpan.textContent = cacheStr;
    el.appendChild(cacheSpan);
  }
  el.appendChild(document.createTextNode(`  ↓ ${outputKnown ? fmtNum(out) : '—'} tokens${dur}`));

  const qdSpan = document.createElement('span');
  qdSpan.className = 'stats-quota-delta';
  const msgQd = (stats.msg_quota_before != null && stats.msg_quota_after != null)
    ? Math.round((stats.msg_quota_after - stats.msg_quota_before) * 10) / 10
    : stats.quota_delta;
  if (msgQd != null && msgQd > 0) {
    qdSpan.textContent = `  ·  +${msgQd} pp`;
    qdSpan.title = 'Change since last check; shared account activity and reporting delays may affect this value';
  }
  el.appendChild(qdSpan);

  let rows, thead, tfoot;
  if (hasCost) {
    const TOKEN_ROWS = [
      ['New input',   input],
      ['Cache write', cacheWrite],
      ['Cache read',  cacheRead],
      ['Output',      out],
    ];
    rows = TOKEN_ROWS
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `<tr><td>${label}</td><td>${fmtNum(n)}</td></tr>`)
      .join('');
    thead = '<tr><th>Type</th><th>Tokens</th></tr>';
    tfoot = `<tfoot><tr><td>Total cost</td><td>${cost}</td></tr></tfoot>`;
  } else {
    const TOKEN_ROWS = [
      ['Cache read', cacheRead],
      ['Input',      input],
      ['Output',     out],
    ];
    rows = TOKEN_ROWS
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `<tr><td>${label}</td><td>${fmtNum(n)}</td></tr>`)
      .join('');
    thead = '<tr><th>Type</th><th>Tokens</th></tr>';
    tfoot = '';
  }

  const tooltip = document.createElement('div');
  tooltip.className = 'stats-tooltip';
  tooltip.innerHTML = `<table>
    <thead>${thead}</thead>
    <tbody>${rows}</tbody>
    ${tfoot}
  </table>`;
  el.appendChild(tooltip);

  el.addEventListener('click', (e) => {
    e.stopPropagation();
    el.classList.toggle('stats-locked');
  });
  document.addEventListener('click', () => el.classList.remove('stats-locked'), { capture: true });

  bubble.after(el);
  return el;
}

function fmtNum(n) {
  const value = Number(n) || 0;
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    return (value / 1_000_000).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }) + 'M';
  }
  if (abs >= 1000) {
    return (value / 1000).toLocaleString(undefined, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }) + 'K';
  }
  return Math.round(value).toLocaleString();
}

function fmtAxisNum(n) {
  const value = Number(n) || 0;
  const abs = Math.abs(value);
  const compact = (divisor, suffix) => {
    const scaled = value / divisor;
    return scaled.toLocaleString(undefined, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 1,
    }) + suffix;
  };
  if (abs >= 1_000_000_000) return compact(1_000_000_000, 'B');
  if (abs >= 1_000_000) return compact(1_000_000, 'M');
  if (abs >= 1000) return compact(1000, 'K');
  if (abs >= 10 || abs === 0) return Math.round(value).toLocaleString();
  return Number(value.toFixed(2)).toLocaleString();
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

function fmtDate(d) {
  const now = new Date();
  const toDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = toDay(now) - toDay(d);
  if (diff === 0) return 'Today';
  if (diff === 86400000) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function refreshDateDividers() {
  document.querySelectorAll('#messages .date-divider').forEach(el => el.remove());
  const bubbles = [...document.querySelectorAll('#messages .history-item[data-ts]')];
  let lastKey = null;
  for (const el of bubbles) {
    const d = new Date(el.dataset.ts);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (key !== lastKey) {
      const div = document.createElement('div');
      div.className = 'date-divider history-item';
      div.textContent = fmtDate(d);
      el.before(div);
      lastKey = key;
    }
  }
}

function addTimestamp(afterEl, isoStr, alignRight = false) {
  if (!isoStr) return null;
  const el = document.createElement('div');
  el.className = 'msg-time' + (alignRight ? ' right' : '');
  el.textContent = fmtTime(isoStr);
  afterEl.after(el);
  return el;
}

function truncate(str, max) {
  if (!str) return '';
  return str.length <= max ? str : str.slice(0, max - 1) + '…';
}

function bashPreviewLimit() {
  return window.matchMedia?.('(max-width: 768px)').matches ? 40 : 220;
}

function addMessage(role, content) {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (content) {
    if (role === 'assistant') setAssistantMarkdown(div, content);
    else div.textContent = content;
  }
  messages.appendChild(div);
  requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
  return div;
}

// ── credentials + quota ───────────────────────────────────────────────────────

const quotaDisplay = document.getElementById('quota-display');
// Presentation details for coded gauge adapters. Backend-to-gauge routing comes
// from /health, never from backend or model naming conventions.
const QUOTA_CONFIG = {
  antigravity: {
    displayId: 'antigravity-quota-display',
    pieArcId: 'antigravity-pie-arc',
    labelId: 'antigravity-quota-label',
    fiveHourPctId: 'antigravity-pct',
    pieC: 2 * Math.PI * 6,
    errorTitle: 'Antigravity usage unavailable · check agy login',
  },
  claude: {
    endpoint:     '/quota/claude',
    displayId:    'quota-display',
    pieArcId:     'quota-pie-arc',
    labelId:      'quota-label',
    fiveHourPctId:   'quota-5h-pct',
    sevenDayArcId:   'quota-7d-arc',
    sevenDayLabelId: 'quota-7d-label',
    sevenDaySuffixId: 'quota-7d-suffix',
    pieC:         2 * Math.PI * 6,
    credsPopupId: 'quota-creds-popup',
    errorTitle:   'Claude usage unavailable · click for credentials',
  },
  codex: {
    endpoint:     '/quota/codex',
    displayId:    'codex-quota-display',
    pieArcId:     'codex-pie-arc',
    labelId:      'codex-quota-label',
    fiveHourPctId:   'codex-5h-pct',
    sevenDayArcId:   'codex-7d-arc',
    sevenDayLabelId: 'codex-7d-label',
    sevenDaySuffixId: 'codex-7d-suffix',
    pieC:         2 * Math.PI * 6,
    credsPopupId: 'codex-creds-popup',
    errorTitle:   'Codex usage unavailable · click for credentials',
  },
  cursor: {
    endpoint:     '/quota/cursor',
    displayId:    'cursor-quota-display',
    pieArcId:     'cursor-pie-arc',
    labelId:      'cursor-quota-label',
    fiveHourPctId:   'cursor-5h-pct',
    pieC:         2 * Math.PI * 6,
    credsPopupId: 'cursor-creds-popup',
    errorTitle:   'Cursor usage unavailable · click for info',
  },
  deepseek: {
    endpoint:     '/quota/deepseek',  // returns remaining pre-paid balance
    displayId:    'deepseek-quota-display',
    pieArcId:     'deepseek-pie-arc',
    fiveHourPctId:   'deepseek-pct',
    labelId:      'deepseek-quota-label',
    pieC:         2 * Math.PI * 6,
    credsPopupId: 'balance-max-popup',
    errorTitle:   'DeepSeek balance unavailable',
    formatLabel:  (state) => state.displayText || '—',
  },
  kimi: {
    displayId:    'kimi-quota-display',
    pieArcId:     'kimi-pie-arc',
    fiveHourPctId:   'kimi-pct',
    labelId:      'kimi-quota-label',
    pieC:         2 * Math.PI * 6,
    credsPopupId: 'balance-max-popup',
    errorTitle:   'Kimi balance unavailable',
    formatLabel:  (state) => state.displayText || '—',
  },
  static: {
    displayId:    'static-quota-display',
    pieArcId:     'static-pie-arc',
    labelId:      'static-quota-label',
    pieC:         2 * Math.PI * 6,
  },
};

const quotaSnapshots = {};
const QUOTA_ERROR_RETRY_DELAYS = [3000, 10000, 30000];
const QUOTA_ERROR_BACKGROUND_RETRY_DELAY = 60000;
// Per-backend runtime state. timer is the label-refresh interval handle.
// activeCount tracks in-flight messages; drives the 30s quota poll interval.
const quotaState = {};

function quotaStateFor(backend) {
  return quotaState[backend] ||= {
    raw: null, pct: null, resetAt: null, displayText: null,
    inFlight: false, timer: null, retryTimer: null, retryAttempt: 0, activeCount: 0,
  };
}

function gaugeTypeFor(backend) {
  return _backendMetadata[backend]?.gauge?.type || providerMetadataForBackend(backend)?.gauge?.type || 'none';
}

// Prepaid-balance gauges (DeepSeek/Kimi) share one rendering path: balance
// text instead of a percentage, and the max-budget popup on click.
const BALANCE_GAUGES = new Set(['deepseek', 'kimi']);

function isBalanceGauge(ref) {
  return BALANCE_GAUGES.has(gaugeTypeFor(ref));
}

function quotaConfigFor(backend) {
  return QUOTA_CONFIG[gaugeTypeFor(backend)] || null;
}

function markGaugeAuthenticated(gaugeType) {
  for (const info of Object.values(_providerMetadata)) {
    if (!info?.dedicated_login && info?.gauge?.type === gaugeType) info.gauge_authed = true;
  }
  if (procStatusPopup?.classList.contains('open')) {
    renderProcPopup(cachedProcRows, cachedQueueRows);
  }
}

async function refreshQuotaAfterCredentialSave(gaugeType) {
  await ensureQuotaMetadata();
  markGaugeAuthenticated(gaugeType);
  const providers = Object.keys(_providerMetadata).filter(id =>
    !_providerMetadata[id]?.dedicated_login && gaugeTypeFor(id) === gaugeType);
  const results = await Promise.all(providers.map(async provider => {
    const state = quotaStateFor(provider);
    // Finish any read started with the previous credentials, then require a
    // fresh read for this import rather than reporting cached usage as success.
    await state.requestDone;
    clearQuotaRetry(state);
    if (state.timer) clearTimeout(state.timer);
    state.raw = null;
    state.pct = null;
    state.sevenDay = null;
    delete quotaSnapshots[provider];
    return fetchQuotaForBackend(provider);
  }));
  return results.length > 0 && results.every(Boolean);
}

async function ensureQuotaMetadata() {
  if (Object.keys(_providerMetadata).length) return;
  try {
    const res = await fetch('/health');
    if (!res.ok) return;
    const health = await res.json();
    _providerMetadata = health.providers || {};
    _harnessMetadata = {};
    for (const h of (health.harnesses || [])) _harnessMetadata[h.id] = h;
  } catch { /* quota remains hidden until health is reachable */ }
}

let activeQuotaBackend = null;
let quotaResolveSeq = 0;
let quotaPollInterval = null;

function _startQuotaPoll() {
  if (quotaPollInterval) return;
  quotaPollInterval = setInterval(() => {
    for (const [backend, state] of Object.entries(quotaState)) {
      if (state.activeCount > 0 && gaugeTypeFor(backend) !== 'antigravity') fetchQuotaForBackend(backend);
    }
  }, 30000);
}

function _stopQuotaPoll() {
  if (Object.values(quotaState).some(s => s.activeCount > 0)) return;
  clearInterval(quotaPollInterval);
  quotaPollInterval = null;
}

function quotaTrackStart(backend) {
  if (!quotaConfigFor(backend)) return;
  quotaStateFor(backend).activeCount++;
  _startQuotaPoll();
}

function quotaTrackEnd(backend) {
  if (!quotaState[backend]) return;
  quotaState[backend].activeCount = Math.max(0, quotaState[backend].activeCount - 1);
  _stopQuotaPoll();
}

// sendMessage() tracks quota for turns this tab submitted via its own local
// closure. A turn discovered through reconnectPendingItem — another tab's or
// device's turn found via WS/history-page/flow-step discovery, or this
// turn's own bubble recovering after a page reload — has no such closure, so
// without this the quota gauge only ever polls for the submitting tab.
// Keyed by msg_id (not by call site) so every reconnectPendingItem caller,
// including sendMessage's own, can call this unconditionally: idempotent
// start/end means a turn already tracked elsewhere (or already finished
// while the provider lookup was in flight) is a safe no-op, not a double
// count or a leak.
const quotaTrackedMsgIds = new Map();

async function trackQuotaForPendingTurn(msgId, topic, agent) {
  const id = Number(msgId);
  if (!Number.isFinite(id) || id <= 0 || quotaTrackedMsgIds.has(id)) return;
  quotaTrackedMsgIds.set(id, null); // reserve so a concurrent call can't double-resolve
  const backend = await resolveQuotaProvider(topic, agent);
  if (!quotaTrackedMsgIds.has(id)) return; // untracked (turn finished) while resolving
  if (!backend) { quotaTrackedMsgIds.delete(id); return; }
  quotaTrackedMsgIds.set(id, backend);
  quotaTrackStart(backend);
}

function untrackQuotaForTurn(msgId) {
  const id = Number(msgId);
  if (!quotaTrackedMsgIds.has(id)) return;
  const backend = quotaTrackedMsgIds.get(id);
  quotaTrackedMsgIds.delete(id);
  if (backend) quotaTrackEnd(backend);
}

function setQuotaSnapshot(backend, snapshot) {
  quotaSnapshots[backend] = { backend, ...snapshot };
  if (procStatusPopup?.classList.contains('open')) {
    renderProcPopup(cachedProcRows, cachedQueueRows);
  }
}

function quotaTimeText(resetAt) {
  if (!resetAt) return '';
  const diff = resetAt - Date.now();
  if (diff <= 0) return 'resetting';
  const totalMin = Math.floor(diff / 60000);
  const h = Math.floor(totalMin / 60);
  const m = String(totalMin % 60).padStart(2, '0');
  if (h >= 24) return `${(totalMin / 60 / 24).toFixed(1)}D`;
  return h > 0 ? `${h}:${m}` : `${m}m`;
}

function setVisibleQuotaBackend(backend) {
  const gaugeType = gaugeTypeFor(backend);
  activeQuotaBackend = QUOTA_CONFIG[gaugeType] ? backend : null;
  const displayIds = new Set(Object.values(QUOTA_CONFIG).map(cfg => cfg.displayId));
  for (const id of displayIds) document.getElementById(id)?.classList.add('quota-hidden');
  if (activeQuotaBackend) {
    const cfg = QUOTA_CONFIG[gaugeType];
    const displayEl = document.getElementById(cfg.displayId);
    displayEl?.classList.remove('quota-hidden', 'loaded', 'error');
    const snapshot = quotaSnapshots[activeQuotaBackend];
    const dedicatedClaude = gaugeType === 'claude' && _providerMetadata[backend]?.dedicated_login;
    const meterIssue = dedicatedClaude && snapshot?.status === 'error';
    if (gaugeType === 'claude') {
      quotaDisplay.classList.toggle('auth-required', meterIssue);
      quotaDisplay.disabled = dedicatedClaude && !meterIssue;
      if (meterIssue) quotaDisplay.setAttribute('aria-label', `${backendDisplayName(backend)} usage settings`);
      else quotaDisplay.removeAttribute('aria-label');
    }
    if (snapshot?.status === 'loaded') {
      displayEl?.classList.add('loaded');
      if (displayEl) displayEl.title = snapshot.title ?? '';
      updateGaugeLabel(activeQuotaBackend);
      updateSevenDayGauge(activeQuotaBackend);
    } else if (snapshot?.status === 'error') {
      displayEl?.classList.add('error');
      if (displayEl) displayEl.title = meterIssue ? snapshot.text : (cfg.errorTitle ?? '');
      updateGaugeLabel(activeQuotaBackend);
      updateSevenDayGauge(activeQuotaBackend);
      const label = document.getElementById(cfg.labelId);
      if (label) label.textContent = meterIssue ? '' : snapshot.text;
      const pct = document.getElementById(cfg.fiveHourPctId);
      if (meterIssue && pct) pct.textContent = '!';
      const arc = document.getElementById(cfg.pieArcId);
      if (arc) arc.setAttribute('stroke-dasharray', `0 ${cfg.pieC}`);
    } else {
      if (displayEl) displayEl.title = '';
      updateGaugeLabel(activeQuotaBackend);
      updateSevenDayGauge(activeQuotaBackend);
    }
  }
}

async function resolveActiveQuotaBackend() {
  const parsed = parseInput(input.value.trim());
  const topicName = parsed.topic || stickyChip?.topic || null;
  let agentName = parsed.agent || stickyChip?.agent || null;

  return resolveQuotaProvider(topicName, agentName);
}

async function resolveQuotaProvider(topicName, agentName) {
  if (!Object.keys(_providerMetadata).length) {
    await ensureQuotaMetadata();
  }
  if (!agentName && topicName) {
    const topics = await _acTopics();
    agentName = topics.find(t => t.name === topicName)?.agent || null;
  }
  if (!agentName) return 'anthropic';

  const agents = await _acAgents();
  const agent = agents.find(a => a.name === agentName);
  return agent?.provider || splitAgentRef(agent?.backend).provider || null;
}

async function updateActiveQuotaGauge() {
  const seq = ++quotaResolveSeq;
  const backend = await resolveActiveQuotaBackend();
  if (seq !== quotaResolveSeq) return;
  const previousBackend = activeQuotaBackend;
  setVisibleQuotaBackend(backend);
  if (activeQuotaBackend && activeQuotaBackend !== previousBackend) {
    fetchQuotaForBackend(activeQuotaBackend);
  }
}

function scheduleGaugeTick(backend) {
  const state = quotaStateFor(backend);
  if (!state.resetAt || state.resetAt <= Date.now()) return;
  state.timer = setTimeout(() => {
    updateGaugeLabel(backend);
    updateSevenDayGauge(backend);
    scheduleGaugeTick(backend);
  }, 10000);
}

function updateGaugeLabel(backend) {
  if (backend !== activeQuotaBackend) return;
  const cfg = quotaConfigFor(backend);
  const state = quotaStateFor(backend);
  if (!cfg) return;
  const label = document.getElementById(cfg.labelId);
  if (!label) return;

  // Update center percentage for gauges that show pct in donut center
  // (codex/claude always; deepseek only when max budget is set — pct is null otherwise)
  if (cfg.fiveHourPctId) {
    const pctEl = document.getElementById(cfg.fiveHourPctId);
    if (pctEl) pctEl.textContent = state.pct != null ? `${state.pct}` : '';
  }

  if (state.displayText != null) {
    label.textContent = state.displayText;
  } else if (cfg.formatLabel) {
    label.textContent = cfg.formatLabel(state);
  } else if (state.pct == null) {
    label.textContent = '—';
  } else {
    // If the backend has 5h/7d dual gauges, percentage goes in donut center,
    // external label shows only countdown. Otherwise show "X% in Xh".
    if (cfg.fiveHourPctId) {
      const timeStr = quotaTimeText(state.resetAt);
      label.textContent = timeStr || '';
    } else {
      const timeStr = quotaTimeText(state.resetAt);
      label.textContent = `${state.pct}%` + (timeStr ? ` in ${timeStr}` : '');
    }
  }
  const arc = document.getElementById(cfg.pieArcId);
  if (arc && state.pct != null) {
    const filled = (state.pct / 100) * cfg.pieC;
    arc.setAttribute('stroke-dasharray', `${filled} ${cfg.pieC}`);
    arc.setAttribute('stroke', quotaGaugeColor(backend, state.pct));
  } else if (arc) {
    arc.setAttribute('stroke-dasharray', `0 ${cfg.pieC}`);
  }
}

function updateSevenDayGauge(backend) {
  if (backend !== activeQuotaBackend) return;
  const state = quotaStateFor(backend);
  const cfg = quotaConfigFor(backend);
  if (!cfg?.sevenDayArcId) return;
  const arc = document.getElementById(cfg.sevenDayArcId);
  const label = document.getElementById(cfg.sevenDayLabelId);
  if (arc && state.sevenDay?.pct != null) {
    const filled = (state.sevenDay.pct / 100) * cfg.pieC;
    arc.setAttribute('stroke-dasharray', `${filled} ${cfg.pieC}`);
    arc.setAttribute('stroke', quotaGaugeColor(backend, state.sevenDay.pct));
  } else if (arc) {
    arc.setAttribute('stroke-dasharray', `0 ${cfg.pieC}`);
  }
  if (label) {
    label.textContent = state.sevenDay?.pct != null ? `${state.sevenDay.pct}` : '—';
  }
  // Update 7D suffix with days remaining
  const suffix = document.getElementById(cfg.sevenDaySuffixId);
  if (suffix) {
    if (state.sevenDay?.resetAt) {
      const diff = state.sevenDay.resetAt - Date.now();
      const days = Math.max(0, diff / (24 * 60 * 60 * 1000));
      suffix.textContent = `${days.toFixed(1)}D`;
    } else {
      suffix.textContent = '7D';
    }
  }
}

function clearQuotaRetry(state) {
  if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
  state.retryAttempt = 0;
}

function renderQuotaLoaded(backend, snapshot) {
  const state = quotaStateFor(backend);
  clearQuotaRetry(state);
  state.raw = snapshot.raw;
  state.pct = snapshot.pct;
  state.resetAt = snapshot.resetAt;
  state.displayText = snapshot.displayText ?? null;
  state.sevenDay = snapshot.sevenDay ?? null;

  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  scheduleGaugeTick(backend);

  setQuotaSnapshot(backend, {
    status: 'loaded',
    pct: snapshot.pct,
    resetAt: snapshot.resetAt,
    title: snapshot.title,
    displayText: snapshot.displayText ?? null,
    sevenDay: snapshot.sevenDay ?? null,
  });
  if (backend === activeQuotaBackend) setVisibleQuotaBackend(backend);
}

function showQuotaError(backend, text, options = {}) {
  const cfg = quotaConfigFor(backend);
  if (!cfg) return;
  const state = quotaStateFor(backend);
  if (options.clearRetry !== false) clearQuotaRetry(state);
  state.pct = null;
  state.resetAt = null;
  state.sevenDay = null;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }

  setQuotaSnapshot(backend, { status: 'error', text, authRequired: options.authRequired, errorCode: options.errorCode });

  if (backend === activeQuotaBackend) setVisibleQuotaBackend(backend);
}

function showTransientQuotaError(backend, text) {
  const state = quotaStateFor(backend);
  if (quotaSnapshots[backend]?.errorCode === 'keychain_interaction_required') {
    text = 'Claude usage is temporarily unavailable.';
    showQuotaError(backend, text, { clearRetry: false });
  }
  if (state.retryTimer) return;
  const delay = QUOTA_ERROR_RETRY_DELAYS[state.retryAttempt++];
  if (delay == null) {
    showQuotaError(backend, text, { clearRetry: false });
    state.retryTimer = setTimeout(async () => {
      state.retryTimer = null;
      await fetchQuotaForBackend(backend);
    }, QUOTA_ERROR_BACKGROUND_RETRY_DELAY);
    return;
  }
  state.retryTimer = setTimeout(async () => {
    state.retryTimer = null;
    await fetchQuotaForBackend(backend);
  }, delay);
}

function showRecoverableQuotaError(backend, text, options = {}) {
  const state = quotaStateFor(backend);
  showQuotaError(backend, text, { ...options, clearRetry: false });
  if (state.retryTimer) return;
  state.retryTimer = setTimeout(async () => {
    state.retryTimer = null;
    await fetchQuotaForBackend(backend);
  }, QUOTA_ERROR_BACKGROUND_RETRY_DELAY);
}

async function fetchQuotaForBackend(backend, explicitRefresh = false, turnId = null) {
  const provider = quotaStatusProviderKey(backend);
  let cfg = quotaConfigFor(provider);
  if (!cfg && !Object.keys(_providerMetadata).length) {
    await ensureQuotaMetadata();
    cfg = quotaConfigFor(provider);
  }
  if (!cfg) return null;
  const state = quotaStateFor(provider);
  const nativeQuota = gaugeTypeFor(provider) === 'antigravity';
  if (nativeQuota && !explicitRefresh) return null;
  // Turn samples must pass the freshness check after any outstanding poll.
  if (state.inFlight && explicitRefresh) {
    await state.requestDone;
    return fetchQuotaForBackend(provider, true, turnId);
  }
  if (state.inFlight) return state.raw == null ? null : { backend: provider, ...state };
  state.inFlight = true;
  let finishRequest;
  state.requestDone = new Promise(resolve => { finishRequest = resolve; });
  const label = backendDisplayName(provider);
  const authGeneration = state.authGeneration;
  try {
    // Turn-boundary samples ask the server for a recent reading; passive
    // polls reuse the snapshot it shares across browsers.
    const url = `/quota/provider/${encodeURIComponent(provider)}${explicitRefresh && !nativeQuota ? '?fresh=1' : ''}`;
    const options = nativeQuota ? { method: 'POST' } : {};
    if (nativeQuota && turnId != null) {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify({ turn_id: turnId });
    }
    const res = await fetch(url, options);
    if (nativeQuota && authGeneration !== state.authGeneration) return null;
    if (nativeQuota) {
      const sample = Number(res.headers.get('X-Squid-Quota-Sample'));
      if (Number.isSafeInteger(sample) && sample > 0) {
        if (sample <= (state.lastNativeSample ?? 0)) return null;
        state.lastNativeSample = sample;
      }
    }
    if (!res.ok) {
      if (nativeQuota && turnId != null && res.status === 409) return null;
      const isAuthFailure = [400, 401, 403].includes(res.status);
      if (isAuthFailure && _providerMetadata[provider]?.dedicated_login) {
        state.raw = null;
        state.pct = null;
        state.sevenDay = null;
        if (gaugeTypeFor(provider) === 'claude') {
          const data = await res.json().catch(() => null);
          const authRequired = data?.error === 'Provider is signed out';
          const usageRejected = data?.error === 'Claude login could not authorize usage';
          const message = authRequired ? `Sign in to ${label}`
            : (usageRejected ? 'Claude usage unavailable' : data?.error || 'Claude usage unavailable');
          showRecoverableQuotaError(provider, message, { authRequired, errorCode: data?.code });
        } else {
          showRecoverableQuotaError(provider, `${label} auth`);
        }
      } else if (nativeQuota) showQuotaError(provider, `${label} usage unavailable`);
      else if (isAuthFailure && gaugeTypeFor(provider) === 'codex') {
        showRecoverableQuotaError(provider, `${label} auth`);
      } else if (isAuthFailure) showQuotaError(provider, `${label} auth`);
      else showTransientQuotaError(provider, `${label} error`);
      return null;
    }
    const data = await res.json();
    if (nativeQuota && authGeneration !== state.authGeneration) return null;
    if (data.status === 'none') {
      clearQuotaRetry(state);
      return null;
    }
    if (!data.status) {
      showQuotaError(provider, `${label} n/a`);
      return null;
    }
    if (nativeQuota
        && (data.status !== 'ok' || !Number.isFinite(data.raw) || data.raw < 0 || data.raw > 100)) {
      showQuotaError(provider, `${label} invalid quota`);
      return null;
    }
    const resetAt = typeof data.reset_at === 'number'
      ? data.reset_at * 1000
      : (data.reset_at ? new Date(data.reset_at).getTime() : null);
    const snapshot = {
      raw: data.raw ?? null,
      pct: data.used_percent != null
        ? Math.max(0, Math.min(100, Math.round(data.used_percent)))
        : (isBalanceGauge(provider) && data.max_budget_pct != null
          ? Math.max(0, Math.min(100, Math.round(data.max_budget_pct)))
          : null),
      resetAt,
      title: data.title || '',
      displayText: isBalanceGauge(provider)
        ? (data.text ?? null)
        : (data.used_percent == null ? (data.text ?? null) : null),
      sevenDay: data.seven_day ? {
        pct: data.seven_day.used_percent == null ? null : Math.round(data.seven_day.used_percent),
        resetAt: data.seven_day.reset_at
          ? (typeof data.seven_day.reset_at === 'number'
            ? data.seven_day.reset_at * 1000
            : new Date(data.seven_day.reset_at).getTime())
          : null,
      } : null,
    };
    // Capture immediately before replacing the last successful reading. Fresh
    // agy requests are serialized, so overlapping completions cannot reuse one
    // stale baseline or attribute the same interval twice.
    let previousRaw = state.raw;
    if (gaugeTypeFor(provider) === 'antigravity') {
      // The displayed maximum may switch model group/window. Compare only
      // like-for-like readings within one reset period, and rebase decreases.
      const limiting = (data.buckets || []).reduce((max, bucket) =>
        !max || bucket.used_percent > max.used_percent ? bucket : max, null);
      const generation = res.headers.get('X-Squid-Quota-Profile-Generation');
      const bucketKey = limiting ? [limiting.group, limiting.window, limiting.reset_at] : [resetAt];
      const readingKey = JSON.stringify(generation == null ? bucketKey : [generation, ...bucketKey]);
      if (state.readingKey !== readingKey || snapshot.raw < previousRaw) previousRaw = null;
      state.readingKey = readingKey;
    }
    renderQuotaLoaded(provider, snapshot);
    // A stale reading is shown, but it cannot bound a turn's quota delta.
    if (data.stale && explicitRefresh) return null;
    return { backend: provider, ...state, previousRaw };
  } catch {
    if (nativeQuota && authGeneration !== state.authGeneration) return null;
    if (nativeQuota) showQuotaError(provider, `${label} usage unavailable`);
    else showTransientQuotaError(provider, `${label} error`);
    return null;
  } finally {
    state.inFlight = false;
    finishRequest();
  }
}

async function fetchQuota() {
  return fetchQuotaForBackend('anthropic');
}

function showClaudeWebMeterSetup() {
  document.getElementById('claude-meter-guide').hidden = true;
  document.getElementById('claude-web-meter-setup').hidden = false;
}

function openClaudeMeterGuide(provider, afterUnlock = false) {
  const popup = document.getElementById('quota-creds-popup');
  const guide = document.getElementById('claude-meter-guide');
  const message = document.getElementById('claude-meter-message');
  const action = document.getElementById('claude-meter-action');
  const retry = document.getElementById('claude-meter-retry');
  const snapshot = quotaSnapshotForProvider(provider);
  const keychainIssue = snapshot?.errorCode === 'keychain_interaction_required';

  document.getElementById('claude-web-meter-setup').hidden = true;
  document.getElementById('claude-meter-title').textContent = `${backendDisplayName(provider)} usage`;
  guide.hidden = false;
  popup.classList.add('open');
  action.hidden = true;
  action.onclick = null;
  retry.hidden = snapshot?.status === 'loaded';
  retry.disabled = false;

  async function refresh() {
    await quotaStateFor(provider).requestDone;
    await fetchQuotaForBackend(provider);
  }

  retry.onclick = async function retryMeter() {
    retry.disabled = true;
    message.textContent = 'Checking usage…';
    await refresh();
    if (popup.classList.contains('open') && !guide.hidden && retry.onclick === retryMeter) {
      openClaudeMeterGuide(provider, afterUnlock);
    }
  };

  if (snapshot?.status === 'loaded') {
    message.textContent = 'Usage is connected.';
  } else if (keychainIssue) {
    const hostHelp = 'On the Mac running Squid, unlock the login Keychain and approve access to the Claude Code credential if prompted. Then retry the meter.';
    message.textContent = afterUnlock
      ? `Squid still can’t read the Claude Code credential. ${hostHelp}`
      : `Squid can’t read the Claude Code credential from the Mac’s Keychain. ${hostHelp}`;
    if (!afterUnlock) {
      const retryHandler = retry.onclick;
      fetch('/config/creds/capabilities').then(res => res.ok ? res.json() : null).then(data => {
        if (!data?.keychain_unlock || retry.onclick !== retryHandler
            || !popup.classList.contains('open') || guide.hidden || retry.disabled) return;
        message.textContent = 'Squid can’t read the Claude Code credential from the Mac’s Keychain. Try unlocking it. Squid will check usage again afterward.';
        action.textContent = 'Unlock Keychain';
        action.hidden = false;
        action.onclick = () => {
          popup.classList.remove('open');
          openAuthPanel('keychain', async () => {
            await refresh();
            openClaudeMeterGuide(provider, true);
          }, { mode: 'unlock' });
        };
      }).catch(() => {});
    }
  } else if (snapshot?.authRequired) {
    message.textContent = 'Sign in to Claude Code for this provider to load usage.';
    action.textContent = 'Sign in to Claude Code';
    action.hidden = false;
    action.onclick = () => {
      popup.classList.remove('open');
      openAuthPanel('claudecode', async () => {
        await refresh();
        openClaudeMeterGuide(provider);
      }, { provider });
    };
  } else {
    message.textContent = snapshot?.text || 'Claude Code usage is unavailable. Retry the meter.';
  }
}

function initQuota() {
  const cfg = QUOTA_CONFIG.claude;
  quotaDisplay.style.setProperty('--quota-accent', agentThemeColor('anthropic'));
  setVisibleQuotaBackend('anthropic');
  quotaDisplay.innerHTML = `
    <span class="quota-7d-group">
      <svg id="quota-7d-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.sevenDayArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('anthropic')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.sevenDayLabelId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.sevenDaySuffixId}" class="quota-7d-suffix">7D</span>
    </span>
    <span style="display:inline-flex;align-items:center;gap:0.1rem">
      <svg id="quota-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.pieArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('anthropic')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.fiveHourPctId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.labelId}"></span>
    </span>`;

  const credsPopup = document.getElementById(cfg.credsPopupId);
  quotaDisplay.addEventListener('click', () => {
    if (gaugeTypeFor(activeQuotaBackend) !== 'claude') return;
    if (_providerMetadata[activeQuotaBackend]?.dedicated_login) {
      if (credsPopup.classList.contains('open') && !document.getElementById('claude-meter-guide').hidden) {
        credsPopup.classList.remove('open');
      } else {
        openClaudeMeterGuide(activeQuotaBackend);
      }
      return;
    }
    if (!document.getElementById('claude-meter-guide').hidden) {
      showClaudeWebMeterSetup();
      credsPopup.classList.add('open');
    } else {
      credsPopup.classList.toggle('open');
    }
  });
  document.addEventListener('click', (e) => {
    if (!quotaDisplay.contains(e.target) && !credsPopup.contains(e.target))
      credsPopup.classList.remove('open');
  });
  fetchQuota();
}

// ── Codex (ChatGPT) quota ──────────────────────────────────────────────────────

const codexQuotaDisplay = document.getElementById('codex-quota-display');

async function fetchCodexQuota() {
  if (!Object.keys(_providerMetadata).length) await ensureQuotaMetadata();
  const provider = Object.keys(_providerMetadata)
    .find(id => _providerMetadata[id]?.gauge?.type === 'codex') || 'openai';
  return fetchQuotaForBackend(provider);
}

function parseCursorQuota(data) {
  if (data.isUnlimited) return { raw: 0, pct: 0, resetAt: null, title: 'Cursor (unlimited)' };
  const plan = data?.individualUsage?.plan;
  if (!plan) return null;
  const raw = plan.totalPercentUsed ?? 0;
  const pct = Math.max(0, Math.min(100, Math.round(raw)));
  const resetAt = data.billingCycleEnd ? new Date(data.billingCycleEnd).getTime() : null;
  const title = data.autoModelSelectedDisplayMessage || 'Cursor usage';
  return { raw, pct, resetAt, title };
}


function initCodexQuota() {
  const cfg = QUOTA_CONFIG.codex;
  codexQuotaDisplay.style.setProperty('--quota-accent', agentThemeColor('codex'));
  codexQuotaDisplay.innerHTML = `
    <span class="quota-7d-group">
      <svg id="codex-7d-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.sevenDayArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('codex')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.sevenDayLabelId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.sevenDaySuffixId}" class="quota-7d-suffix">7D</span>
    </span>
    <span style="display:inline-flex;align-items:center;gap:0.1rem">
      <svg id="codex-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.pieArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('codex')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.fiveHourPctId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.labelId}"></span>
    </span>`;
  const credsPopup = document.getElementById(cfg.credsPopupId);
  codexQuotaDisplay.addEventListener('click', () => credsPopup.classList.toggle('open'));
  document.addEventListener('click', (e) => {
    if (!codexQuotaDisplay.contains(e.target) && !credsPopup.contains(e.target))
      credsPopup.classList.remove('open');
  });
  fetchCodexQuota();
}

function initBalanceQuota(gaugeType) {
  const cfg = QUOTA_CONFIG[gaugeType];
  const displayEl = document.getElementById(cfg.displayId);
  if (!displayEl) return;
  displayEl.style.setProperty('--quota-accent', agentThemeColor(gaugeType));
  displayEl.innerHTML = `
    <span style="display:inline-flex;align-items:center">
      <svg id="${gaugeType}-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.pieArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor(gaugeType)}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.fiveHourPctId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff"></text>
      </svg>
      <span id="${cfg.labelId}">—</span>
    </span>`;

  const popup = document.getElementById(cfg.credsPopupId);
  displayEl.addEventListener('click', () => {
    popup.dataset.gauge = gaugeType;
    popup.classList.toggle('open');
  });
}

function initBalanceMaxPopup() {
  const popup    = document.getElementById('balance-max-popup');
  const maxInput = document.getElementById('balance-max-input');
  const saveBtn  = document.getElementById('balance-max-save');
  const clearBtn = document.getElementById('balance-max-clear');
  const status   = document.getElementById('balance-max-status');
  if (!popup || !maxInput || !saveBtn) return;

  // One outside-click closer for the shared popup — any balance display counts
  // as inside, otherwise gauge A's closer would kill the popup opened by B.
  document.addEventListener('click', (e) => {
    const inTrigger = [...BALANCE_GAUGES].some(g =>
      document.getElementById(QUOTA_CONFIG[g].displayId)?.contains(e.target));
    if (!inTrigger && !popup.contains(e.target)) popup.classList.remove('open');
  });

  saveBtn.addEventListener('click', async () => {
    const val = parseFloat(maxInput.value);
    if (!val || val <= 0) { status.textContent = 'enter a positive amount'; return; }
    const res = await fetch(`/config/${popup.dataset.gauge}/max-budget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: val }),
    });
    if (res.ok) {
      status.textContent = 'saved ✓';
      if (activeQuotaBackend) fetchQuotaForBackend(activeQuotaBackend);
    } else {
      status.textContent = 'save failed';
    }
    setTimeout(() => { status.textContent = ''; }, 2000);
  });

  clearBtn?.addEventListener('click', async () => {
    const res = await fetch(`/config/${popup.dataset.gauge}/max-budget`, { method: 'DELETE' });
    maxInput.value = '';
    if (res.ok) {
      status.textContent = 'cleared';
      if (activeQuotaBackend) fetchQuotaForBackend(activeQuotaBackend);
    } else {
      status.textContent = 'clear failed';
    }
    setTimeout(() => { status.textContent = ''; }, 2000);
  });
}

function initCodexCreds() {
  const tokenInput = document.getElementById('codex-creds-token');
  const saveBtn    = document.getElementById('codex-creds-save');
  const status     = document.getElementById('codex-creds-status');

  saveBtn.addEventListener('click', async () => {
    const token = tokenInput.value.trim();
    if (!token) { status.textContent = 'token required'; return; }
    try {
      const res = await fetch('/config/creds/codex', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, account_id: document.getElementById('codex-creds-account').value.trim() }),
      });
      if (res.ok) {
        status.textContent = 'saved ✓';
        tokenInput.value = '';
        const usage = await refreshQuotaAfterCredentialSave('codex');
        status.textContent = usage ? 'saved ✓ · usage connected' : 'saved · usage unavailable; check token and workspace';
      } else {
        status.textContent = 'failed';
      }
    } catch { status.textContent = 'error'; }
    setTimeout(() => { status.textContent = ''; }, 3000);
  });
}

function initCreds() {
  const orgInput   = document.getElementById('creds-org');
  const keyInput   = document.getElementById('creds-key');
  const saveBtn    = document.getElementById('creds-save');
  const status     = document.getElementById('creds-status');
  const autoBtn    = document.getElementById('creds-auto');
  const autoStatus = document.getElementById('creds-auto-status');

  const profile = document.getElementById('creds-profile');
  const review = document.getElementById('creds-review');
  const confirm = document.getElementById('creds-confirm');
  let confirmation;
  let busy = false;

  function updateButtons() {
    autoBtn.disabled = busy || !profile.value;
    saveBtn.disabled = busy;
    confirm.disabled = busy || !confirmation;
  }

  function clearReview() {
    confirmation = undefined;
    review.hidden = true;
    updateButtons();
  }

  for (const input of [profile, orgInput, keyInput]) input.addEventListener('input', clearReview);

  fetch('/config/creds/profiles').then(async res => {
    if (!res.ok) throw new Error();
    for (const item of await res.json()) profile.add(new Option(item.label, item.id));
    profile.disabled = false;
  }).catch(() => {
    autoStatus.textContent = 'Use “Set up from this browser” below for this connection or host.';
    document.getElementById('claude-remote-guide').open = true;
  });

  async function post(path, body) {
    const res = await fetch(`/config/creds${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Claude meter setup failed.');
    return data;
  }

  async function preview(path, body, message, inputs) {
    busy = true;
    clearReview();
    status.textContent = '';
    message.textContent = 'Verifying Claude account…';
    inputs.forEach(input => { input.disabled = true; });
    try {
      const data = await post(path, body);
      const organization = data.organization === data.claude_org_id
        ? data.organization : `${data.organization} (${data.claude_org_id})`;
      document.getElementById('creds-identity').textContent = `${data.email} · ${organization}`;
      document.getElementById('creds-account-change').textContent = data.account_changed
        ? `This will replace the saved meter for ${data.previous_email || 'an unverified account'} · ${data.previous_org}.`
        : '';
      confirmation = data.confirmation;
      review.hidden = false;
      message.textContent = '';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      inputs.forEach(input => { input.disabled = false; });
      busy = false;
      updateButtons();
    }
  }

  autoBtn.addEventListener('click', () => preview('/auto', { profile: profile.value }, autoStatus, [profile]));
  saveBtn.addEventListener('click', () => {
    const claude_org_id = orgInput.value.trim();
    const claude_session_key = keyInput.value.trim();
    if (!claude_org_id || !claude_session_key) {
      status.textContent = 'Both fields are required.';
      return;
    }
    preview('/preview', { claude_org_id, claude_session_key }, status, [orgInput, keyInput]);
  });
  confirm.addEventListener('click', async () => {
    busy = true;
    updateButtons();
    try {
      await post('/confirm', { confirmation });
      keyInput.value = '';
      clearReview();
      const usage = await refreshQuotaAfterCredentialSave('claude');
      status.textContent = usage ? 'Saved · usage connected' : 'Saved · usage unavailable';
    } catch (error) {
      clearReview();
      status.textContent = error.message;
    } finally {
      busy = false;
      updateButtons();
    }
  });
}

// ── Cursor quota ──────────────────────────────────────────────────────────────

const cursorQuotaDisplay = document.getElementById('cursor-quota-display');

async function fetchCursorQuota() {
  return fetchQuotaForBackend('cursor');
}

function initCursorQuota() {
  const cfg = QUOTA_CONFIG.cursor;
  cursorQuotaDisplay.style.setProperty('--quota-accent', agentThemeColor('cursor'));
  cursorQuotaDisplay.innerHTML = `
    <span style="display:inline-flex;align-items:center">
      <svg id="cursor-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.pieArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('cursor')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.fiveHourPctId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.labelId}"></span>
    </span>`;

  const credsPopup = document.getElementById(cfg.credsPopupId);
  cursorQuotaDisplay.addEventListener('click', () => credsPopup.classList.toggle('open'));
  document.addEventListener('click', (e) => {
    if (!cursorQuotaDisplay.contains(e.target) && !credsPopup.contains(e.target))
      credsPopup.classList.remove('open');
  });
  fetchCursorQuota();
}

function initAntigravityQuota() {
  const cfg = QUOTA_CONFIG.antigravity;
  const display = document.getElementById('antigravity-quota-display');
  display.style.setProperty('--quota-accent', agentThemeColor('antigravity'));
  display.innerHTML = `
    <span style="display:inline-flex;align-items:center">
      <svg id="antigravity-pie" width="18" height="18" viewBox="0 0 18 18" style="flex-shrink:0">
        <circle cx="9" cy="9" r="6" fill="none" stroke="#2a2a3c" stroke-width="4"/>
        <circle id="${cfg.pieArcId}" cx="9" cy="9" r="6" fill="none" stroke="${agentThemeColor('antigravity')}"
                stroke-width="4" stroke-dasharray="0 ${cfg.pieC}" stroke-linecap="round"
                transform="rotate(-90 9 9)"/>
        <text id="${cfg.fiveHourPctId}" class="quota-pie-text" x="9" y="9" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#fff">—</text>
      </svg>
      <span id="${cfg.labelId}"></span>
    </span>`;

  display.addEventListener('click', () => {
    if (activeQuotaBackend && gaugeTypeFor(activeQuotaBackend) === 'antigravity') {
      fetchQuotaForBackend(activeQuotaBackend, true);
    }
  });
}

// ── Static (text-only) gauge ───────────────────────────────────────────────────


// ── usage stats panel ─────────────────────────────────────────────────────────

let statsPeriod = 'turn';
let statsBreakdown = '';
// anchor: null means "now"; otherwise an ISO timestamp the days/hours window ends at.
let statsFilters = { days: -3, agents: [], topics: [], adhoc: 'all', status: [], flow: 'all', anchor: null };
const STATS_STATUS_LABELS = { done: 'Complete', error: 'Error', cancelled: 'Cancelled', shell: 'Shell' };
// statsFilters.days doubles as an hours flag: negative values mean
// "-days" hours (e.g. -3 = 3h). Only the 'turn' grain offers sub-day ranges,
// since coarser grains bucket by hour/day/week and hours would be meaningless there.
const STATS_DAY_OPTIONS_DEFAULT = [
  { value: 1, label: '1d' },
  { value: 3, label: '3d' },
  { value: 7, label: '7d' },
  { value: 14, label: '14d' },
  { value: 28, label: '28d' },
  { value: 90, label: '90d' },
  { value: 0, label: 'All Time' },
];
// Capped at 7d: per-turn points are dense enough that longer ranges are mostly noise.
const STATS_DAY_OPTIONS_TURN = [
  { value: -1, label: '1h' },
  { value: -3, label: '3h' },
  { value: -6, label: '6h' },
  { value: -12, label: '12h' },
  { value: 1, label: '1d' },
  { value: 3, label: '3d' },
  { value: 7, label: '7d' },
];
// Floored at 14d: fewer than two weekly buckets makes week-over-week comparison meaningless.
const STATS_DAY_OPTIONS_WEEKLY = STATS_DAY_OPTIONS_DEFAULT.filter(o => o.value === 0 || o.value >= 14);

function _statsDayOptionsFor(period) {
  if (period === 'turn') return STATS_DAY_OPTIONS_TURN;
  if (period === 'weekly') return STATS_DAY_OPTIONS_WEEKLY;
  return STATS_DAY_OPTIONS_DEFAULT;
}

function _syncStatsDayOptions(period) {
  const options = _statsDayOptionsFor(period);
  const select = document.getElementById('sf-days');
  const valid = new Set(options.map(o => o.value));
  if (!valid.has(statsFilters.days)) {
    statsFilters.days = period === 'turn' ? 7 : (period === 'weekly' ? 14 : 1);
  }
  select.innerHTML = options.map(o => `<option value="${o.value}">${o.label}</option>`).join('');
  select.value = String(statsFilters.days);
}
let statsChartY1 = 'tokens_in';
let statsChartAggY1 = 'sum';
// Additional chart series beyond the primary (Y1) one — each entry is
// { metric, agg, axis } where axis is 'y1' (shares Y1's scale) or 'y2' (its
// own right-hand scale). Unlike Y1, the same metric can appear more than
// once here (e.g. P50 and P95 of the same measure).
let statsChartExtra = [{ metric: 'cache_hit_rate', agg: 'avg', axis: 'y2' }];
// Null when no popover is open; otherwise the zero-based chart series index.
// Index 0 is persisted as measure.primary for backward compatibility, but the
// UI treats it like any other series chip.
let statsChartEditIndex = null;
let statsChartInstance = null;
let _lastStatsRows = null;
let _statsPage = 0;
const _STATS_PAGE_SIZE = 10;
// One-shot: the msg_id to highlight+scroll to on the next render, set when
// navigating in from a message's footer stats link. Cleared once applied —
// not "the top row" in general, since concurrent topics can put a later-
// finishing turn after it within the same window.
let _statsHighlightMsgId = null;

function _applyStatsHighlight() {
  if (_statsHighlightMsgId == null) return;
  const target = _statsHighlightMsgId;
  _statsHighlightMsgId = null;
  const row = [...statsContent.querySelectorAll('tbody tr[data-msg-ids]')].find(tr =>
    String(tr.dataset.msgIds || '').split(',').map(id => parseInt(id, 10)).includes(target)
  );
  if (!row) return;
  row.classList.add('stats-row-highlight');
  row.scrollIntoView({ block: 'center' });
}
const DEFAULT_STATS_MEASURES = ['turns', 'avg_tokens_turn', 'cache_hit_rate', 'cache_read', 'cache_write', 'duration', 'new_input', 'sessions', 'tokens_in', 'tokens_out', 'tokens_total'];
// How many measure columns the By Turn table's mobile CSS can squeeze to
// 100% width and keep readable. Independent of DEFAULT_STATS_MEASURES,
// which is how many measures are *pre-selected*, not how many fit compact.
const _STATS_TURN_TABLE_COMPACT_LIMIT = 4;
// Duration is available in aggregate views too, but stays out of the base
// default to keep the initial table compact. It is auto-added in By Turn.
const _statsMeasures = new Set(DEFAULT_STATS_MEASURES);
let _statsDurationAutoAddedForTurn = false;
const _STATS_BREAKDOWN_SERIES_BUDGET = 4;
const _STATS_BREAKDOWN_VISIBLE_SERIES_LIMIT = 8;
let _statsPresets = [];
let _activeStatsPresetId = null;
let _statsPresetsLoaded = false;
let _statsBreakdownColumnSort = { mode: 'name', dir: 'asc' };
const STATS_SERIES_COLORS = [
  'rgba(100,160,255,1)',
  'rgba(80,200,120,1)',
  'rgba(255,160,80,1)',
  'rgba(200,100,200,1)',
  'rgba(200,200,60,1)',
  'rgba(120,200,220,1)',
];

function _rerenderStats() {
  if (!_lastStatsRows) return;
  if (statsPeriod === 'turn') { renderTurnStats(_lastStatsRows); _renderChart(_lastStatsRows); }
  else if (statsBreakdown) { renderAgentBreakdownStats(_lastStatsRows); _renderBreakdownChart(_lastStatsRows); }
  else { renderTimeStats(_lastStatsRows); _renderChart(_lastStatsRows); }
}

function _statsPageSlice(rows) {
  const start = _statsPage * _STATS_PAGE_SIZE;
  return rows.slice(start, start + _STATS_PAGE_SIZE);
}

function _statsAppendPager(totalRows) {
  const totalPages = Math.ceil(totalRows / _STATS_PAGE_SIZE);
  if (totalPages <= 1) return;
  const div = document.createElement('div');
  div.className = 'stats-pager';
  div.innerHTML = `<button class="stats-pager-btn" id="sp-prev" type="button" ${_statsPage === 0 ? 'disabled' : ''}>‹ Prev</button>
    <span class="stats-pager-info">${_statsPage + 1} / ${totalPages}</span>
    <button class="stats-pager-btn" id="sp-next" type="button" ${_statsPage >= totalPages - 1 ? 'disabled' : ''}>Next ›</button>`;
  statsContent.appendChild(div);
  div.querySelector('#sp-prev')?.addEventListener('click', () => { _statsPage--; _rerenderStats(); });
  div.querySelector('#sp-next')?.addEventListener('click', () => { _statsPage++; _rerenderStats(); });
}

function _setStatsTable(html) {
  statsContent.innerHTML = `<div class="stats-table-scroll">${html}</div>`;
}

const CTX_POPUP_LAYER_CLASSES = ['stats-turn-popup', 'page-context-popup', 'modal-context-popup'];
const CTX_POPUP_MODAL_SCOPE = '#msg-modal, #memory-modal, #topic-delete-modal, #agent-session-modal, #preset-name-modal, #file-modal';

function _setCtxPopupLayer(popup, layerClass) {
  popup.classList.remove(...CTX_POPUP_LAYER_CLASSES);
  popup.classList.add(layerClass);
}

function _closeCtxPopup(popup = document.getElementById('ctx-popup')) {
  if (!popup) return;
  popup.classList.remove('open');
  popup._forSpanEl = null;
}

function _positionCtxPopupNearAnchor(popup, anchorEl) {
  const margin = 6;
  const app = document.getElementById('app');
  const appRect = app.getBoundingClientRect();
  const anchorRect = anchorEl.getBoundingClientRect();
  const topbarRect = document.getElementById('topbar')?.getBoundingClientRect();
  const inModal = !!anchorEl.closest(CTX_POPUP_MODAL_SCOPE);
  const minTop = inModal ? Math.max(appRect.top + margin, margin) : Math.max(appRect.top + margin, (topbarRect?.bottom || 0) + margin);
  const maxBottom = Math.min(window.innerHeight - margin, appRect.bottom - margin);
  const minLeft = appRect.left + margin;
  const maxRight = appRect.right - margin;

  popup.style.bottom = '';
  popup.style.right = '';
  popup.style.maxHeight = `${Math.max(120, maxBottom - minTop)}px`;

  const popupRect = popup.getBoundingClientRect();
  let top = anchorRect.top - popupRect.height - margin;
  if (top < minTop) top = anchorRect.bottom + margin;
  top = Math.max(minTop, Math.min(top, maxBottom - popupRect.height));

  let left = anchorRect.right - popupRect.width;
  left = Math.max(minLeft, Math.min(left, maxRight - popupRect.width));

  popup.style.top = `${top - appRect.top}px`;
  popup.style.left = `${left - appRect.left}px`;
}

function _positionStatsTurnsPopup(popup, anchorEl) {
  const margin = 6;
  const statsRect = document.getElementById('view-stats').getBoundingClientRect();
  const appRect = document.getElementById('app').getBoundingClientRect();
  const anchorRect = anchorEl.getBoundingClientRect();
  const availableHeight = Math.max(120, statsRect.height - margin * 2);
  const readableMaxHeight = Math.round(window.innerHeight * 0.55);
  popup.style.maxHeight = `${Math.max(120, Math.min(availableHeight, readableMaxHeight))}px`;
  popup.style.bottom = '';
  popup.style.right = '';

  const popupRect = popup.getBoundingClientRect();
  const minTop = statsRect.top + margin;
  const maxTop = statsRect.bottom - popupRect.height - margin;
  let top = anchorRect.top - popupRect.height - margin;
  if (top < minTop) top = Math.min(anchorRect.bottom + margin, maxTop);
  top = Math.max(minTop, Math.min(top, maxTop));

  const minLeft = statsRect.left + margin;
  const maxLeft = statsRect.right - popupRect.width - margin;
  const left = Math.max(minLeft, Math.min(anchorRect.right - popupRect.width, maxLeft));

  popup.style.top = `${top - appRect.top}px`;
  popup.style.left = `${left - appRect.left}px`;
}

function showStatsTurnsPopup(anchorEl, ids) {
  if (!ids.length) return;
  if (ids.length === 1) {
    openMsgModal(ids[0]);
    return;
  }

  let popup = document.getElementById('stats-turn-popup');
  if (!popup) {
    popup = document.createElement('div');
    popup.id = 'stats-turn-popup';
    document.getElementById('app').appendChild(popup);
  }
  if (popup._forStatsTurnsEl === anchorEl && popup.classList.contains('open')) {
    popup.classList.remove('open');
    popup._forStatsTurnsEl = null;
    return;
  }
  popup._forSpanEl = null;
  popup._forStatsTurnsEl = anchorEl;
  _setCtxPopupLayer(popup, 'stats-turn-popup');
  popup.innerHTML = `<div class="ctx-popup-row"><span class="ctx-popup-key">turns</span></div>` +
    ids.map(id => `<div class="ctx-popup-pin" data-turn-id="${id}">
      <span class="ctx-popup-tag">#${id}</span>
      <span class="ctx-popup-preview" id="stats-turn-preview-${id}">loading…</span>
      <button type="button" class="ctx-popup-jump-btn" data-jump-msg-id="${id}" title="/jump ${id}">/jump</button>
    </div>`).join('');
  popup.classList.add('open');

  popup.querySelectorAll('.ctx-popup-jump-btn[data-jump-msg-id]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      jumpToMessage(parseInt(btn.dataset.jumpMsgId, 10));
    });
  });

  popup.querySelectorAll('.ctx-popup-pin[data-turn-id]').forEach(row => {
    row.addEventListener('click', () => {
      openMsgModal(parseInt(row.dataset.turnId, 10));
    });
  });
  fetch(`/chat/previews?ids=${encodeURIComponent(ids.join(','))}`)
    .then(r => r.ok ? r.json() : Promise.reject())
    .then(payload => {
      const previews = new Map((payload.items || []).map(item => [Number(item.id), item.preview || '(empty)']));
      ids.forEach(id => {
        const el = document.getElementById(`stats-turn-preview-${id}`);
        if (el) el.textContent = (previews.get(id) || '(missing)').slice(0, 80);
      });
    })
    .catch(() => {
      ids.forEach(id => {
        const el = document.getElementById(`stats-turn-preview-${id}`);
        if (el) el.textContent = 'failed to load';
      });
    });

  _positionStatsTurnsPopup(popup, anchorEl);
}

const CHART_METRICS = {
  turns:          { label: 'Turns',          fn: r => (r.total_turns || 0),      color: 'rgba(100,160,255,1)',  fill: 'rgba(100,160,255,0.08)' },
  cost:           { label: 'Cost ($)',       fn: r => (r.cost_usd || 0),         color: 'rgba(255,160,80,1)',   fill: 'rgba(255,160,80,0.08)'  },
  tokens_in:      { label: 'Tokens In',      fn: r => _statsInputTokens(r),      color: 'rgba(80,200,120,1)',   fill: 'rgba(80,200,120,0.08)'  },
  tokens_out:     { label: 'Tokens Out',     fn: r => (r.output_tokens || 0),    color: 'rgba(200,100,200,1)',  fill: 'rgba(200,100,200,0.08)' },
  tokens_total:   { label: 'Total Tokens',   fn: r => _statsInputTokens(r) + (r.output_tokens || 0), color: 'rgba(120,210,180,1)', fill: 'rgba(120,210,180,0.08)' },
  sessions:       { label: 'Sessions',       fn: r => (r.sessions || 0),         color: 'rgba(200,200,60,1)',   fill: 'rgba(200,200,60,0.08)'  },
  quota:          { label: 'Quota Delta',    fn: r => (r.quota_delta || 0),      color: 'rgba(120,200,220,1)',  fill: 'rgba(120,200,220,0.08)' },
  duration:       { label: 'Duration (s)',   fn: r => (r.duration_ms || 0) / 1000, color: 'rgba(255,120,120,1)', fill: 'rgba(255,120,120,0.08)' },
  cache_read:     { label: 'Cache Read',     fn: r => _splitInputTokens(r).cacheRead,  color: 'rgba(90,180,255,1)',   fill: 'rgba(90,180,255,0.08)'  },
  cache_write:    { label: 'Cache Write',    fn: r => _splitInputTokens(r).cacheWrite, color: 'rgba(180,140,255,1)',  fill: 'rgba(180,140,255,0.08)' },
  cancelled_turns:{ label: 'Cancelled',      fn: r => (r.cancelled_turns || 0), color: 'rgba(190,150,90,1)', fill: 'rgba(190,150,90,0.08)' },
  new_input:      { label: 'New Input',      fn: r => _splitInputTokens(r).newInput,   color: 'rgba(80,200,120,1)',   fill: 'rgba(80,200,120,0.08)'  },
  error_turns:    { label: 'Errors',         fn: r => (r.error_turns || 0),     color: 'rgba(255,100,100,1)',  fill: 'rgba(255,100,100,0.08)' },
  marked_bad:     { label: 'Bad Responses',  fn: r => (r.marked_bad || 0),      color: 'rgba(220,80,110,1)',   fill: 'rgba(220,80,110,0.08)' },
  cache_hit_rate: { label: 'Cache Hit %',    fn: r => (_cacheHitRate(r) || 0),   color: 'rgba(230,200,80,1)',   fill: 'rgba(230,200,80,0.08)'  },
  avg_tokens_turn:{ label: 'Avg Tokens/Turn',fn: r => (_avgTokensPerTurn(r) || 0), color: 'rgba(150,150,255,1)', fill: 'rgba(150,150,255,0.08)' },
};

const STATS_AGG_LABELS = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', p50: 'P50', p75: 'P75', p95: 'P95' };
const STATS_METRIC_AGGS = {
  turns: ['sum'],
  sessions: ['sum'],
  cost: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  tokens_in: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  tokens_out: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  tokens_total: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  quota: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  duration: ['avg', 'sum', 'min', 'max', 'p50', 'p75', 'p95'],
  cache_read: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  cache_write: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  cancelled_turns: ['sum'],
  new_input: ['sum', 'avg', 'min', 'max', 'p50', 'p75', 'p95'],
  error_turns: ['sum'],
  marked_bad: ['sum'],
  // Ratios/derived-per-bucket values — there's nothing to vary the aggregation over.
  cache_hit_rate: ['avg'],
  avg_tokens_turn: ['sum'],
};

function _statsMeasureSelected(measure) {
  return _statsMeasures.has(measure);
}

function _formatCost(value) {
  return `$${(value || 0).toFixed(4)}`;
}

function _formatQuotaDelta(value) {
  return value != null ? `${value >= 0 ? '+' : ''}${value.toFixed(1)} pp` : '—';
}

// Same categorization the per-message tooltip uses (see addStats()): Claude-style
// backends report a tiny uncacheable "input_tokens" residual plus cache_write/
// cache_read, so input < cache_read+cache_write signals a split; Codex-style
// backends report input_tokens as the full total with cache_read as a subset
// already inside it. Single source of truth so "Tokens In" and the separate
// Cache Read/Cache Write/New Input measures always add up to the same total.
function _splitInputTokens(row) {
  const raw = row.input_tokens || 0;
  const cacheRead = row.cache_read_tokens || 0;
  const cacheWrite = row.cache_write_tokens || 0;
  const isSplit = (cacheRead + cacheWrite) > 0 && raw < (cacheRead + cacheWrite);
  const newInput = isSplit ? raw + cacheWrite : Math.max(0, raw - cacheRead);
  return { isSplit, newInput, cacheRead, cacheWrite, total: newInput + cacheRead };
}

// A token field is "known" only when the backend actually reported a finite
// number. Absent/null fields mean "we don't know how many tokens were used" —
// not "zero tokens" — so callers render "—" instead of a misleading 0.
function _tokenFieldKnown(row, key) {
  return typeof row[key] === 'number' && Number.isFinite(row[key]);
}
function _tokenInputKnown(row) {
  return _tokenFieldKnown(row, 'input_tokens')
    || _tokenFieldKnown(row, 'cache_read_tokens')
    || _tokenFieldKnown(row, 'cache_write_tokens');
}
function _tokenOutputKnown(row) {
  return _tokenFieldKnown(row, 'output_tokens');
}
function _fmtToken(n, known) {
  return known ? fmtNum(n) : '—';
}

function _statsInputTokens(row) {
  return _splitInputTokens(row).total;
}

function _cacheHitRate(row) {
  const { cacheRead, newInput } = _splitInputTokens(row);
  const total = cacheRead + newInput;
  return total > 0 ? (cacheRead / total) * 100 : null;
}

function _avgTokensPerTurn(row) {
  const turns = row.total_turns || 0;
  if (!turns) return null;
  if (!_tokenInputKnown(row) && !_tokenOutputKnown(row)) return null;
  return (_statsInputTokens(row) + (row.output_tokens || 0)) / turns;
}

function _statsMetricValue(row, metric) {
  if (metric === 'turns') return row.total_turns || 0;
  if (metric === 'cost') return row.cost_usd || 0;
  if (metric === 'tokens_in') return _statsInputTokens(row);
  if (metric === 'tokens_out') return row.output_tokens || 0;
  if (metric === 'tokens_total') return _statsInputTokens(row) + (row.output_tokens || 0);
  if (metric === 'sessions') return row.sessions || 0;
  if (metric === 'quota') return row.quota_delta || 0;
  if (metric === 'duration') return (row.duration_ms || 0) / 1000;
  if (metric === 'cache_read') return _splitInputTokens(row).cacheRead;
  if (metric === 'cache_write') return _splitInputTokens(row).cacheWrite;
  if (metric === 'cancelled_turns') return row.cancelled_turns || 0;
  if (metric === 'new_input') return _splitInputTokens(row).newInput;
  if (metric === 'error_turns') return row.error_turns || 0;
  if (metric === 'marked_bad') return row.marked_bad || 0;
  if (metric === 'cache_hit_rate') return _cacheHitRate(row);
  if (metric === 'avg_tokens_turn') return _avgTokensPerTurn(row);
  return row.total_turns || 0;
}

function _formatStatsMetricValue(value, metric) {
  if (metric === 'cost') return _formatCost(value);
  if (metric === 'quota') return _formatQuotaDelta(value);
  if (metric === 'duration') return `${(value || 0).toFixed(1)}s`;
  if (metric === 'cache_hit_rate') return value == null ? '—' : `${value.toFixed(1)}%`;
  return fmtNum(value || 0);
}

function _statsTurnMessageIds(row) {
  const raw = row?.message_ids ?? row?.msg_ids ?? row?.msg_id ?? '';
  if (Array.isArray(raw)) return raw.map(id => parseInt(id, 10)).filter(Number.isFinite);
  if (typeof raw === 'number') return Number.isFinite(raw) ? [raw] : [];
  return String(raw || '')
    .split(',')
    .map(id => parseInt(id, 10))
    .filter(Number.isFinite);
}

function _statsTurnsCell(row) {
  const count = row.total_turns || 0;
  if (!count) return '—';
  const ids = _statsTurnMessageIds(row);
  if (!ids.length) return fmtNum(count);
  return `<button type="button" class="stats-turn-link" data-turn-ids="${escapeHtml(ids.join(','))}">${fmtNum(count)}</button>`;
}

function _defaultStatsAgg(metric) {
  return (STATS_METRIC_AGGS[metric] || ['sum'])[0];
}

function _normalizeStatsAgg(metric, agg) {
  const allowed = STATS_METRIC_AGGS[metric] || ['sum'];
  return allowed.includes(agg) ? agg : _defaultStatsAgg(metric);
}

function _syncStatsAggSelect(select, metric, agg) {
  if (!select) return;
  const allowed = STATS_METRIC_AGGS[metric] || ['sum'];
  const value = _normalizeStatsAgg(metric, agg);
  if (statsPeriod === 'turn') {
    select.innerHTML = `<option value="${value}">RAW</option>`;
    select.value = value;
    return;
  }
  select.innerHTML = allowed.map(key => `<option value="${key}">${STATS_AGG_LABELS[key]}</option>`).join('');
  select.value = value;
}

function _statsChartSeries() {
  return [{ metric: statsChartY1, agg: statsChartAggY1, axis: 'y1' }, ...statsChartExtra];
}

function _setStatsChartSeries(series) {
  const seen = new Set();
  const normalized = (series || [])
    .map((entry, i) => {
      const metric = entry?.metric && CHART_METRICS[entry.metric] ? entry.metric : 'turns';
      return {
        metric,
        agg: _normalizeStatsAgg(metric, entry?.agg || _defaultStatsAgg(metric)),
        axis: i === 0 ? 'y1' : (entry?.axis === 'y2' ? 'y2' : 'y1'),
      };
    })
    .filter(entry => {
      const key = `${entry.metric}:${entry.agg}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (!normalized.length) normalized.push({ metric: 'turns', agg: 'sum', axis: 'y1' });
  statsChartY1 = normalized[0].metric;
  statsChartAggY1 = normalized[0].agg;
  statsChartExtra = normalized.slice(1);
}

function _statsChartEntry(index) {
  if (index === 0) return { metric: statsChartY1, agg: statsChartAggY1, axis: 'y1' };
  const entry = statsChartExtra[index - 1];
  return entry ? { ...entry } : null;
}

function _updateStatsChartEntry(index, patch) {
  const entry = { ..._statsChartEntry(index), ...patch };
  if (!entry.metric) return;
  entry.agg = _normalizeStatsAgg(entry.metric, entry.agg || _defaultStatsAgg(entry.metric));
  entry.axis = index === 0 ? 'y1' : (entry.axis === 'y2' ? 'y2' : 'y1');
  if (index === 0) {
    statsChartY1 = entry.metric;
    statsChartAggY1 = entry.agg;
  } else if (statsChartExtra[index - 1]) {
    statsChartExtra[index - 1] = entry;
  }
  _setStatsChartSeries(_statsChartSeries());
}

function _removeStatsChartEntry(index) {
  const series = _statsChartSeries();
  if (series.length <= 1) return;
  series.splice(index, 1);
  _setStatsChartSeries(series);
  if (statsChartEditIndex === index) statsChartEditIndex = null;
  else if (statsChartEditIndex != null && statsChartEditIndex > index) statsChartEditIndex--;
}

function _statsChartAggField(metric, agg) {
  return `chart_${metric}_${agg}`;
}

function _statsChartSeriesValue(row, metric, agg) {
  // Raw per-turn rows have no chart_<metric>_<agg> field (nothing was grouped
  // to aggregate) — always use the row's own value rather than a stale/absent
  // aggregate, regardless of whatever agg was last selected in another view.
  if (statsPeriod === 'turn') return _statsMetricValue(row, metric);
  const field = _statsChartAggField(metric, agg);
  if (Object.prototype.hasOwnProperty.call(row, field) && row[field] != null) return row[field];
  if (metric === 'duration' && agg === 'avg' && row.duration_ms != null) return row.duration_ms / 1000;
  if (agg === 'sum') return _statsMetricValue(row, metric);
  const value = row[_statsChartAggField(metric, agg)];
  return value == null ? 0 : value;
}

function _statsChartSeriesLabel(metric, agg) {
  const m = CHART_METRICS[metric] || CHART_METRICS.turns;
  const aggLabel = statsPeriod === 'turn' ? 'RAW' : (STATS_AGG_LABELS[agg] || agg.toUpperCase());
  return `${aggLabel} ${m.label}`;
}

function _statsMeasureState(metric, agg) {
  return { metric, agg: _normalizeStatsAgg(metric, agg) };
}

function _parseStatsMeasureState(value, fallbackMetric = 'turns') {
  if (typeof value === 'string') return { metric: value || fallbackMetric, agg: _defaultStatsAgg(value || fallbackMetric) };
  const metric = value?.metric || fallbackMetric;
  return { metric, agg: _normalizeStatsAgg(metric, value?.agg || _defaultStatsAgg(metric)) };
}

function _syncStatsChartAggControls() {
  _setStatsChartSeries(_statsChartSeries());
  _renderStatsChartExtraRows();
}

function _statsChartAxisLabel(axis) {
  return axis === 'y2' ? 'R' : 'L';
}

const STATS_ICON_LEFT = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const STATS_ICON_RIGHT = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function _statsBreakdownAxisLabel(label, sortMode) {
  const ariaLabel = sortMode === 'total' ? 'Sort breakdown columns by total' : 'Sort breakdown columns by name';
  const leftActive = _statsBreakdownColumnSort.mode === sortMode && _statsBreakdownColumnSort.dir === 'asc';
  const rightActive = _statsBreakdownColumnSort.mode === sortMode && _statsBreakdownColumnSort.dir === 'desc';
  return `<span class="stats-breakdown-axis-label">
    <span>${escapeHtml(label)}</span>
    <span class="stats-breakdown-sort">
      <button class="stats-breakdown-sort-btn${leftActive ? ' active' : ''}" type="button" data-stats-column-sort="${sortMode}" data-stats-column-dir="asc" title="${escapeHtml(ariaLabel)}" aria-label="${escapeHtml(ariaLabel)}">${STATS_ICON_LEFT}</button>
      <button class="stats-breakdown-sort-btn${rightActive ? ' active' : ''}" type="button" data-stats-column-sort="${sortMode}" data-stats-column-dir="desc" title="${escapeHtml(ariaLabel)}" aria-label="${escapeHtml(ariaLabel)}">${STATS_ICON_RIGHT}</button>
    </span>
  </span>`;
}

function _bindStatsBreakdownSort() {
  statsContent.querySelectorAll('[data-stats-column-sort]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      _statsBreakdownColumnSort = {
        mode: btn.dataset.statsColumnSort || 'name',
        dir: btn.dataset.statsColumnDir || 'asc',
      };
      _rerenderStats();
    });
  });
}

const STATS_TABLE_MEASURES = [
  { key: 'turns', label: 'Turns', row: r => _statsTurnsCell(r), total: t => t.turns || '—' },
  {
    key: 'avg_tokens_turn', label: 'Avg Tokens/Turn',
    row: r => { const v = _avgTokensPerTurn(r); return v != null ? fmtNum(v) : '—'; },
    total: t => (t.turns && (t.tokens_in_known || t.tokens_out_known)) ? fmtNum((t.tokens_in + t.tokens_out) / t.turns) : '—',
  },
  {
    key: 'cache_hit_rate', label: 'Cache Hit %', title: 'Cache reads as a share of total input tokens',
    row: r => _formatStatsMetricValue(_cacheHitRate(r), 'cache_hit_rate'),
    total: t => {
      const denom = (t.cache_read || 0) + (t.new_input || 0);
      return denom > 0 ? `${((t.cache_read / denom) * 100).toFixed(1)}%` : '—';
    },
  },
  { key: 'cache_read', label: 'Cache Read', row: r => _fmtToken(_splitInputTokens(r).cacheRead, _tokenInputKnown(r)), total: t => _fmtToken(t.cache_read, t.tokens_in_known) },
  { key: 'cache_write', label: 'Cache Write', row: r => _fmtToken(_splitInputTokens(r).cacheWrite, _tokenInputKnown(r)), total: t => _fmtToken(t.cache_write, t.tokens_in_known) },
  { key: 'cancelled_turns', label: 'Cancelled', row: r => fmtNum(r.cancelled_turns || 0), total: t => fmtNum(t.cancelled_turns || 0) },
  { key: 'cost', label: 'Cost', row: r => _formatCost(r.cost_usd), total: t => _formatCost(t.cost || 0) },
  { key: 'duration', label: 'Duration', row: r => r.duration_ms != null ? `${(r.duration_ms / 1000).toFixed(1)}s` : '—', total: t => t.duration != null ? `${(t.duration / 1000).toFixed(1)}s` : '—' },
  { key: 'error_turns', label: 'Errors', row: r => fmtNum(r.error_turns || 0), total: t => fmtNum(t.error_turns || 0) },
  { key: 'marked_bad', label: 'Bad Responses', row: r => fmtNum(r.marked_bad || 0), total: t => fmtNum(t.marked_bad || 0) },
  { key: 'new_input', label: 'New Input', row: r => _fmtToken(_splitInputTokens(r).newInput, _tokenInputKnown(r)), total: t => _fmtToken(t.new_input, t.tokens_in_known) },
  { key: 'quota', label: 'Quota Delta', title: 'Observed account meter change; not exact attributed usage', row: r => _formatQuotaDelta(r.quota_delta), total: t => _formatQuotaDelta(t.quota) },
  { key: 'sessions', label: 'Sessions', row: r => r.sessions || 0, total: t => t.sessions || 0 },
  { key: 'tokens_in', label: 'Tokens In', row: r => _fmtToken(_statsInputTokens(r), _tokenInputKnown(r)), total: t => _fmtToken(t.tokens_in, t.tokens_in_known) },
  { key: 'tokens_out', label: 'Tokens Out', row: r => _fmtToken(r.output_tokens, _tokenOutputKnown(r)), total: t => _fmtToken(t.tokens_out, t.tokens_out_known) },
  { key: 'tokens_total', label: 'Total Tokens', row: r => _fmtToken(_statsInputTokens(r) + (r.output_tokens || 0), _tokenInputKnown(r) || _tokenOutputKnown(r)), total: t => _fmtToken((t.tokens_in || 0) + (t.tokens_out || 0), t.tokens_in_known || t.tokens_out_known) },
];

function _firstSelectedNonTurnMeasure() {
  const preferred = DEFAULT_STATS_MEASURES.find(key => key !== 'turns' && key !== 'sessions' && _statsMeasureSelected(key));
  return preferred || (STATS_TABLE_MEASURES.find(m => m.key !== 'turns' && _statsMeasureSelected(m.key)) || STATS_TABLE_MEASURES[0]).key;
}

function _statsChartMetricKeys() {
  return STATS_TABLE_MEASURES.map(m => m.key);
}

// Returns whether the requested (metric, agg) pairs changed, since that
// requires a refetch (a newly-added one's backend chart_<metric>_<agg>
// aggregate wouldn't exist yet).
function _syncStatsChartMetricSelects() {
  const keys = _statsChartMetricKeys();
  const before = _statsChartSeries().map(s => `${s.metric}:${s.agg}:${s.axis}`).join('|');
  let changed = false;

  if (!keys.includes(statsChartY1)) {
    statsChartY1 = 'turns';
    statsChartAggY1 = 'sum';
  }
  statsChartExtra = statsChartExtra.filter(entry => keys.includes(entry.metric));

  _syncStatsChartAggControls();
  const after = _statsChartSeries().map(s => `${s.metric}:${s.agg}:${s.axis}`).join('|');
  changed = before !== after;
  return changed;
}

// Renders the repeatable "extra series" chip row list into #sc-extra. Each
// chip is an independent (metric, agg, axis) triple — the same metric can
// appear in more than one chip (e.g. P50 and P95 of Tokens In side by side).
function _renderStatsChartExtraRows() {
  const wrap = document.getElementById('sc-extra');
  if (!wrap) return;
  const keys = _statsChartMetricKeys();
  const series = statsBreakdown ? _statsChartSeries().slice(0, 1) : _statsChartSeries();
  if (statsChartEditIndex != null && !series[statsChartEditIndex]) statsChartEditIndex = null;
  const pills = series.map((entry, i) => {
    entry.agg = _normalizeStatsAgg(entry.metric, entry.agg);
    const label = _statsChartSeriesLabel(entry.metric, entry.agg);
    const axisLabel = _statsChartAxisLabel(entry.axis);
    const remove = series.length > 1
      ? `<button type="button" class="sc-series-remove" aria-label="Remove series ${i + 1}">×</button>`
      : '';
    return `<span class="sc-series-pill-wrap" data-index="${i}">
      <button type="button" class="sc-series-pill${statsChartEditIndex === i ? ' active' : ''}" aria-expanded="${statsChartEditIndex === i ? 'true' : 'false'}" aria-label="Edit series ${i + 1}">
        <span class="sc-series-pill-text">${escapeHtml(label)} · ${axisLabel}</span>
      </button>
      ${remove}
    </span>`;
  }).join('');

  const entry = statsChartEditIndex == null ? null : series[statsChartEditIndex];
  if (!entry) {
    wrap.innerHTML = pills;
    return;
  }
  entry.agg = _normalizeStatsAgg(entry.metric, entry.agg);
  const metricOptions = keys.map(key => {
    const label = (CHART_METRICS[key] || {}).label || key;
    return `<option value="${key}"${key === entry.metric ? ' selected' : ''}>${label}</option>`;
  }).join('');
  const allowedAggs = STATS_METRIC_AGGS[entry.metric] || ['sum'];
  const aggOptions = statsPeriod === 'turn'
    ? `<option value="${entry.agg}" selected>RAW</option>`
    : allowedAggs.map(key => `<option value="${key}"${key === entry.agg ? ' selected' : ''}>${STATS_AGG_LABELS[key]}</option>`).join('');
  const axisLabel = _statsChartAxisLabel(entry.axis);
  wrap.innerHTML = `${pills}<div class="sc-series-popover sc-extra-row" data-index="${statsChartEditIndex}">
    <label>
      <span>Metric</span>
      <select class="sc-extra-metric" aria-label="Series ${statsChartEditIndex + 1} metric">${metricOptions}</select>
    </label>
    <label>
      <span>Agg</span>
      <select class="sc-extra-agg" aria-label="Series ${statsChartEditIndex + 1} aggregation">${aggOptions}</select>
    </label>
    <button type="button" class="sc-extra-axis" title="Plotted on the ${entry.axis === 'y2' ? 'right' : 'left'} axis — click to switch" ${statsChartEditIndex === 0 ? 'disabled' : ''}>${axisLabel}</button>
  </div>`;
}

function _statsTableAggForMeasure(metric) {
  if (statsPeriod === 'turn') return 'sum';
  if (statsChartY1 === metric) return statsChartAggY1;
  const entry = statsChartExtra.find(s => s.metric === metric);
  return entry ? entry.agg : _defaultStatsAgg(metric);
}

function _statsTableMeasureLabel(measure) {
  const agg = _statsTableAggForMeasure(measure.key);
  if (agg === 'sum') return measure.label;
  return `${STATS_AGG_LABELS[agg] || agg.toUpperCase()} ${measure.label}`;
}

function _statsTableMeasureValue(row, measure) {
  const agg = _statsTableAggForMeasure(measure.key);
  if (!Object.prototype.hasOwnProperty.call(row, _statsChartAggField(measure.key, agg))) return measure.row(row);
  return _formatStatsMetricValue(_statsChartSeriesValue(row, measure.key, agg), measure.key);
}

function _statsSelectedMeasures() {
  return STATS_TABLE_MEASURES.filter(m => _statsMeasureSelected(m.key));
}

function _statsMeasureHeaders(extra) {
  return _statsSelectedMeasures()
    .map((m, i) => {
      var cls = '';
      if (extra && extra.colClass) cls = ` class="${extra.colClass(m, i)}"`;
      return `<th${cls}${m.title ? ` title="${m.title}"` : ''}>${_statsTableMeasureLabel(m)}</th>`;
    })
    .join('');
}

function _statsMeasureCells(row, extra) {
  return _statsSelectedMeasures()
    .map((m, i) => {
      var cls = '';
      if (extra && extra.colClass) cls = ` class="${extra.colClass(m, i)}"`;
      return `<td${cls}>${_statsTableMeasureValue(row, m)}</td>`;
    })
    .join('');
}

function _statsMeasureTotals(totals, extra) {
  return STATS_TABLE_MEASURES
    .filter(m => _statsMeasureSelected(m.key))
    .map((m, i) => {
      var cls = '';
      if (extra && extra.colClass) cls = ` class="${extra.colClass(m, i)}"`;
      return `<td${cls}>${_statsTableAggForMeasure(m.key) === 'sum' ? m.total(totals) : '—'}</td>`;
    })
    .join('');
}

function _statsTotals(rows) {
  const totals = {
    sessions: 0, turns: 0, done_turns: 0, error_turns: 0, cancelled_turns: 0,
    marked_bad: 0,
    tokens_in: 0, tokens_out: 0, cost: 0, quota: null, duration: null,
    cache_read: 0, cache_write: 0, new_input: 0,
    tokens_in_known: false, tokens_out_known: false,
  };
  for (const r of rows) {
    const split = _splitInputTokens(r);
    totals.sessions += r.sessions || 0;
    totals.turns += r.total_turns || 0;
    totals.done_turns += r.done_turns || 0;
    totals.error_turns += r.error_turns || 0;
    totals.cancelled_turns += r.cancelled_turns || 0;
    totals.marked_bad += r.marked_bad || 0;
    if (_tokenInputKnown(r)) totals.tokens_in_known = true;
    if (_tokenOutputKnown(r)) totals.tokens_out_known = true;
    totals.tokens_in += split.total;
    totals.tokens_out += r.output_tokens || 0;
    totals.cost += r.cost_usd || 0;
    if (r.quota_delta != null) totals.quota = (totals.quota || 0) + r.quota_delta;
    if (r.duration_ms != null) totals.duration = (totals.duration || 0) + r.duration_ms;
    totals.cache_read += split.cacheRead;
    totals.cache_write += split.cacheWrite;
    totals.new_input += split.newInput;
  }
  return totals;
}

function _turnTimeLabel(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function _statsPeriodLabel(period) {
  if (!period) return '—';
  if (statsPeriod === 'hourly') {
    const match = String(period).match(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2})/);
    if (match) return match[1];
  }
  return period;
}

function _agentLabel(row) {
  return row.agent || row.agent_key || 'unknown';
}

function _agentKey(row) {
  return row.agent_key || row.agent || 'unknown';
}

function _agentBaseKey(key) {
  return String(key || 'unknown').replace(/!$/, '');
}

function _sessionTypesForFilter() {
  if (statsFilters.adhoc === 'session') return ['session'];
  if (statsFilters.adhoc === 'adhoc') return ['adhoc'];
  return ['session', 'adhoc'];
}

function _statsSeriesKey(row) {
  const agent = _agentBaseKey(_agentKey(row));
  const sessionType = row.session_type || (String(_agentKey(row)).endsWith('!') ? 'adhoc' : 'session');
  const agentLabel = sessionType === 'adhoc' && statsBreakdown.endsWith('_session') ? `${agent}!` : agent;
  if (statsBreakdown === 'topic_agent' || statsBreakdown === 'topic_agent_session') {
    return `${row.topic || 'unknown'}\u0000${agentLabel}`;
  }
  return agentLabel;
}

function _turnRouteLabel(row) {
  const topic = row.topic || 'unknown';
  const agent = _agentLabel(row);
  return `#${topic}@${agent}${row.adhoc ? '!' : ''}`;
}

function _statsAdhocSuffix() {
  if (statsFilters.adhoc === 'adhoc') return '!';
  if (statsFilters.adhoc === 'all') return '+';
  return '';
}

function _statsSeriesLabel(key) {
  const raw = String(key);
  const [topic, agent] = raw.split('\u0000');
  if (agent != null) {
    if (statsBreakdown === 'topic_agent') return `#${topic}@${_agentBaseKey(agent)}${_statsAdhocSuffix()}`;
    return `#${topic}@${agent}`;
  }
  if (statsBreakdown === 'agent') return `@${raw}${_statsAdhocSuffix()}`;
  if (statsBreakdown === 'agent_session') return `@${raw}`;
  if (statsBreakdown === 'topic') return `#${raw}`;
  return raw;
}

function _compareStatsSeriesByName(a, b, labels) {
  const labelA = labels.get(a) || a;
  const labelB = labels.get(b) || b;
  const baseA = _agentBaseKey(labelA);
  const baseB = _agentBaseKey(labelB);
  const baseCompare = baseA.localeCompare(baseB) || _agentBaseKey(a).localeCompare(_agentBaseKey(b));
  if (baseCompare) return baseCompare;
  return (a.endsWith('!') ? 1 : 0) - (b.endsWith('!') ? 1 : 0) || labelA.localeCompare(labelB) || a.localeCompare(b);
}

function _topDimensionValues(rows, dimension, limit, allowed = null) {
  const totals = new Map();
  const labels = new Map();
  for (const row of rows) {
    const key = dimension === 'topic' ? (row.topic || 'unknown') : _agentBaseKey(_agentKey(row));
    if (allowed && !allowed.includes(key)) continue;
    totals.set(key, (totals.get(key) || 0) + (row.total_turns || 0));
    if (!labels.has(key)) labels.set(key, key);
  }
  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || (labels.get(a[0]) || '').localeCompare(labels.get(b[0]) || ''))
    .slice(0, limit)
    .map(([key]) => key);
}

function _breakdownSelection(rows) {
  const labels = new Map();
  const availableSeries = new Set();
  for (const row of rows) {
    const key = _statsSeriesKey(row);
    availableSeries.add(key);
    if (!labels.has(key)) labels.set(key, _statsSeriesLabel(key));
  }
  const sessionTypes = _sessionTypesForFilter();
  const sessionCount = statsBreakdown.endsWith('_session') ? sessionTypes.length : 1;
  const topicLimit = statsBreakdown.startsWith('topic_') ? Math.max(1, Math.floor(_STATS_BREAKDOWN_SERIES_BUDGET / (2 * sessionCount))) : 0;
  const agentLimit = statsBreakdown === 'agent' ? _STATS_BREAKDOWN_SERIES_BUDGET : Math.max(1, Math.floor(_STATS_BREAKDOWN_SERIES_BUDGET / (Math.max(1, topicLimit) * sessionCount)));
  const selectedTopics = statsFilters.topics.length ? statsFilters.topics : _topDimensionValues(rows, 'topic', topicLimit || _STATS_BREAKDOWN_SERIES_BUDGET);
  const selectedAgents = statsFilters.agents.length ? statsFilters.agents : _topDimensionValues(rows, 'agent', agentLimit, null);

  for (const topic of selectedTopics) {
    for (const agent of selectedAgents) {
      if (statsBreakdown === 'topic_agent_session') {
        for (const sessionType of sessionTypes) {
          const key = `${topic}\u0000${sessionType === 'adhoc' ? `${agent}!` : agent}`;
          labels.set(key, _statsSeriesLabel(key));
        }
      } else if (statsBreakdown === 'topic_agent') {
        const key = `${topic}\u0000${agent}`;
        labels.set(key, _statsSeriesLabel(key));
      }
    }
  }
  for (const agent of selectedAgents) {
    if (statsBreakdown === 'agent_session') {
      for (const sessionType of sessionTypes) {
        const key = sessionType === 'adhoc' ? `${agent}!` : agent;
        labels.set(key, _statsSeriesLabel(key));
      }
    } else if (statsBreakdown === 'agent') {
      labels.set(agent, _statsSeriesLabel(agent));
    }
  }

  let selected;
  if (statsBreakdown === 'topic_agent_session') {
    selected = [];
    for (const topic of selectedTopics) {
      for (const agent of selectedAgents) {
        for (const sessionType of sessionTypes) selected.push(`${topic}\u0000${sessionType === 'adhoc' ? `${agent}!` : agent}`);
      }
    }
  } else if (statsBreakdown === 'topic_agent') {
    selected = [];
    for (const topic of selectedTopics) {
      for (const agent of selectedAgents) selected.push(`${topic}\u0000${agent}`);
    }
  } else if (statsBreakdown === 'agent_session') {
    selected = [];
    for (const agent of selectedAgents) {
      for (const sessionType of sessionTypes) selected.push(sessionType === 'adhoc' ? `${agent}!` : agent);
    }
  } else if (statsFilters.adhoc === 'all') {
    selected = [];
    for (const agent of selectedAgents) {
      for (const key of [agent, `${agent}!`]) {
        if (availableSeries.has(key)) selected.push(key);
      }
    }
  } else if (statsFilters.adhoc === 'adhoc') {
    selected = [];
    for (const agent of selectedAgents) {
      const adhocKey = `${agent}!`;
      if (availableSeries.has(adhocKey)) selected.push(adhocKey);
    }
    if (!selected.length) selected = selectedAgents;
  } else {
    selected = selectedAgents;
  }
  selected = selected.slice().sort((a, b) => _compareStatsSeriesByName(a, b, labels));
  return { selected, selectedAgents, selectedTopics, labels };
}

function _breakdownPivot(rows) {
  const { selected, selectedAgents, selectedTopics, labels } = _breakdownSelection(rows);
  const allSelected = selected.slice();
  const canSumTotals = statsChartAggY1 === 'sum';
  const periods = [...new Set(rows.map(r => r.period))].sort().reverse();
  const periodRows = periods.map(period => {
    const values = Object.fromEntries(allSelected.map(key => [key, 0]));
    let misc = canSumTotals ? 0 : null;
    let total = canSumTotals ? 0 : null;
    for (const row of rows) {
      if (row.period !== period) continue;
      const value = _statsChartSeriesValue(row, statsChartY1, statsChartAggY1);
      if (canSumTotals) total += value;
      const key = _statsSeriesKey(row);
      const selectedAgent = selectedAgents.includes(_agentBaseKey(_agentKey(row)));
      const selectedTopic = !statsBreakdown.startsWith('topic_') || selectedTopics.includes(row.topic || 'unknown');
      if (selectedAgent && selectedTopic && allSelected.includes(key)) values[key] += value;
      else if (canSumTotals) misc += value;
    }
    return { period, values, misc, total };
  });
  const seriesTotals = new Map(allSelected.map(key => [
    key,
    periodRows.reduce((sum, row) => sum + (row.values[key] || 0), 0),
  ]));
  const visibleSelected = allSelected
    .slice()
    .sort((a, b) => (seriesTotals.get(b) || 0) - (seriesTotals.get(a) || 0) || _compareStatsSeriesByName(a, b, labels))
    .slice(0, _STATS_BREAKDOWN_VISIBLE_SERIES_LIMIT);
  const visibleSet = new Set(visibleSelected);
  const overflowSelected = allSelected.filter(key => !visibleSet.has(key));
  if (overflowSelected.length) {
    for (const row of periodRows) {
      if (!canSumTotals) continue;
      for (const key of overflowSelected) row.misc += row.values[key] || 0;
    }
  }
  if (_statsBreakdownColumnSort.mode === 'total') {
    visibleSelected.sort((a, b) => {
      const totalA = seriesTotals.get(a) || 0;
      const totalB = seriesTotals.get(b) || 0;
      const totalCompare = _statsBreakdownColumnSort.dir === 'asc' ? totalA - totalB : totalB - totalA;
      return totalCompare || _compareStatsSeriesByName(a, b, labels);
    });
  } else if (_statsBreakdownColumnSort.dir === 'asc') {
    visibleSelected.sort((a, b) => _compareStatsSeriesByName(a, b, labels));
  } else if (_statsBreakdownColumnSort.dir === 'desc') {
    visibleSelected.sort((a, b) => _compareStatsSeriesByName(b, a, labels));
  }
  return { selected: visibleSelected, labels, periodRows, overflowCount: overflowSelected.length, canSumTotals };
}

function _updateStatsMeasureLabel() {
  const toggle = document.getElementById('sf-measures-toggle');
  if (!toggle) return;
  if (statsBreakdown) {
    toggle.textContent = 'Measures';
    toggle.classList.remove('active');
    return;
  }
  const labels = STATS_TABLE_MEASURES
    .filter(m => _statsMeasureSelected(m.key))
    .map(m => m.label.replace(' meter Δ', ''));
  toggle.textContent = labels.length ? `Measures (${labels.length})` : 'Measures';
  toggle.classList.toggle('active', labels.length > 0);
}

function _statsMultiLabel(values, allLabel, singular, prefix) {
  if (!values.length) return allLabel;
  if (values.length === 1) return `${prefix}${values[0]}`;
  return `${values.length} ${singular}s`;
}

function _statsStatusLabel(values) {
  if (!values.length) return 'All Status';
  if (values.length === 1) return STATS_STATUS_LABELS[values[0]] || values[0];
  return `${values.length} Statuses`;
}

function _updateStatsFilterLabels() {
  const topicToggle = document.getElementById('sf-topic-toggle');
  const agentToggle = document.getElementById('sf-agent-toggle');
  const statusToggle = document.getElementById('sf-status-toggle');
  const adhocSelect = document.getElementById('sf-adhoc');
  const flowSelect = document.getElementById('sf-flow');
  if (topicToggle) {
    topicToggle.textContent = _statsMultiLabel(statsFilters.topics, 'All Topics', 'Topic', '#');
    topicToggle.classList.toggle('active', statsFilters.topics.length > 0);
  }
  if (agentToggle) {
    agentToggle.textContent = _statsMultiLabel(statsFilters.agents, 'All Agents', 'Agent', '@');
    agentToggle.classList.toggle('active', statsFilters.agents.length > 0);
  }
  if (statusToggle) {
    statusToggle.textContent = _statsStatusLabel(statsFilters.status);
    statusToggle.classList.toggle('active', statsFilters.status.length > 0);
  }
  if (adhocSelect) adhocSelect.classList.toggle('active', statsFilters.adhoc !== 'all');
  if (flowSelect) flowSelect.classList.toggle('active', statsFilters.flow !== 'all');
}

function _syncStatsAgentMenuSelection() {
  document.querySelectorAll('#sf-agent-menu input[type="checkbox"]').forEach(input => {
    input.checked = statsFilters.agents.includes(input.value);
  });
  _updateStatsFilterLabels();
}

function _syncStatsTopicMenuSelection() {
  document.querySelectorAll('#sf-topic-menu input[type="checkbox"]').forEach(input => {
    input.checked = statsFilters.topics.includes(input.value);
  });
  _updateStatsFilterLabels();
}

function _syncStatsStatusMenuSelection() {
  document.querySelectorAll('#sf-status-menu input[type="checkbox"]').forEach(input => {
    input.checked = statsFilters.status.includes(input.value);
  });
  _updateStatsFilterLabels();
}

function _resetStatsDimensionFilters() {
  statsFilters.topics = [];
  statsFilters.agents = [];
  statsFilters.adhoc = 'all';
  statsFilters.status = [];
  statsFilters.flow = 'all';
  document.getElementById('sf-adhoc').value = 'all';
  document.getElementById('sf-flow').value = 'all';
  _syncStatsTopicMenuSelection();
  _syncStatsAgentMenuSelection();
  _syncStatsStatusMenuSelection();
}

function _updateStatsBreakdownUi() {
  const active = !!statsBreakdown;
  const breakdownSel = document.getElementById('sf-breakdown');
  if (breakdownSel) breakdownSel.disabled = statsPeriod === 'turn';
  _updateStatsMeasureLabel();
  document.getElementById('stats-chart-controls')?.classList.toggle('breakdown-active', active);
  const measures = document.getElementById('sf-measures');
  if (measures) measures.classList.toggle('disabled', active);
  const measuresToggle = document.getElementById('sf-measures-toggle');
  if (measuresToggle) {
    measuresToggle.disabled = active;
    measuresToggle.setAttribute('aria-disabled', active ? 'true' : 'false');
    if (active) measuresToggle.setAttribute('aria-expanded', 'false');
  }
  const measuresMenu = document.getElementById('sf-measures-menu');
  if (active && measuresMenu) measuresMenu.hidden = true;
}

function _renderStatsMultiMenu(menu, values, selected, prefix) {
  menu.innerHTML = values.map(value => {
    const safe = escapeHtml(value);
    return `<label><input type="checkbox" value="${safe}"${selected.includes(value) ? ' checked' : ''}> ${prefix}${safe}</label>`;
  }).join('') || '<div class="empty">No options.</div>';
}

function _normalizeStatsBreakdownSort(sort = {}) {
  const mode = sort.mode === 'total' ? 'total' : 'name';
  const dir = sort.dir === 'desc' ? 'desc' : 'asc';
  return { mode, dir };
}

// Anchor inputs display local wall time explicitly; submitted filters still use ISO.
function _isoToLocalInputValue(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function _localAnchorInputToIso(value) {
  const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s = '00'] = match;
  const parsed = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function _anchorChipTime(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function _anchorFullDateTime(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function _updateStatsAnchorLabel() {
  const toggle = document.getElementById('sf-anchor-toggle');
  if (!toggle) return;
  if (statsFilters.anchor) {
    toggle.textContent = _anchorChipTime(statsFilters.anchor);
    toggle.title = _anchorFullDateTime(statsFilters.anchor);
    toggle.classList.add('anchored');
  } else {
    toggle.textContent = 'Now';
    toggle.title = '';
    toggle.classList.remove('anchored');
  }
}

function _statsQueryParams({ includeTz = false } = {}) {
  const params = new URLSearchParams();
  params.set('period', statsPeriod);
  if (statsBreakdown) {
    params.set('breakdown', statsBreakdown);
    params.set('breakdown_sort', _statsBreakdownColumnSort.mode);
    params.set('breakdown_sort_dir', _statsBreakdownColumnSort.dir);
  }
  if (statsFilters.days < 0) {
    params.set('days', 0);
    params.set('hours', -statsFilters.days);
  } else {
    params.set('days', statsFilters.days);
  }
  if (includeTz) params.set('tz_offset_minutes', new Date().getTimezoneOffset());
  if (statsFilters.anchor) params.set('anchor', statsFilters.anchor);
  if (statsFilters.agents.length) params.set('agent', statsFilters.agents.join(','));
  if (statsFilters.topics.length) params.set('topic', statsFilters.topics.join(','));
  if (statsFilters.adhoc !== 'all') params.set('adhoc', statsFilters.adhoc);
  if (statsFilters.status.length) params.set('status', statsFilters.status.join(','));
  if (statsFilters.flow !== 'all') params.set('flow', statsFilters.flow);
  const series = _statsChartSeries();
  params.set('chart_metrics', series.map(s => s.metric).join(','));
  params.set('chart_aggs', series.map(s => s.agg).join(','));
  return params;
}

function _statsState() {
  return {
    version: 1,
    time: { period: statsPeriod, days: statsFilters.days, anchor: statsFilters.anchor || null },
    dimensions: {
      topic: { mode: statsFilters.topics.length ? 'selected' : 'auto_top', values: [...statsFilters.topics] },
      agent: { mode: statsFilters.agents.length ? 'selected' : 'auto_top', values: [...statsFilters.agents] },
      session_type: { mode: statsFilters.adhoc === 'all' ? 'all' : 'selected', values: statsFilters.adhoc === 'all' ? [] : [statsFilters.adhoc] },
      status: { mode: statsFilters.status.length ? 'selected' : 'all', values: [...statsFilters.status] },
      flow: { mode: statsFilters.flow === 'all' ? 'all' : 'selected', values: statsFilters.flow === 'all' ? [] : [statsFilters.flow] },
    },
    breakdown: { key: statsBreakdown, sort: { ..._statsBreakdownColumnSort } },
    measure: {
      primary: _statsMeasureState(statsChartY1, statsChartAggY1),
      series: statsChartExtra.map(s => ({ metric: s.metric, agg: s.agg, axis: s.axis })),
      visible: [..._statsMeasures],
    },
  };
}

function _overallStatsState() {
  return {
    version: 1,
    time: { period: 'hourly', days: 1 },
    dimensions: {
      topic: { mode: 'auto_top', values: [] },
      agent: { mode: 'auto_top', values: [] },
      session_type: { mode: 'all', values: [] },
      status: { mode: 'all', values: [] },
      flow: { mode: 'all', values: [] },
    },
    breakdown: { key: '', sort: { mode: 'name', dir: 'asc' } },
    measure: { primary: { metric: 'turns', agg: 'sum' }, series: [], visible: [...DEFAULT_STATS_MEASURES] },
  };
}

function _deepDiveStatsState() {
  return {
    version: 1,
    time: { period: 'turn', days: -3 },
    dimensions: {
      topic: { mode: 'auto_top', values: [] },
      agent: { mode: 'auto_top', values: [] },
      session_type: { mode: 'all', values: [] },
      // Error/cancelled turns don't have a stats link and break the
      // per-turn chart, so default this view to completed turns only.
      status: { mode: 'selected', values: ['done'] },
      flow: { mode: 'all', values: [] },
    },
    breakdown: { key: '', sort: { mode: 'name', dir: 'asc' } },
    measure: {
      primary: { metric: 'tokens_in', agg: 'sum' },
      series: [{ metric: 'cache_hit_rate', agg: 'avg', axis: 'y2' }],
      visible: [...DEFAULT_STATS_MEASURES],
    },
  };
}

function _markStatsPresetDirty() {
  _renderStatsPresetControls();
}

function _applyStatsState(state) {
  statsPeriod = state?.time?.period || 'hourly';
  statsFilters.days = Number(state?.time?.days ?? 1);
  statsFilters.anchor = state?.time?.anchor || null;
  statsBreakdown = state?.breakdown?.key || '';
  _statsDurationAutoAddedForTurn = false;
  _statsBreakdownColumnSort = _normalizeStatsBreakdownSort(state?.breakdown?.sort);
  const dims = state?.dimensions || {};
  statsFilters.topics = dims.topic?.mode === 'selected' ? [...(dims.topic.values || [])] : [];
  statsFilters.agents = dims.agent?.mode === 'selected' ? [...(dims.agent.values || [])] : [];
  const sessionValues = dims.session_type?.values || [];
  statsFilters.adhoc = dims.session_type?.mode === 'all' ? 'all' : (sessionValues[0] || 'all');
  statsFilters.status = dims.status?.mode === 'selected' ? [...(dims.status.values || [])] : [];
  const flowValues = dims.flow?.values || [];
  statsFilters.flow = dims.flow?.mode === 'selected' ? (flowValues[0] || 'all') : 'all';
  const primaryMeasure = _parseStatsMeasureState(state?.measure?.primary, 'turns');
  statsChartY1 = primaryMeasure.metric || 'turns';
  statsChartAggY1 = primaryMeasure.agg;
  // Older presets saved a single "secondary" measure (always its own right
  // axis unless it matched the primary metric) rather than a series list.
  const rawSeries = state?.measure?.series
    || (state?.measure?.secondary ? [state.measure.secondary] : []);
  statsChartExtra = rawSeries
    .map(raw => {
      const parsed = _parseStatsMeasureState(raw, '');
      if (!parsed.metric) return null;
      // New-format entries carry an explicit axis; legacy "secondary" entries
      // don't, so fall back to the old rule (shared axis only if same metric).
      const axis = (raw && typeof raw === 'object' && (raw.axis === 'y1' || raw.axis === 'y2'))
        ? raw.axis
        : (parsed.metric === statsChartY1 ? 'y1' : 'y2');
      return { metric: parsed.metric, agg: parsed.agg, axis };
    })
    .filter(Boolean);
  _statsMeasures.clear();
  for (const key of state?.measure?.visible || DEFAULT_STATS_MEASURES) _statsMeasures.add(key);
  document.getElementById('sf-period').value = statsPeriod;
  _syncStatsDayOptions(statsPeriod);
  document.getElementById('sf-breakdown').value = statsBreakdown;
  document.getElementById('sf-adhoc').value = statsFilters.adhoc;
  document.getElementById('sf-flow').value = statsFilters.flow;
  _updateStatsAnchorLabel();
  // A saved preset's chart metric might not be in its saved visible measures
  // (older presets could chart something the table didn't show) — reconcile
  // to whatever's actually checked, same as any other measures change.
  _syncStatsChartMetricSelects();
  document.querySelectorAll('#sf-measures-menu input[type="checkbox"]').forEach(input => {
    input.checked = _statsMeasures.has(input.value);
  });
  _syncStatsTopicMenuSelection();
  _syncStatsAgentMenuSelection();
  _syncStatsStatusMenuSelection();
  _updateStatsMeasureLabel();
  _updateStatsBreakdownUi();
}

function _renderStatsPresetControls() {
  const select = document.getElementById('stats-preset-select');
  if (!select) return;
  const options = [
    '<option value="__overall">Overview</option>',
    '<option value="__deepdive">Deep Dive by Turns</option>',
  ];
  options.push(..._statsPresets
    .filter(p => p.name !== 'Overview' && p.name !== 'Deep Dive by Turns')
    .map(preset => {
      return `<option value="${preset.id}">${escapeHtml(preset.name)}</option>`;
    }));
  select.innerHTML = options.join('');
  // If the active preset has a reserved system name, treat it as the
  // matching hardcoded entry so the select doesn't show an empty value.
  if (_activeStatsPresetId) {
    const active = _statsPresets.find(p => p.id === _activeStatsPresetId);
    if (active && (active.name === 'Overview' || active.name === 'Deep Dive by Turns')) _activeStatsPresetId = null;
  }
  const systemView = !_activeStatsPresetId
    ? (statsPeriod === 'turn' ? '__deepdive' : '__overall') : null;
  select.value = _activeStatsPresetId ? String(_activeStatsPresetId) : systemView;
  const hasActivePreset = !!_activeStatsPresetId;
  const hasAnyDefault = _statsPresets.some(p => p.is_default);
  const deepDivePreset = _statsPresets.find(p => p.name === 'Deep Dive by Turns');
  const overviewPreset = _statsPresets.find(p => p.name === 'Overview');
  // Deep Dive is the built-in fallback default when no user preset is marked
  // default at all; Overview only shows as default when explicitly saved as one.
  const activeIsDefault = hasActivePreset
    ? _statsPresets.find(p => p.id === _activeStatsPresetId)?.is_default
    : systemView === '__deepdive' ? (!hasAnyDefault || !!deepDivePreset?.is_default)
    : systemView === '__overall' ? !!overviewPreset?.is_default
    : false;
  document.getElementById('stats-preset-default').classList.toggle('active', activeIsDefault);
  document.getElementById('stats-preset-default').disabled = false;
  document.getElementById('stats-preset-delete').disabled = !hasActivePreset;
}


function _defaultStatsPreset() {
  return _statsPresets.find(preset => preset.is_default);
}

async function _loadStatsPresets({ applyDefault = false } = {}) {
  try {
    _statsPresets = await fetch('/stats/filter-presets').then(r => r.json());
    const def = _defaultStatsPreset();
    if (applyDefault && def && !_activeStatsPresetId) {
      _activeStatsPresetId = def.id;
      _applyStatsState(def.state);
    }
    _renderStatsPresetControls();
  } catch {
    _statsPresets = [];
    _renderStatsPresetControls();
  }
}

let _presetNameResolve = null;
let _presetNameConflict = null;

function _setPresetNameModalError(text, conflict = null) {
  document.getElementById('preset-name-modal-error').textContent = text || '';
  document.getElementById('preset-name-overwrite').hidden = !conflict;
  _presetNameConflict = conflict;
}

function _openPresetNameModal(defaultName) {
  return new Promise(resolve => {
    _presetNameResolve = resolve;
    const input = document.getElementById('preset-name-input');
    input.value = defaultName || '';
    _setPresetNameModalError('');
    document.getElementById('preset-name-confirm').disabled = !input.value.trim();
    document.getElementById('preset-name-modal').classList.add('open');
    input.focus();
    input.select();
  });
}

function _closePresetNameModal(preset = null) {
  document.getElementById('preset-name-modal').classList.remove('open');
  _setPresetNameModalError('');
  const resolve = _presetNameResolve;
  _presetNameResolve = null;
  if (resolve) resolve(preset);
}

async function _submitPresetName() {
  const name = document.getElementById('preset-name-input').value.trim();
  if (!name) return;
  const reserved = name.toLowerCase();
  if (reserved === 'overview' || reserved === 'deep dive by turns') {
    _setPresetNameModalError(`"${name}" is a reserved system view.`);
    return;
  }
  const conflict = _statsPresets.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (conflict) {
    _setPresetNameModalError(`A view named "${conflict.name}" already exists.`, conflict);
    return;
  }
  const res = await fetch('/stats/filter-presets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, state: _statsState() }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    _setPresetNameModalError(err.error || 'Save failed.');
    return;
  }
  _closePresetNameModal(await res.json());
}

async function _overwritePresetFromModal() {
  const conflict = _presetNameConflict;
  if (!conflict) return;
  const res = await fetch(`/stats/filter-presets/${conflict.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: _statsState() }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    _setPresetNameModalError(err.error || 'Save failed.', conflict);
    return;
  }
  _closePresetNameModal(await res.json());
}

async function _saveStatsPreset({ update = false, makeDefault = false } = {}) {
  if (makeDefault && !_activeStatsPresetId) {
    // Neither system view (Overview / Deep Dive) is a real preset until the
    // user marks it default — upsert a reserved-name preset row so the
    // choice survives reload. The backend's unique-default index clears any
    // other row's is_default automatically, so no manual cleanup is needed.
    const isDeepDive = statsPeriod === 'turn';
    const name = isDeepDive ? 'Deep Dive by Turns' : 'Overview';
    const buildState = isDeepDive ? _deepDiveStatsState : _overallStatsState;
    const existing = _statsPresets.find(p => p.name === name);
    if (existing?.is_default) {
      // Toggle off: clicking an already-default system view unsets it.
      await fetch(`/stats/filter-presets/${existing.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_default: false }),
      });
    } else if (existing) {
      await fetch(`/stats/filter-presets/${existing.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_default: true, state: buildState() }),
      });
    } else {
      const res = await fetch('/stats/filter-presets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, state: buildState() }),
      });
      if (res.ok) {
        const p = await res.json();
        await fetch(`/stats/filter-presets/${p.id}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_default: true }),
        });
      }
    }
    await _loadStatsPresets();
    _renderStatsPresetControls();
    return;
  }
  if (makeDefault && _activeStatsPresetId) {
    const preset = _statsPresets.find(p => p.id === _activeStatsPresetId);
    if (preset?.is_default) {
      // Toggle off: clicking an already-default preset unsets it.
      const res = await fetch(`/stats/filter-presets/${_activeStatsPresetId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_default: false }),
      });
      if (!res.ok) return;
      await _loadStatsPresets();
      _renderStatsPresetControls();
      return;
    }
  }
  if (!update && !makeDefault) {
    const active = _statsPresets.find(preset => preset.id === _activeStatsPresetId);
    const preset = await _openPresetNameModal(active?.name || '');
    if (!preset) return;
    await _loadStatsPresets();
    _activeStatsPresetId = preset.id;
    _renderStatsPresetControls();
    return;
  }
  const body = makeDefault ? { is_default: true } : { state: _statsState() };
  const res = await fetch(`/stats/filter-presets/${_activeStatsPresetId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return;
  }
  const preset = await res.json();
  await _loadStatsPresets();
  _activeStatsPresetId = preset.id;
  _renderStatsPresetControls();
}

function _destroyChart() {
  if (statsChartInstance) { statsChartInstance.destroy(); statsChartInstance = null; }
}

function _renderChart(rows) {
  if (!rows || !rows.length || typeof Chart === 'undefined') { _destroyChart(); return; }
  const chronological = [...rows].reverse();
  const labels = chronological.map(r => statsPeriod === 'turn' ? fmtTime(r.period) : r.period);
  const pointRadius = labels.length > 60 ? 1 : labels.length > 20 ? 2 : 4;
  const series = _statsChartSeries();
  const usedColors = new Set();
  const datasets = series.map((s, i) => {
    const m = CHART_METRICS[s.metric] || CHART_METRICS.turns;
    // Some metrics share a base color (e.g. Tokens In / New Input are both
    // green) — fall back to the series palette on collision so two charted
    // measures are never visually indistinguishable.
    let color = m.color;
    if (usedColors.has(color)) color = STATS_SERIES_COLORS.find(c => !usedColors.has(c)) || color;
    usedColors.add(color);
    return {
      label: _statsChartSeriesLabel(s.metric, s.agg),
      data: chronological.map(r => _statsChartSeriesValue(r, s.metric, s.agg)),
      borderColor: color, backgroundColor: i === 0 ? m.fill : 'transparent',
      yAxisID: s.axis, tension: 0.3, fill: i === 0,
      pointRadius, pointHoverRadius: 5,
    };
  });
  const scales = {
    x: { ticks: { color: '#555', font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 }, grid: { color: '#1a1a24' } },
    y1: { type: 'linear', position: 'left', ticks: { color: '#555', font: { size: 10 }, callback: fmtAxisNum }, grid: { color: '#1a1a24' } },
  };
  if (series.some(s => s.axis === 'y2')) {
    scales.y2 = { type: 'linear', position: 'right', ticks: { color: '#555', font: { size: 10 }, callback: fmtAxisNum }, grid: { display: false } };
  }
  _destroyChart();
  statsChartInstance = new Chart(document.getElementById('stats-chart'), {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: {
        legend: { labels: { color: '#888', font: { size: 11 }, boxWidth: 12, padding: 12 } },
        tooltip: { backgroundColor: '#1a1a24', borderColor: '#2e2e3e', borderWidth: 1, titleColor: '#aaa', bodyColor: '#888' },
      },
      scales,
    },
  });
}

function _renderBreakdownChart(rows) {
  if (!rows || !rows.length || typeof Chart === 'undefined') { _destroyChart(); return; }
  const pivot = _breakdownPivot(rows);
  const chronological = [...pivot.periodRows].reverse();
  const labels = chronological.map(r => r.period);
  const datasets = pivot.selected.map((key, i) => {
    const color = STATS_SERIES_COLORS[i % STATS_SERIES_COLORS.length];
    return {
      label: pivot.labels.get(key) || key,
      data: chronological.map(r => r.values[key] || 0),
      borderColor: color,
      backgroundColor: color.replace(',1)', ',0.08)'),
      yAxisID: 'y1',
      tension: 0.3,
      fill: false,
      pointRadius: labels.length > 60 ? 1 : labels.length > 20 ? 2 : 4,
      pointHoverRadius: 5,
    };
  });
  if (chronological.some(r => r.misc > 0)) {
    datasets.push({
      label: 'Misc',
      data: chronological.map(r => r.misc || 0),
      borderColor: 'rgba(140,140,150,1)',
      backgroundColor: 'rgba(140,140,150,0.08)',
      yAxisID: 'y1',
      tension: 0.3,
      fill: false,
      pointRadius: labels.length > 60 ? 1 : labels.length > 20 ? 2 : 4,
      pointHoverRadius: 5,
    });
  }
  _destroyChart();
  statsChartInstance = new Chart(document.getElementById('stats-chart'), {
    type: 'line',
    data: { labels, datasets },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: {
        legend: { labels: { color: '#888', font: { size: 11 }, boxWidth: 12, padding: 12 } },
        tooltip: { backgroundColor: '#1a1a24', borderColor: '#2e2e3e', borderWidth: 1, titleColor: '#aaa', bodyColor: '#888' },
      },
      scales: {
        x: { ticks: { color: '#555', font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 }, grid: { color: '#1a1a24' } },
        y1: { type: 'linear', position: 'left', ticks: { color: '#555', font: { size: 10 }, callback: fmtAxisNum }, grid: { color: '#1a1a24' } },
      },
    },
  });
}

// ── process status dot + popup ────────────────────────────────────────────────

const procStatusBtn   = document.getElementById('proc-status');
const procStatusPopup = document.getElementById('proc-status-popup');
let procPollInterval  = null;
let procPollHolds     = 0;
let procPollSeq       = 0;

function isIdleProc(row) {
  return row?.state === 'idle';
}

function formatIdleDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value)) return '—';
  if (value < 60) return `${Math.max(0, Math.floor(value))}s`;
  if (value < 3600) return `${(value / 60).toFixed(1)}m`;
  if (value < 86400) return `${(value / 3600).toFixed(1)}h`;
  return `${(value / 86400).toFixed(1)}d`;
}

function currentProcDuration(row, field = 'duration_s') {
  const baseline = Number(row?.[field]);
  if (!Number.isFinite(baseline)) return baseline;
  const receivedAt = Number(row?._realtimeReceivedAtMs);
  if (!Number.isFinite(receivedAt)) return baseline;
  return baseline + Math.max(0, Date.now() - receivedAt) / 1000;
}

function formatRunningDuration(row) {
  const value = currentProcDuration(row);
  if (!Number.isFinite(value)) return '—';
  if (value < 60) return `${value.toFixed(1).replace(/\.0$/, '')}s`;
  if (value < 3600) return `${(value / 60).toFixed(1)}m`;
  return `${(value / 3600).toFixed(1)}h`;
}

function updateProcStatusDot(processes, queued) {
  const active = processes.some(r => !isIdleProc(r));
  const hasIdle = !active && processes.some(isIdleProc);
  procStatusBtn.classList.toggle('has-procs', active || queued.length > 0);
  procStatusBtn.classList.toggle('has-idle', hasIdle);
  procStatusBtn.classList.toggle('has-watches', watchStatusFresh && cachedWatchRows.some(w => w.status === 'active' && w.monitoring));
}

function quotaStatusProviderKey(ref) {
  return splitAgentRef(ref).provider || ref;
}

function quotaSnapshotForProvider(provider) {
  return quotaSnapshots[provider] ||
    Object.values(quotaSnapshots).find(snapshot => quotaStatusProviderKey(snapshot.backend) === provider) ||
    null;
}

function shouldShowQuotaStatusProvider(provider) {
  const info = _providerMetadata[provider] || _backendMetadata[provider];
  const snapshot = quotaSnapshotForProvider(provider);
  const snapshotGaugeType = snapshot ? gaugeTypeFor(snapshot.backend) : 'none';
  const gaugeType = info?.gauge?.type || 'none';
  if (gaugeType === 'none' && snapshotGaugeType === 'none') return false;
  return true;
}

function quotaNeedsSetup(provider) {
  return (_providerMetadata[provider] || _backendMetadata[provider])?.gauge_authed === false;
}

function renderQuotaStatus() {
  // Rows come from the configured provider catalog (providers: in squid.yaml) —
  // quota is a provider attribute, not a harness one (ADR-0028), so this needs
  // no hardcoded backend list. quotaSnapshots is unioned in defensively for
  // gauges fetched before /health populated _providerMetadata.
  const backends = [...new Set([
    ...Object.keys(_providerMetadata),
    ...Object.keys(quotaSnapshots).map(quotaStatusProviderKey),
  ])].filter(shouldShowQuotaStatusProvider)
    .sort((a, b) => backendDisplayName(a).localeCompare(backendDisplayName(b)));
  const rows = backends
    .map(provider => {
    const snapshot = quotaSnapshotForProvider(provider);
    const q = snapshot || {
      backend: provider,
      status: quotaConfigFor(provider) ? 'unknown' : 'unsupported',
    };
    const accent = agentThemeColor(provider);
    let value = 'n/a';
    let detail = 'no quota integration';
    if (q.status === 'loaded') {
      value = q.displayText || (q.pct == null ? '—' : `${q.pct}%`);
      const reset = quotaTimeText(q.resetAt);
      detail = reset ? `resets in ${reset}` : (isBalanceGauge(q.backend) ? 'no reset' : (q.title || 'no reset'));
    } else if (q.status === 'error') {
      value = 'error';
      detail = q.text || 'unavailable';
    } else if (q.status === 'unknown') {
      value = '...';
      detail = 'loading';
    }
    const dedicatedClaude = gaugeTypeFor(provider) === 'claude' && _providerMetadata[provider]?.dedicated_login;
    const account = procClaudeAccounts.get(provider);
    const popupId = dedicatedClaude ? null : quotaConfigFor(provider)?.credsPopupId;
    const setup = popupId && ['claude', 'codex', 'cursor'].includes(gaugeTypeFor(provider));
    const needsSetup = quotaNeedsSetup(provider);
    const settingsLabel = needsSetup ? 'Set up usage' : 'Usage settings';
    const claudeNeedsAttention = dedicatedClaude && (q.status === 'error' || (!snapshot && needsSetup));
    const accountExpanded = !claudeNeedsAttention && typeof account === 'string';
    const accountLoading = !claudeNeedsAttention && typeof account === 'symbol';
    const claudeInfoLabel = claudeNeedsAttention ? 'Show Claude usage help'
      : accountExpanded ? 'Hide Claude Code account' : 'Show Claude Code account';
    if (claudeNeedsAttention) {
      value = '—';
      detail = '';
    } else if (!dedicatedClaude && needsSetup) {
      value = 'setup';
      detail = 'credentials required';
    }
    return `<div class="quota-status-row">
      <span class="quota-status-name"><span class="quota-status-dot" style="background:${accent}"></span><span class="quota-status-label">${escapeHtml(backendDisplayName(provider))}</span></span>
      <span class="quota-status-value">${value}</span>
      <span class="quota-status-detail">${escapeHtml(detail)}</span>
      ${dedicatedClaude ? `<button type="button" class="quota-setup-btn quota-account-btn" data-provider="${escapeHtml(provider)}" data-recovery="${claudeNeedsAttention}" aria-label="${claudeInfoLabel}" title="${claudeInfoLabel}"${accountLoading ? ' disabled aria-busy="true"' : ''}${claudeNeedsAttention ? '' : ` aria-expanded="${accountExpanded}"`}><span aria-hidden="true">ⓘ</span></button>` : ''}
      ${setup ? `<button type="button" class="quota-setup-btn" data-popup="${popupId}" aria-label="${settingsLabel}" title="${settingsLabel}"><span aria-hidden="true">⚙︎</span></button>` : ''}
      ${dedicatedClaude && accountExpanded ? `<span class="quota-account-detail" role="status">${escapeHtml(account)}</span>` : ''}
    </div>`;
  }).join('');

  if (!rows) return '';
  return `<div class="proc-section-label">Quotas</div>
    <div class="quota-status-list">${rows}</div>`;
}

function procStopButton(row) {
  return `<button class="proc-stop-btn" data-msgid="${row.msg_id || ''}" data-topic="${row.topic || ''}" data-agent="${row.agent || ''}">Stop</button>`;
}

function renderProcPopup(processes, queued) {
  const header = `<div class="proc-popup-header">
    <span class="settings-label">Status</span>
    <button id="proc-popup-close" type="button"><span class="close-desktop">Esc</span><span class="close-mobile">✕</span></button>
  </div>`;

  let body = renderQuotaStatus();
  const running = processes.filter(r => !isIdleProc(r));
  const idle = processes.filter(isIdleProc);
  if (!processes.length && !queued.length && !cachedWatchRows.length) {
    body += '<div class="proc-status-empty">No active processes or queued prompts.</div>';
  } else {
    if (running.length) {
      const rows = running.map(r => `
        <tr class="${r.msg_id ? 'proc-row-jumpable' : ''}" data-jump-msgid="${r.msg_id || ''}">
          <td><span class="proc-dot"></span>#${r.topic || '—'}@${r.agent || '—'}</td>
          <td class="proc-queue-preview">${r.prompt_preview || '—'}</td>
          <td>${formatRunningDuration(r)}</td>
          <td>${procStopButton(r)}</td>
        </tr>`).join('');
      body += `<div class="proc-section-label">Running</div>
        <table><thead><tr><th>Route</th><th>Prompt</th><th>Time</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    }
    if (queued.length) {
      const rows = queued.map(r => `
        <tr>
          <td>#${r.topic || '—'}@${r.agent || '—'}</td>
          <td class="proc-queue-preview">${r.prompt_preview || '—'}</td>
          <td><button class="proc-deq-btn" data-topic="${r.topic || ''}" data-pos="${r.position}" data-msgid="${r.msg_id || ''}">✕</button></td>
        </tr>`).join('');
      body += `<div class="proc-section-label">Queued</div>
        <table><thead><tr><th>Route</th><th>Prompt</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    }
    if (idle.length) {
      const rows = idle.map(r => `
        <tr>
          <td><span class="proc-dot proc-dot-idle"></span>#${r.topic || '—'}@${r.agent || '—'}</td>
          <td class="proc-queue-preview">${r.prompt_preview || 'warm session'}</td>
          <td>${formatIdleDuration(currentProcDuration(r, r.state_duration_s == null ? 'duration_s' : 'state_duration_s'))}</td>
          <td>${procStopButton(r)}</td>
        </tr>`).join('');
      body += `<div class="proc-section-label">Idle Live Sessions <span class="help-icon" data-tooltip="Idle sessions stay warm between prompts. Currently, only Claude Code supports the interactive-cli protocol that keeps them alive."><svg width="12" height="12" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7.5" cy="7.5" r="6.5"/><path d="M5.8 5.8a1.7 1.7 0 0 1 3.4 0c0 1.1-1.7 1.7-1.7 2.9"/><circle cx="7.5" cy="11" r="0.6" fill="currentColor" stroke="none"/></svg></span></div>
        <table><thead><tr><th>Route</th><th>Last prompt</th><th>Idle</th><th></th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    }
  }

  if (cachedWatchRows.length) {
    const rows = cachedWatchRows.map(w => {
      const route = w.flow_route || (w.agent ? `#${w.topic}@${w.agent}` : `#${w.topic} · Watch`);
      const status = !watchStatusFresh ? 'Offline' : w.status === 'proposed' ? 'Awaiting activation'
        : w.status === 'paused' ? 'Paused' : !w.monitoring ? 'Offline'
        : w.error ? 'Error' : w.polling ? 'Polling' : `Next ${Math.max(0, Math.ceil(w.next_poll - Date.now() / 1000))}s`;
      const job = w.latest_msg_id
        ? `<button class="proc-watch-job" data-msgid="${Number(w.latest_msg_id)}" title="Open latest job">${escapeHtml(w.latest_run_state || 'Open job')}</button>`
        : escapeHtml(w.latest_run_state || '—');
      return `<tr class="${w.monitor_msg_id ? 'proc-row-jumpable' : ''}" data-jump-msgid="${w.monitor_msg_id || ''}">
        <td>${escapeHtml(route)}</td>
        <td class="proc-queue-preview" title="${escapeHtml(w.target)}">${escapeHtml(w.target)}${w.instructions ? `<br><small>${escapeHtml(w.instructions)}</small>` : ''}</td>
        <td title="${escapeHtml(w.pause_reason || '')}">${status}</td>
        <td>${job}</td>
        <td>${w.status === 'active' ? `<button class="proc-watch-control proc-deq-btn" data-action="pause" data-watch-id="${escapeHtml(w.id)}" data-version="${w.version}" aria-label="Pause watch">Pause</button>` : ''}
        <button class="proc-watch-control proc-watch-stop proc-deq-btn" data-action="cancel" data-watch-id="${escapeHtml(w.id)}" data-version="${w.version}" title="Cancel watch" aria-label="Cancel watch">✕</button></td>
      </tr>`;
    }).join('');
    body += `<div class="proc-section-label">Monitoring (${cachedWatchRows.length})</div><table><thead><tr><th>Route</th><th>Target / prompt</th><th>Status</th><th>Last job</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  procStatusPopup.innerHTML = header + body;
  procStatusPopup.querySelectorAll('.quota-setup-btn[data-popup]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      procStatusPopup.classList.remove('open');
      if (btn.dataset.popup === 'quota-creds-popup') showClaudeWebMeterSetup();
      document.getElementById(btn.dataset.popup)?.classList.add('open');
    });
  });
  procStatusPopup.querySelectorAll('.quota-account-btn').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const provider = btn.dataset.provider;
      if (btn.dataset.recovery === 'true') {
        procStatusPopup.classList.remove('open');
        openClaudeMeterGuide(provider);
        return;
      }
      const account = procClaudeAccounts.get(provider);
      if (typeof account === 'symbol') return;
      if (procClaudeAccounts.delete(provider)) {
        renderProcPopup(cachedProcRows, cachedQueueRows);
        return;
      }
      const lookup = Symbol();
      procClaudeAccounts.set(provider, lookup);
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      let detail;
      try {
        const res = await fetch(`/quota/provider/${encodeURIComponent(provider)}/account`);
        const data = await res.json();
        if (!res.ok) throw new Error();
        const organization = data.organization === data.org_id ? data.org_id : `${data.organization} (${data.org_id})`;
        detail = `${data.email} · ${organization}`;
      } catch {
        detail = 'Claude Code account could not be verified.';
      }
      if (procClaudeAccounts.get(provider) !== lookup) return;
      if (procStatusPopup.classList.contains('open')) {
        procClaudeAccounts.set(provider, detail);
        renderProcPopup(cachedProcRows, cachedQueueRows);
      } else {
        procClaudeAccounts.delete(provider);
      }
    });
  });
  procStatusPopup.querySelectorAll('.proc-watch-control').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        const res = await fetch(`/watch-status/${encodeURIComponent(btn.dataset.watchId)}/${btn.dataset.action}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: Number(btn.dataset.version) }),
        });
        if (!res.ok) throw new Error('Unable to update watch. Refresh and retry.');
        await pollProcs();
      } catch (error) {
        btn.disabled = false;
        btn.textContent = 'Retry';
        btn.title = error.message;
      }
    });
  });

  procStatusPopup.querySelectorAll('.proc-watch-job').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      procStatusPopup.classList.remove('open');
      jumpToStatusMessage(Number(btn.dataset.msgid));
    });
  });

  procStatusPopup.querySelectorAll('.proc-stop-btn').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      btn.disabled = true; btn.textContent = '…';
      try {
        if (btn.dataset.msgid) {
          await cancelRealtimeMessage(
            parseInt(btn.dataset.msgid), btn.dataset.topic, btn.dataset.agent, 'status_popup_stop',
          );
          // This stop button can cancel a turn that has no live "thinking"
          // bubble watching it on screen (e.g. a background/idle session), so
          // nothing else refreshes its turn count — do it here too, same as
          // the in-bubble kill button and status-poll cancelled branch.
          if (btn.dataset.agent) refreshComposerSessionCount(btn.dataset.topic || 'default', btn.dataset.agent);
        } else {
          const b = { command: 'stop', topic: btn.dataset.topic, agent: btn.dataset.agent, source: 'status_popup_stop' };
          const response = await fetch('/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
          if (!response.ok) throw new Error('Unable to stop process.');
        }
        await pollProcs();
      } catch (error) {
        btn.disabled = false;
        btn.textContent = 'Retry';
        btn.title = error?.message || 'Unable to stop process.';
      }
    });
  });

  procStatusPopup.querySelectorAll('tr[data-jump-msgid]').forEach(row => {
    const msgId = parseInt(row.dataset.jumpMsgid, 10);
    if (!Number.isFinite(msgId)) return;
    row.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      procStatusPopup.classList.remove('open');
      jumpToStatusMessage(msgId);
    });
  });

  procStatusPopup.querySelectorAll('.proc-deq-btn:not(.proc-watch-control)').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      btn.disabled = true; btn.textContent = '…';
      const msgIdNum = btn.dataset.msgid ? parseInt(btn.dataset.msgid, 10) : null;
      const response = await fetch('/cmd', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(msgIdNum
          ? { command: 'deq', topic: btn.dataset.topic, msg_id: msgIdNum, source: 'status_popup_dequeue' }
          : { command: 'deq', topic: btn.dataset.topic, pos: parseInt(btn.dataset.pos, 10), source: 'status_popup_dequeue' }),
      });
      if (!response.ok) {
        btn.disabled = false;
        btn.textContent = 'Retry';
        return;
      }
      if (msgIdNum != null) liveQueuedTurnHandlers.get(msgIdNum)?.();
      await pollProcs();
    });
  });

  document.getElementById('proc-popup-close').addEventListener('click', e => {
    e.stopPropagation();
    procStatusPopup.classList.remove('open');
  });
}

let procPopupOpenedAt = 0;
const procClaudeAccounts = new Map();

function toggleProcPopup() {
  document.querySelectorAll('#quota-creds-popup, #codex-creds-popup, #cursor-creds-popup, #balance-max-popup').forEach(popup => popup.classList.remove('open'));
  const open = procStatusPopup.classList.toggle('open');
  if (open) {
    procPopupOpenedAt = Date.now();
    procClaudeAccounts.clear();
    renderProcPopup(cachedProcRows, cachedQueueRows);
    startProcPoll();
    for (const backend of Object.keys(_providerMetadata)) {
      if (quotaConfigFor(backend)) fetchQuotaForBackend(backend);
    }
  }
}

let cachedProcRows  = [];
let cachedQueueRows = [];
let cachedWatchRows = [];
let watchStatusLoading = false;
let watchStatusRefreshPending = false;
let watchStatusFresh = false;
let realtimeProcessStateReceived = false;

function applyRealtimeProcessState(processes, queued) {
  if (!Array.isArray(processes) && !Array.isArray(queued)) return;
  realtimeProcessStateReceived = true;
  // Invalidate an HTTP recovery poll that began before this newer socket
  // state arrived so its response cannot restore stale rows afterward.
  procPollSeq++;
  if (Array.isArray(processes)) {
    const receivedAt = Date.now();
    cachedProcRows = processes.map(row => ({ ...row, _realtimeReceivedAtMs: receivedAt }));
  }
  if (Array.isArray(queued)) cachedQueueRows = queued;
  updateProcStatusDot(cachedProcRows, cachedQueueRows);
  if (procStatusPopup.classList.contains('open')) renderProcPopup(cachedProcRows, cachedQueueRows);
  const hasActive = cachedProcRows.some(r => !isIdleProc(r));
  if (hasActive || cachedQueueRows.length || cachedWatchRows.length || procPollHolds > 0 || procStatusPopup.classList.contains('open')) {
    startProcPoll();
  } else {
    stopProcPoll();
  }
}

function releaseRealtimeProcessState() {
  if (!realtimeProcessStateReceived) return;
  realtimeProcessStateReceived = false;
  startProcPoll();
}

async function refreshWatchStatus() {
  if (watchStatusLoading) {
    watchStatusRefreshPending = true;
    return;
  }
  watchStatusRefreshPending = false;
  watchStatusLoading = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const visibleMonitors = [...document.querySelectorAll('.monitor-bubble[data-msg-id]')].map(b => b.dataset.msgId).slice(0, 100);
    const suffix = visibleMonitors.length ? `?include_messages=${visibleMonitors.join(',')}` : '';
    const res = await fetch(`/watch-status${suffix}`, { signal: controller.signal });
    if (!res.ok) throw new Error('Watch status unavailable');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('Invalid watch status');
    cachedWatchRows = rows.filter(w => ['active', 'paused', 'proposed'].includes(w.status));
    watchStatusFresh = true;
    for (const bubble of document.querySelectorAll('.monitor-bubble')) {
      const row = rows.find(w => w.id === bubble.dataset.monitorId);
      if (row) {
        bubble._monitorSnapshot = row;
        updateMonitorBubble(bubble, row);
      }
    }
  } catch {
    // Keep jobs available for inspection/cancellation, but never claim that a
    // cached snapshot proves monitoring is still healthy.
    watchStatusFresh = false;
    for (const bubble of document.querySelectorAll('.monitor-bubble')) {
      if (bubble._monitorSnapshot) updateMonitorBubble(bubble, bubble._monitorSnapshot, false);
    }
  } finally {
    clearTimeout(timeout);
    watchStatusLoading = false;
    if (watchStatusRefreshPending) queueMicrotask(() => refreshWatchStatus());
  }
  updateProcStatusDot(cachedProcRows, cachedQueueRows);
  if (procStatusPopup.classList.contains('open')) renderProcPopup(cachedProcRows, cachedQueueRows);
}

// Discovery must outlive process polling: another tab or CLI can activate a
// watch while this tab has no jobs and the status popup is closed.
setInterval(refreshWatchStatus, 15000);

async function pollProcs() {
  await refreshWatchStatus();
  if (realtimeProcessStateReceived) {
    if (procStatusPopup.classList.contains('open')) renderProcPopup(cachedProcRows, cachedQueueRows);
    const hasActive = cachedProcRows.some(r => !isIdleProc(r));
    if (!hasActive && !cachedQueueRows.length && !cachedWatchRows.length && procPollHolds === 0 && !procStatusPopup.classList.contains('open')) stopProcPoll();
    return;
  }
  const seq = ++procPollSeq;
  try {
    const [procRes, queueRes] = await Promise.all([fetch('/processes'), fetch('/queue')]);
    const [running, queued] = await Promise.all([procRes.json(), queueRes.json()]);
    if (seq !== procPollSeq) return;
    cachedProcRows  = running;
    cachedQueueRows = queued;
    updateProcStatusDot(cachedProcRows, cachedQueueRows);
    if (procStatusPopup.classList.contains('open')) renderProcPopup(cachedProcRows, cachedQueueRows);
    const hasActive = cachedProcRows.some(r => !isIdleProc(r));
    if (!hasActive && !cachedQueueRows.length && !cachedWatchRows.length && procPollHolds === 0 && !procStatusPopup.classList.contains('open')) stopProcPoll();
  } catch { /* ignore */ }
}

function startProcPoll({ hold = false } = {}) {
  if (hold) procPollHolds++;
  if (procPollInterval) return pollProcs();
  procPollInterval = setInterval(pollProcs, 3000);
  pollProcs();
}

function releaseProcPoll() {
  procPollHolds = Math.max(0, procPollHolds - 1);
  pollProcs();
}

function stopProcPoll() {
  if (!procPollInterval) return;
  clearInterval(procPollInterval);
  procPollInterval = null;
}

procStatusBtn.addEventListener('click', e => {
  e.stopPropagation();
  toggleProcPopup();
});

async function loadStats() {
  clearLoadError('stats');
  statsContent.innerHTML = '<div class="empty">Loading…</div>';
  _updateStatsBreakdownUi();

  if (!_statsPresetsLoaded) {
    _statsPresetsLoaded = true;
    await _loadStatsPresets({ applyDefault: true });
  }

  await fetch('/stats/filters').then(r => r.json()).then(data => {
    _renderStatsMultiMenu(document.getElementById('sf-agent-menu'), data.agents, statsFilters.agents, '@');
    _renderStatsMultiMenu(document.getElementById('sf-topic-menu'), data.topics, statsFilters.topics, '#');
    _updateStatsFilterLabels();
  }).catch(() => {});

  const params = _statsQueryParams({ includeTz: true });

  let rows;
  try {
    rows = await fetch(`/stats?${params}`).then(r => r.json());
  } catch {
    showLoadError(statsContent, 'stats', () => loadStats());
    return;
  }

  const chartWrap = document.getElementById('stats-chart-wrap');
  if (!rows.length) {
    statsContent.innerHTML = '<div class="empty">No results for the current filters. Try widening the time range or clearing agent/topic/route filters if you have usage history.</div>';
    _destroyChart();
    if (chartWrap) chartWrap.hidden = true;
    return;
  }

  if (chartWrap) chartWrap.hidden = false;

  if (statsBreakdown && !statsFilters.topics.length && statsBreakdown.startsWith('topic_')) {
    const sessionCount = statsBreakdown.endsWith('_session') ? _sessionTypesForFilter().length : 1;
    const topicLimit = Math.max(1, Math.floor(_STATS_BREAKDOWN_SERIES_BUDGET / (2 * sessionCount)));
    const defaultTopics = _topDimensionValues(rows, 'topic', topicLimit);
    if (defaultTopics.length) {
      statsFilters.topics = defaultTopics;
      _syncStatsTopicMenuSelection();
    }
  }

  if (statsBreakdown && !statsFilters.agents.length) {
    const topicCount = statsBreakdown.startsWith('topic_') ? Math.max(1, statsFilters.topics.length || 1) : 1;
    const sessionCount = statsBreakdown.endsWith('_session') ? _sessionTypesForFilter().length : 1;
    const agentLimit = statsBreakdown === 'agent' ? _STATS_BREAKDOWN_SERIES_BUDGET : Math.max(1, Math.floor(_STATS_BREAKDOWN_SERIES_BUDGET / (topicCount * sessionCount)));
    const defaultAgents = _topDimensionValues(rows, 'agent', agentLimit);
    if (defaultAgents.length) {
      statsFilters.agents = defaultAgents;
      _syncStatsAgentMenuSelection();
    }
  }

  _lastStatsRows = rows;
  _statsPage = 0;
  _updateStatsBreakdownUi();

  if (statsPeriod === 'turn') {
    renderTurnStats(rows);
    _renderChart(rows);
  } else if (statsBreakdown) {
    renderAgentBreakdownStats(rows);
    _renderBreakdownChart(rows);
  } else {
    renderTimeStats(rows);
    _renderChart(rows);
  }
  _applyStatsHighlight();
}

function renderTurnStats(rows) {
  const totals = _statsTotals(rows);
  const bodyRows = _statsPageSlice(rows).map(r => {
    return `<tr data-msg-ids="${escapeHtml(_statsTurnMessageIds(r).join(','))}">
      <td class="stats-col-compact stats-time-col">${_turnTimeLabel(r.period)}</td>
      <td class="stats-col-compact stats-route-col">${escapeHtml(_turnRouteLabel(r))}</td>
      ${_statsMeasureCells(r)}
    </tr>`;
  }).join('');

  // The mobile layout squeezes measure columns to fit the viewport width,
  // which works fine for a small handful but crushes columns unreadably
  // once several more measures are selected — past that count, let the table
  // grow past the viewport and scroll instead of shrinking every column.
  // This must NOT be compared against DEFAULT_STATS_MEASURES.length: that
  // list is the rich Deep Dive default (11 measures) and is already past
  // the point columns stay readable when squeezed to 100% width.
  const visibleMeasureCount = STATS_TABLE_MEASURES.filter(m => _statsMeasureSelected(m.key)).length;
  const wideClass = visibleMeasureCount > _STATS_TURN_TABLE_COMPACT_LIMIT ? ' stats-turn-table-wide' : '';

  _setStatsTable(`<table class="stats-turn-table${wideClass}">
    <thead><tr>
      <th class="stats-col-compact stats-time-col">Time</th>
      <th class="stats-col-compact stats-route-col">Route</th>
      ${_statsMeasureHeaders()}
    </tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr>
      <td class="stats-col-compact stats-time-col">Total</td>
      <td class="stats-col-compact stats-route-col"></td>
      ${_statsMeasureTotals(totals)}
    </tr></tfoot>
  </table>`);
  _statsAppendPager(rows.length);
}

function renderTimeStats(rows) {
  // Sticky column classes: time column is always frozen; turns column is
  // frozen when it is the first selected measure.
  const firstMeasure = _statsSelectedMeasures()[0];
  const freezeTurns = firstMeasure && firstMeasure.key === 'turns';
  const extra = {
    colClass: function (m, i) {
      if (i === 0 && freezeTurns) return 'stats-sticky-left';
      return '';
    },
  };

  const totals = _statsTotals(rows);
  const bodyRows = _statsPageSlice(rows).map(r => {
    return `<tr data-msg-ids="${escapeHtml(_statsTurnMessageIds(r).join(','))}">
      <td class="stats-time-col">${_statsPeriodLabel(r.period)}</td>
      ${_statsMeasureCells(r, extra)}
    </tr>`;
  }).join('');

  _setStatsTable(`<table class="stats-time-table">
    <thead><tr>
      <th class="stats-time-col">${statsPeriod === 'hourly' ? 'Hour' : statsPeriod === 'weekly' ? 'Week' : 'Date'}</th>
      ${_statsMeasureHeaders(extra)}
    </tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr>
      <td class="stats-time-col">Total</td>${_statsMeasureTotals(totals, extra)}
    </tr></tfoot>
  </table>`);
  _statsAppendPager(rows.length);
}

function renderTopicStats(rows) {
  const totals = _statsTotals(rows);
  const bodyRows = _statsPageSlice(rows).map(r => {
    return `<tr>
      <td>#${escapeHtml(r.topic)}</td>
      ${_statsMeasureCells(r)}
    </tr>`;
  }).join('');

  _setStatsTable(`<table>
    <thead><tr>
      <th>Topic</th>
      ${_statsMeasureHeaders()}
    </tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr>
      <td>Total</td>${_statsMeasureTotals(totals)}
    </tr></tfoot>
  </table>`);
  _statsAppendPager(rows.length);
}

function renderAgentStats(rows) {
  const totals = _statsTotals(rows);
  const bodyRows = _statsPageSlice(rows).map(r => {
    return `<tr>
      <td>${escapeHtml(r.agent)}</td>
      ${_statsMeasureCells(r)}
    </tr>`;
  }).join('');

  _setStatsTable(`<table>
    <thead><tr>
      <th>Agent</th>
      ${_statsMeasureHeaders()}
    </tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr>
      <td>Total</td>${_statsMeasureTotals(totals)}
    </tr></tfoot>
  </table>`);
  _statsAppendPager(rows.length);
}

function renderAgentBreakdownStats(rows) {
  const pivot = _breakdownPivot(rows);
  const metric = statsChartY1;
  const totalExplicit = {};
  for (const key of pivot.selected) totalExplicit[key] = 0;
  let totalMisc = pivot.canSumTotals ? 0 : null;
  let grandTotal = pivot.canSumTotals ? 0 : null;
  if (pivot.canSumTotals) {
    for (const row of pivot.periodRows) {
      for (const key of pivot.selected) totalExplicit[key] += row.values[key] || 0;
      totalMisc += row.misc || 0;
      grandTotal += row.total || 0;
    }
  }
  const hasMisc = pivot.canSumTotals;
  const totalText = pivot.canSumTotals ? null : '—';
  const headers = pivot.selected.map(key => {
    const label = pivot.labels.get(key) || key;
    return `<th class="stats-series-col" aria-label="${escapeHtml(label)}">${escapeHtml(label)}</th>`;
  }).join('');
  const miscTitle = pivot.overflowCount ? `Includes ${pivot.overflowCount} hidden selected series plus unselected matching data` : 'Unselected matching data';
  const miscHeader = hasMisc ? `<th class="stats-misc-col" title="${escapeHtml(miscTitle)}">Misc</th>` : '';
  const bodyRows = _statsPageSlice(pivot.periodRows).map(row => {
    const cells = pivot.selected
      .map(key => `<td class="stats-series-col">${_formatStatsMetricValue(row.values[key] || 0, metric)}</td>`)
      .join('');
    return `<tr>
      <td class="stats-sticky-left">${_statsPeriodLabel(row.period)}</td>
      ${cells}
      ${hasMisc ? `<td class="stats-misc-col">${_formatStatsMetricValue(row.misc || 0, metric)}</td>` : ''}
      <td class="stats-sticky-right stats-total-col">${pivot.canSumTotals ? _formatStatsMetricValue(row.total || 0, metric) : totalText}</td>
    </tr>`;
  }).join('');
  const totalCells = pivot.selected
    .map(key => `<td class="stats-series-col">${pivot.canSumTotals ? _formatStatsMetricValue(totalExplicit[key] || 0, metric) : totalText}</td>`)
    .join('');

  _setStatsTable(`<table class="stats-breakdown-table${hasMisc ? ' has-misc' : ''}">
    <thead><tr>
      <th class="stats-sticky-left">${_statsBreakdownAxisLabel(statsPeriod === 'hourly' ? 'Hour' : statsPeriod === 'weekly' ? 'Week' : 'Date', 'name')}</th>
      ${headers}
      ${miscHeader}
      <th class="stats-sticky-right stats-total-col">Total</th>
    </tr></thead>
    <tbody>${bodyRows}</tbody>
    <tfoot><tr>
      <td class="stats-sticky-left">${_statsBreakdownAxisLabel('Total', 'total')}</td>
      ${totalCells}
      ${hasMisc ? `<td class="stats-misc-col">${_formatStatsMetricValue(totalMisc, metric)}</td>` : ''}
      <td class="stats-sticky-right stats-total-col">${pivot.canSumTotals ? _formatStatsMetricValue(grandTotal, metric) : totalText}</td>
    </tr></tfoot>
  </table>`);
  _bindStatsBreakdownSort();
  _statsAppendPager(pivot.periodRows.length);
}


function initStats() {
  statsContent.addEventListener('click', e => {
    const btn = e.target.closest('.stats-turn-link[data-turn-ids]');
    if (!btn || !statsContent.contains(btn)) return;
    e.stopPropagation();
    const ids = String(btn.dataset.turnIds || '')
      .split(',')
      .map(id => parseInt(id, 10))
      .filter(Number.isFinite);
    showStatsTurnsPopup(btn, ids);
  });

  document.getElementById('sf-period').addEventListener('change', e => {
    const prevPeriod = statsPeriod;
    statsPeriod = e.target.value;
    _syncStatsDayOptions(statsPeriod);
    let measuresChanged = false;
    if (statsPeriod === 'turn' && prevPeriod !== 'turn') {
      if (statsBreakdown) {
        statsBreakdown = '';
        document.getElementById('sf-breakdown').value = '';
      }
      // Every row is exactly one session in this view, so start sessions off.
      // Keep turns on because that column links to the underlying response.
      const removedSessions = _statsMeasures.delete('sessions');
      const addedDuration = !_statsMeasures.has('duration');
      if (addedDuration) {
        _statsMeasures.add('duration');
        _statsDurationAutoAddedForTurn = true;
      }
      measuresChanged = removedSessions || addedDuration;
      if (statsChartY1 === 'turns') {
        statsChartY1 = _firstSelectedNonTurnMeasure();
        statsChartAggY1 = _normalizeStatsAgg(statsChartY1, statsChartAggY1);
      }
    } else if (statsPeriod !== 'turn' && prevPeriod === 'turn') {
      _statsMeasures.add('sessions');
      _statsMeasures.add('turns');
      if (_statsDurationAutoAddedForTurn) _statsMeasures.delete('duration');
      _statsDurationAutoAddedForTurn = false;
      measuresChanged = true;
    }
    if (measuresChanged) {
      document.querySelectorAll('#sf-measures-menu input[type="checkbox"]').forEach(input => {
        input.checked = _statsMeasures.has(input.value);
      });
      _updateStatsMeasureLabel();
    }
    _syncStatsChartMetricSelects();
    _updateStatsBreakdownUi();
    _markStatsPresetDirty();
    loadStats();
  });

  document.getElementById('sf-days').addEventListener('change', e => {
    statsFilters.days = parseInt(e.target.value);
    _markStatsPresetDirty();
    loadStats();
  });

  document.getElementById('sf-adhoc').addEventListener('change', e => {
    statsFilters.adhoc = e.target.value;
    _updateStatsFilterLabels();
    _markStatsPresetDirty();
    loadStats();
  });

  document.getElementById('sf-flow').addEventListener('change', e => {
    statsFilters.flow = e.target.value;
    _updateStatsFilterLabels();
    _markStatsPresetDirty();
    loadStats();
  });

  const anchorWrap = document.getElementById('sf-anchor-filter');
  const anchorToggle = document.getElementById('sf-anchor-toggle');
  const anchorMenu = document.getElementById('sf-anchor-menu');
  const anchorInput = document.getElementById('sf-anchor-input');
  anchorToggle.addEventListener('click', e => {
    e.stopPropagation();
    const open = anchorMenu.hidden;
    if (open) anchorInput.value = _isoToLocalInputValue(statsFilters.anchor || new Date().toISOString());
    anchorMenu.hidden = !open;
    anchorToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  document.getElementById('sf-anchor-apply').addEventListener('click', e => {
    e.stopPropagation();
    if (!anchorInput.value) return;
    const parsed = _localAnchorInputToIso(anchorInput.value);
    if (!parsed) return;
    statsFilters.anchor = parsed;
    anchorMenu.hidden = true;
    anchorToggle.setAttribute('aria-expanded', 'false');
    _updateStatsAnchorLabel();
    _markStatsPresetDirty();
    loadStats();
  });
  document.getElementById('sf-anchor-clear').addEventListener('click', e => {
    e.stopPropagation();
    statsFilters.anchor = null;
    anchorMenu.hidden = true;
    anchorToggle.setAttribute('aria-expanded', 'false');
    _updateStatsAnchorLabel();
    _markStatsPresetDirty();
    loadStats();
  });

  const filterMenus = [
    { wrap: document.getElementById('sf-topic-filter'), toggle: document.getElementById('sf-topic-toggle'), menu: document.getElementById('sf-topic-menu'), key: 'topics' },
    { wrap: document.getElementById('sf-agent-filter'), toggle: document.getElementById('sf-agent-toggle'), menu: document.getElementById('sf-agent-menu'), key: 'agents' },
    { wrap: document.getElementById('sf-status-filter'), toggle: document.getElementById('sf-status-toggle'), menu: document.getElementById('sf-status-menu'), key: 'status' },
  ];
  filterMenus.forEach(({ toggle, menu, key }) => {
    toggle.addEventListener('click', e => {
      e.stopPropagation();
      const open = menu.hidden;
      menu.hidden = !open;
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.addEventListener('change', e => {
      if (!e.target.matches('input[type="checkbox"]')) return;
      statsFilters[key] = [...menu.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value);
      _updateStatsFilterLabels();
      _markStatsPresetDirty();
      loadStats();
    });
  });

  document.getElementById('sf-breakdown').addEventListener('change', e => {
    statsBreakdown = e.target.value;
    _statsBreakdownColumnSort = { mode: 'name', dir: 'asc' };
    e.target.value = statsBreakdown;
    _markStatsPresetDirty();
    if (statsBreakdown) {
      // Breakdown series are dimension values (topic/agent), not metrics —
      // only the primary (Y1) metric applies while it's active.
      statsChartExtra = [];
      _renderStatsChartExtraRows();
    } else {
      _resetStatsDimensionFilters();
    }
    _syncStatsChartMetricSelects();
    _updateStatsMeasureLabel();
    loadStats();
  });

  const measures = document.getElementById('sf-measures');
  const measuresToggle = document.getElementById('sf-measures-toggle');
  const measuresMenu = document.getElementById('sf-measures-menu');
  measuresToggle.addEventListener('click', e => {
    e.stopPropagation();
    if (measuresToggle.disabled) return;
    const open = measuresMenu.hidden;
    measuresMenu.hidden = !open;
    measuresToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  measuresMenu.querySelectorAll('input[type="checkbox"]').forEach(input => {
    input.addEventListener('change', () => {
      if (input.value === 'duration') _statsDurationAutoAddedForTurn = false;
      if (input.checked) _statsMeasures.add(input.value);
      else _statsMeasures.delete(input.value);
      _markStatsPresetDirty();
      _updateStatsMeasureLabel();
      _rerenderStats();
    });
  });
  document.addEventListener('click', e => {
    if (!measures.contains(e.target)) {
      measuresMenu.hidden = true;
      measuresToggle.setAttribute('aria-expanded', 'false');
    }
    if (!anchorWrap.contains(e.target)) {
      anchorMenu.hidden = true;
      anchorToggle.setAttribute('aria-expanded', 'false');
    }
    filterMenus.forEach(({ wrap, toggle, menu }) => {
      if (!wrap.contains(e.target)) {
        menu.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
      }
    });
  });
  _updateStatsFilterLabels();
  _updateStatsMeasureLabel();
  _updateStatsAnchorLabel();
  _syncStatsChartAggControls();

  const extraWrap = document.getElementById('sc-extra');
  extraWrap.addEventListener('change', e => {
    const row = e.target.closest('.sc-series-popover');
    if (!row) return;
    const i = Number(row.dataset.index);
    const entry = _statsChartEntry(i);
    if (!entry) return;
    if (e.target.classList.contains('sc-extra-metric')) {
      const prevMetric = entry.metric;
      const prevAgg = entry.agg;
      entry.metric = e.target.value;
      entry.agg = prevAgg === _defaultStatsAgg(prevMetric)
        ? _defaultStatsAgg(entry.metric)
        : _normalizeStatsAgg(entry.metric, prevAgg);
      // Same-metric chips (e.g. P50/P95 of one measure) almost always belong
      // on the same axis — align to an existing chip with that metric first.
      const match = _statsChartSeries().find((s, j) => j !== i && s.metric === entry.metric);
      if (match) entry.axis = match.axis;
    } else if (e.target.classList.contains('sc-extra-agg')) {
      entry.agg = e.target.value;
    } else {
      return;
    }
    _updateStatsChartEntry(i, entry);
    _renderStatsChartExtraRows();
    _markStatsPresetDirty();
    loadStats();
  });
  extraWrap.addEventListener('click', e => {
    e.stopPropagation();
    const remove = e.target.closest('.sc-series-remove');
    if (remove) {
      const pill = remove.closest('.sc-series-pill-wrap');
      const i = Number(pill?.dataset.index);
      _removeStatsChartEntry(i);
      _renderStatsChartExtraRows();
      _markStatsPresetDirty();
      _rerenderStats();
      return;
    }
    const pill = e.target.closest('.sc-series-pill');
    if (pill) {
      const i = Number(pill.closest('.sc-series-pill-wrap')?.dataset.index);
      statsChartEditIndex = statsChartEditIndex === i ? null : i;
      _renderStatsChartExtraRows();
      return;
    }
    const popover = e.target.closest('.sc-series-popover');
    if (!popover) return;
    const i = Number(popover.dataset.index);
    const entry = _statsChartEntry(i);
    if (!entry) return;
    if (e.target.classList.contains('sc-extra-axis')) {
      if (i === 0) return;
      entry.axis = entry.axis === 'y2' ? 'y1' : 'y2';
      _updateStatsChartEntry(i, entry);
      _renderStatsChartExtraRows();
      _markStatsPresetDirty();
      _rerenderStats();
    }
  });

  document.getElementById('sc-add-series').addEventListener('click', () => {
    const keys = _statsChartMetricKeys();
    const used = new Set(_statsChartSeries().map(s => s.metric));
    const metric = keys.find(key => !used.has(key)) || keys[0] || 'turns';
    const match = _statsChartSeries().find(s => s.metric === metric);
    statsChartExtra.push({ metric, agg: _defaultStatsAgg(metric), axis: match ? match.axis : 'y1' });
    statsChartEditIndex = _statsChartSeries().length - 1;
    _renderStatsChartExtraRows();
    _markStatsPresetDirty();
    loadStats();
  });
  document.addEventListener('click', e => {
    if (statsChartEditIndex == null) return;
    if (extraWrap.contains(e.target) || document.getElementById('sc-add-series')?.contains(e.target)) return;
    statsChartEditIndex = null;
    _renderStatsChartExtraRows();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || statsChartEditIndex == null) return;
    statsChartEditIndex = null;
    _renderStatsChartExtraRows();
  });

  document.getElementById('stats-preset-select')?.addEventListener('change', e => {
    if (e.target.value === '__overall') {
      _activeStatsPresetId = null;
      _applyStatsState(_overallStatsState());
      _renderStatsPresetControls();
      loadStats();
      return;
    }
    if (e.target.value === '__deepdive') {
      _activeStatsPresetId = null;
      _applyStatsState(_deepDiveStatsState());
      _renderStatsPresetControls();
      loadStats();
      return;
    }
    const preset = _statsPresets.find(item => String(item.id) === e.target.value);
    if (!preset) {
      _renderStatsPresetControls();
      return;
    }
    _activeStatsPresetId = preset.id;
    _applyStatsState(preset.state);
    _renderStatsPresetControls();
    loadStats();
  });
  document.getElementById('stats-preset-save')?.addEventListener('click', () => _saveStatsPreset());

  document.getElementById('stats-preset-default')?.addEventListener('click', () => _saveStatsPreset({ makeDefault: true }));
  document.getElementById('stats-preset-reset')?.addEventListener('click', () => {
    // "Reset to default view" means whatever is actually marked default
    // (custom preset, Overview, or Deep Dive) — not hardcoded to Deep Dive.
    // Falls back to Deep Dive only when nothing is marked default at all.
    const def = _defaultStatsPreset();
    _activeStatsPresetId = def ? def.id : null;
    _applyStatsState(def ? def.state : _deepDiveStatsState());
    _renderStatsPresetControls();
    loadStats();
  });
  document.getElementById('stats-preset-delete')?.addEventListener('click', async () => {
    if (!_activeStatsPresetId) return;
    await fetch(`/stats/filter-presets/${_activeStatsPresetId}`, { method: 'DELETE' });
    _activeStatsPresetId = null;
    await _loadStatsPresets();
    const def = _defaultStatsPreset();
    _activeStatsPresetId = def ? def.id : null;
    _applyStatsState(def ? def.state : _deepDiveStatsState());
    _renderStatsPresetControls();
    loadStats();
  });

  // Static HTML checkbox markup is just an authoring convenience — the JS
  // defaults in _statsMeasures are the source of truth, and _applyStatsState
  // only runs here if a saved default preset exists. Sync unconditionally so
  // a fresh install (no presets) can't drift from what's actually checked.
  document.querySelectorAll('#sf-measures-menu input[type="checkbox"]').forEach(input => {
    input.checked = _statsMeasures.has(input.value);
  });
  const periodSel = document.getElementById('sf-period');
  if (periodSel) periodSel.value = statsPeriod;
  _syncStatsDayOptions(statsPeriod);
  _updateStatsMeasureLabel();
  _syncStatsChartMetricSelects();
  // Populate the preset dropdown immediately so it's never empty.
  _renderStatsPresetControls();
}

// ── topic manager ─────────────────────────────────────────────────────────────

let _topicsManageCache = null;
let _topicsManageCachePromise = null;
const _topicsExpanded = new Set();
let _topicDeleteTarget = null;
let _topicsSort = { col: 'last_at', dir: 'desc' };

function invalidateTopicsManageCache() {
  _topicsManageCache = null;
}

async function _managedTopics() {
  if (_topicsManageCache) return _topicsManageCache;
  if (!_topicsManageCachePromise) {
    _topicsManageCachePromise = fetch('/topics/manage?include_hidden=true')
      .then(r => r.json())
      .then(data => { _topicsManageCache = data; return data; })
      .finally(() => { _topicsManageCachePromise = null; });
  }
  return _topicsManageCachePromise;
}

function _topicStatusBadges(topic) {
  const badges = [];
  if (topic.last_at) badges.push(`<span class="topic-badge time">${escapeHtml(fmtTime(topic.last_at))}</span>`);
  if (topic.active) badges.push('<span class="topic-badge live">live</span>');
  if (topic.queue_depth > 0) badges.push(`<span class="topic-badge">queue ${topic.queue_depth}</span>`);
  if (topic.hidden) badges.push('<span class="topic-badge hidden">hidden</span>');
  return badges.join('');
}

function _topicAgentDisplay(agentName, backendFallback = null) {
  if (!agentName) return '<span class="col-default">no agent</span>';
  return `<span class="ac-agent"${_agentStyleAttr(agentName, backendFallback)}>@${escapeHtml(agentName)}</span>`;
}

function _renderTopicAgents(topic) {
  const agents = topic.agents || [];
  if (!agents.length) {
    return `<div class="topic-agent-row"><div class="topic-agent-main"><span class="col-default">No agent lanes yet</span></div></div>`;
  }
  let html = '';
  for (const lane of agents) {
    const backend = lane.last_backend || topic.last_backend || null;
    const isDefaultTopic = topic.name === 'default';
    const sessionPrompt = lane.last_prompt ? escapeHtml(truncate(lane.last_prompt, 120)) : '<span class="col-default">No session prompt</span>';
    const sessionLaneTime = (lane.last_session_at || lane.last_at) ? `<span class="topic-badge time">${escapeHtml(fmtTime(lane.last_session_at || lane.last_at))}</span>` : '';
    const adhocLaneTime = (lane.last_adhoc_at || lane.last_at) ? `<span class="topic-badge time">${escapeHtml(fmtTime(lane.last_adhoc_at || lane.last_at))}</span>` : '';
    // Default topic: skip session lane if no session history — adhoc is the normal mode there
    if (isDefaultTopic && !lane.last_prompt) {
      if (lane.last_adhoc_prompt) {
        html += `
        <div class="topic-agent-row adhoc" data-topic="${escapeHtml(topic.name)}" data-agent="${escapeHtml(lane.agent)}" data-adhoc="1">
          <div class="topic-agent-main">
            <span class="topic-agent-label">${_topicAgentDisplay(lane.agent, backend)}!${lane.adhoc_turns > 0 ? ` <span class="topic-turn-count">${lane.adhoc_turns}</span>` : ''}</span>
          </div>
          <div class="topic-prompt">${escapeHtml(truncate(lane.last_adhoc_prompt, 120))}</div>
          <div class="topic-meta">
            <span class="topic-badge">adhoc</span>
            ${adhocLaneTime}
            <button class="topic-btn" data-topic-open="${escapeHtml(topic.name)}" data-agent-open="${escapeHtml(lane.agent)}" data-adhoc-open="1" type="button">Open</button>
          </div>
        </div>`;
      }
      continue;
    }
    // Session lane: always show, but Delete only if there's actual session history
    const sessionTurns = lane.session_turns || 0;
    const liveTurns = lane.live_turns || 0;
    const liveBadge = liveTurns > 0 ? ` <span class="topic-turn-count live" title="turns in current session">${liveTurns} now</span>` : '';
    const turnCount = sessionTurns > 0 ? ` <span class="topic-turn-count">${sessionTurns}</span>${liveBadge}` : liveBadge;
    html += `
      <div class="topic-agent-row" data-topic="${escapeHtml(topic.name)}" data-agent="${escapeHtml(lane.agent)}" data-adhoc="0">
        <div class="topic-agent-main">
          <span class="topic-agent-label">${_topicAgentDisplay(lane.agent, backend)}${turnCount}</span>
        </div>
        <div class="topic-prompt">${sessionPrompt}</div>
        <div class="topic-meta">
          ${sessionLaneTime}
          <button class="topic-btn" data-topic-open="${escapeHtml(topic.name)}" data-agent-open="${escapeHtml(lane.agent)}" data-adhoc-open="0" type="button">Open</button>
          ${lane.last_prompt ? `<button class="topic-btn danger" data-agent-del-topic="${escapeHtml(topic.name)}" data-agent-del-agent="${escapeHtml(lane.agent)}" data-agent-del-adhoc="0" type="button">Delete</button>` : ''}
        </div>
      </div>`;
    if (lane.last_adhoc_prompt) {
      // Adhoc lane on default topic: no Delete — use topic-level Clear instead
      html += `
        <div class="topic-agent-row adhoc" data-topic="${escapeHtml(topic.name)}" data-agent="${escapeHtml(lane.agent)}" data-adhoc="1">
          <div class="topic-agent-main">
            <span class="topic-agent-label">${_topicAgentDisplay(lane.agent, backend)}!${lane.adhoc_turns > 0 ? ` <span class="topic-turn-count">${lane.adhoc_turns}</span>` : ''}</span>
          </div>
          <div class="topic-prompt">${escapeHtml(truncate(lane.last_adhoc_prompt, 120))}</div>
          <div class="topic-meta">
            <span class="topic-badge">adhoc</span>
            ${adhocLaneTime}
            <button class="topic-btn" data-topic-open="${escapeHtml(topic.name)}" data-agent-open="${escapeHtml(lane.agent)}" data-adhoc-open="1" type="button">Open</button>
            ${!isDefaultTopic ? `<button class="topic-btn danger" data-agent-del-topic="${escapeHtml(topic.name)}" data-agent-del-agent="${escapeHtml(lane.agent)}" data-agent-del-adhoc="1" type="button">Delete</button>` : ''}
          </div>
        </div>`;
    }
  }
  return html;
}

function _topicRootName(name) {
  return String(name || 'default').split('.', 1)[0] || 'default';
}

function _topicCompare(a, b) {
  let cmp;
  if (_topicsSort.col === 'name') {
    cmp = a.name.localeCompare(b.name);
  } else if (_topicsSort.col === 'turns') {
    cmp = (a.total_turns || 0) - (b.total_turns || 0);
  } else {
    const ta = a.last_at || '';
    const tb = b.last_at || '';
    cmp = ta < tb ? -1 : ta > tb ? 1 : 0;
  }
  return _topicsSort.dir === 'asc' ? cmp : -cmp;
}

function _nestedTopicRows(sortedTopics, allTopics) {
  const allByName = new Map((allTopics || []).map(topic => [topic.name, topic]));
  const listed = new Set(sortedTopics.map(topic => topic.name));
  const roots = [];
  const childrenByRoot = new Map();
  for (const topic of sortedTopics) {
    const root = _topicRootName(topic.name);
    if (root !== topic.name && allByName.has(root)) {
      if (!childrenByRoot.has(root)) childrenByRoot.set(root, []);
      childrenByRoot.get(root).push(topic);
    } else {
      roots.push(topic);
    }
  }
  for (const [root, children] of childrenByRoot) {
    if (!listed.has(root)) roots.push(allByName.get(root));
  }
  roots.sort(_topicCompare);
  const rows = [];
  for (const root of roots) {
    rows.push({ topic: root, subtopic: false });
    const children = (childrenByRoot.get(root.name) || []).sort(_topicCompare);
    children.forEach(topic => rows.push({ topic, subtopic: true }));
  }
  return rows;
}

function _renderTopicRows(topic, opts = {}) {
  const subtopic = !!opts.subtopic;
  const expanded = _topicsExpanded.has(topic.name);
  const prompt = topic.last_prompt ? escapeHtml(truncate(topic.last_prompt, 120)) : '<span class="col-default">No prompt yet</span>';
  const memoryLabel = topic.memory?.exists ? 'Memory' : 'Add memory';
  const hideLabel = topic.name !== 'default' ? (topic.hidden ? 'Show' : 'Hide') : '';
  return `
    <div class="topic-row${topic.hidden ? ' hidden' : ''}${expanded ? ' expanded' : ''}${subtopic ? ' subtopic' : ''}" data-topic="${escapeHtml(topic.name)}">
      <div class="topic-main">
        <span class="topic-caret">${expanded ? '▾' : '▸'}</span>
        <span class="topic-identity"><span class="topic-name">#${escapeHtml(topic.name)}</span>${topic.total_turns > 0 ? `<span class="topic-turn-count">${topic.total_turns}</span>` : ''}</span>
      </div>
      <div class="topic-prompt">${prompt}</div>
      <div class="topic-meta">
        ${_topicStatusBadges(topic)}
        <button class="topic-btn" data-topic-open="${escapeHtml(topic.name)}" type="button">Open</button>
        ${subtopic ? '' : `<button class="topic-btn" data-topic-memory="${escapeHtml(topic.name)}" type="button">${memoryLabel}</button>`}
        ${topic.name !== 'default' ? `<button class="topic-btn" data-topic-hide="${escapeHtml(topic.name)}" data-hidden="${topic.hidden ? '1' : '0'}" type="button">${hideLabel}</button>` : ''}
        <button class="topic-btn danger" data-topic-delete="${escapeHtml(topic.name)}" type="button">${topic.name === 'default' ? 'Clear' : 'Delete'}</button>
      </div>
    </div>
    <div class="topic-agents${subtopic ? ' subtopic' : ''}"${expanded ? '' : ' hidden'}>${_renderTopicAgents(topic)}</div>`;
}

async function loadTopicsView() {
  clearLoadError('topics');
  const listEl = document.getElementById('topics-list');
  const countEl = document.getElementById('topics-count');
  const searchEl = document.getElementById('topics-search');
  if (!listEl) return;
  if (!_topicsManageCache) listEl.innerHTML = '<div class="topics-empty">Loading…</div>';
  let topics;
  try {
    topics = await _managedTopics();
  } catch {
    showLoadError(listEl, 'topics', () => loadTopicsView());
    if (countEl) countEl.textContent = '';
    return;
  }

  const q = (searchEl?.value || '').trim().toLowerCase();
  const filtered = q ? topics.filter(t => t.name.toLowerCase().includes(q)) : topics;
  if (countEl) countEl.textContent = `${filtered.length} / ${topics.length}`;
  if (!filtered.length) {
    listEl.innerHTML = '<div class="topics-empty">No topics found.</div>';
    return;
  }

  const sorted = [...filtered].sort(_topicCompare);
  const rows = _nestedTopicRows(sorted, topics);

  listEl.innerHTML = rows.map(row => _renderTopicRows(row.topic, { subtopic: row.subtopic })).join('');
  _updateTopicsSortBar();
  bindTopicsView();
}

function bindTopicsView() {
  const listEl = document.getElementById('topics-list');
  listEl.querySelectorAll('.topic-row').forEach(row => {
    row.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      const topic = row.dataset.topic;
      const expanded = row.classList.toggle('expanded');
      const caret = row.querySelector('.topic-caret');
      if (caret) caret.textContent = expanded ? '▾' : '▸';
      if (expanded) _topicsExpanded.add(topic);
      else _topicsExpanded.delete(topic);
      const agentsEl = row.nextElementSibling;
      if (agentsEl?.classList.contains('topic-agents')) agentsEl.hidden = !expanded;
    });
  });
  listEl.querySelectorAll('[data-topic-open]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const topic = btn.dataset.topicOpen;
      const agent = btn.dataset.agentOpen || null;
      const adhoc = btn.dataset.adhocOpen === '1';
      if (agent) filterByAgent(topic, agent, adhoc);
      else filterByTopic(topic);
      navigateViewFromHistoryAnchor('topics', 'chat');
    });
  });
  listEl.querySelectorAll('[data-topic-memory]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openMemoryEditor(btn.dataset.topicMemory);
    });
  });
  listEl.querySelectorAll('[data-topic-hide]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const topic = btn.dataset.topicHide;
      const nextHidden = btn.dataset.hidden !== '1';
      btn.disabled = true;
      try {
        const res = await fetch(`/topics/${encodeURIComponent(topic)}/hidden`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hidden: nextHidden }),
        });
        if (!res.ok) return;
        invalidateTopicsCache();
        invalidateTopicsManageCache();
        loadTopicsView();
      } finally {
        btn.disabled = false;
      }
    });
  });
  listEl.querySelectorAll('[data-topic-delete]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openTopicDeleteModal(btn.dataset.topicDelete);
    });
  });
  listEl.querySelectorAll('[data-agent-del-topic]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openAgentDeleteModal(btn.dataset.agentDelTopic, btn.dataset.agentDelAgent, btn.dataset.agentDelAdhoc === '1');
    });
  });
}

function _updateTopicsSortBar() {
  document.querySelectorAll('[data-topics-sort]').forEach(btn => {
    const col = btn.dataset.topicsSort;
    const arrow = btn.querySelector('.sort-arrow');
    const active = _topicsSort.col === col;
    btn.classList.toggle('active', active);
    if (arrow) arrow.textContent = active ? (_topicsSort.dir === 'asc' ? '↑' : '↓') : '↕';
  });
}

function initTopicsView() {
  const searchEl = document.getElementById('topics-search');
  if (searchEl) searchEl.addEventListener('input', () => loadTopicsView());

  document.querySelectorAll('[data-topics-sort]').forEach(btn => {
    btn.addEventListener('click', () => {
      const col = btn.dataset.topicsSort;
      if (_topicsSort.col === col) {
        _topicsSort.dir = _topicsSort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        _topicsSort = { col, dir: col === 'name' ? 'asc' : 'desc' };  // name→asc, last_at/turns→desc
      }
      loadTopicsView();
    });
  });
}

let _agentDeleteTarget = null; // { topic, agent, adhoc }

function openTopicDeleteModal(topic) {
  _topicDeleteTarget = topic;
  _agentDeleteTarget = null;
  const isDefault = topic === 'default';
  document.getElementById('topic-delete-modal-heading').textContent = isDefault ? 'Clear default' : 'Delete topic';
  document.getElementById('topic-delete-modal-title').textContent = `#${topic}`;
  document.getElementById('topic-delete-modal-copy').textContent = isDefault
    ? 'Clears all messages in the default topic. The topic itself is not removed. Cannot be undone.'
    : 'Removes all messages, sessions, and stats for this topic. Cannot be undone.';
  document.getElementById('topic-delete-confirm').textContent = isDefault ? 'Clear' : 'Delete';
  document.getElementById('topic-delete-confirm').disabled = false;
  document.getElementById('topic-delete-modal').classList.add('open');
}

function openAgentDeleteModal(topic, agent, adhoc) {
  _topicDeleteTarget = null;
  _agentDeleteTarget = { topic, agent, adhoc };
  const scope = adhoc ? `#${topic}@${agent}!` : `#${topic}@${agent}`;
  document.getElementById('topic-delete-confirm').textContent = 'Delete';
  document.getElementById('topic-delete-modal-heading').textContent = 'Delete agent lane';
  document.getElementById('topic-delete-modal-title').textContent = scope;
  document.getElementById('topic-delete-modal-copy').textContent = adhoc
    ? 'Removes all adhoc messages for this agent in this topic. Cannot be undone.'
    : 'Removes all session messages and session state for this agent in this topic. Cannot be undone.';
  document.getElementById('topic-delete-confirm').disabled = false;
  document.getElementById('topic-delete-modal').classList.add('open');
}

function closeTopicDeleteModal() {
  _topicDeleteTarget = null;
  _agentDeleteTarget = null;
  document.getElementById('topic-delete-modal').classList.remove('open');
}

async function confirmTopicDelete() {
  const btn = document.getElementById('topic-delete-confirm');
  btn.disabled = true;
  try {
    if (_agentDeleteTarget) {
      const { topic, agent, adhoc } = _agentDeleteTarget;
      const url = `/topics/${encodeURIComponent(topic)}/agent?agent=${encodeURIComponent(agent)}&adhoc=${adhoc}`;
      const res = await fetch(url, { method: 'DELETE' });
      if (!res.ok) return;
      closeTopicDeleteModal();
      invalidateTopicsCache();
      invalidateTopicsManageCache();
      loadTopicsView();
    } else if (_topicDeleteTarget) {
      const topic = _topicDeleteTarget;
      const res = await fetch(`/topics/${encodeURIComponent(topic)}`, { method: 'DELETE' });
      if (!res.ok) return;
      _topicsExpanded.delete(topic);
      closeTopicDeleteModal();
      invalidateTopicsCache();
      invalidateTopicsManageCache();
      loadTopicsView();
    }
  } finally {
    btn.disabled = false;
  }
}

// ── runtime catalogs ──────────────────────────────────────────────────────────

const GAUGE_CATALOG = Object.freeze({
  antigravity: 'native agy quota · sign in with /login agy',
  claude: 'click gauge in header -> Detect',
  codex: 'uses codex CLI auth',
  cursor: 'automatic via cursor-agent',
  deepseek: 'uses this provider API key',
  kimi: 'uses this provider API key',
  none: 'no gauge configured',
});

function ensureRuntimeMetadata(harness, provider = null) {
  if (!harness) return;
  const ref = runtimeRef(harness, provider);
  if (_backendMetadata[ref]) return;
  const hInfo = _harnessMetadata[harness] || {};
  const pInfo = provider ? _providerMetadata[provider] : null;
  _backendMetadata[ref] = {
    label: provider ? `${hInfo.label || harness} / ${pInfo?.label || provider}` : (hInfo.label || harness),
    color: pInfo?.color,
    harness,
    provider,
    protocol: hInfo.protocol || 'oneshot-cli',
    gauge: pInfo?.gauge || { type: 'none' },
  };
}

function providerOptionsForHarness(harness, selectedProvider = null) {
  const hInfo = _harnessMetadata[harness] || {};
  const ids = [...new Set([
    ...(hInfo.compatible_providers || []),
    hInfo.default_provider,
    selectedProvider,
  ].filter(Boolean))];
  return ids.sort((a, b) => {
    const aLabel = _providerMetadata[a]?.label || a;
    const bLabel = _providerMetadata[b]?.label || b;
    return aLabel.localeCompare(bLabel);
  });
}

function setProviderOptions(harness, selectedProvider = null, selectId = 'af-provider') {
  const providerSelect = document.getElementById(selectId);
  if (!providerSelect) return '';
  const hInfo = _harnessMetadata[harness] || {};
  const providerIds = providerOptionsForHarness(harness, selectedProvider);
  providerSelect.innerHTML = providerIds
    .filter(id => !_providerMetadata[id]?.dedicated_login || harness === (_providerMetadata[id]?.subscription_harness || 'codex'))
    .map(id => `<option value="${escapeHtml(id)}">${escapeHtml(_providerMetadata[id]?.label || id)}</option>`)
    .join('');
  const value = selectedProvider || hInfo.default_provider || providerIds[0] || '';
  if (value && providerIds.includes(value)) providerSelect.value = value;
  return providerSelect.value || '';
}

function syncEffortControl(prefix = 'af', selected) {
  const select = document.getElementById(`${prefix}-effort`);
  if (!select) return;
  const harness = document.getElementById(`${prefix}-harness`)?.value;
  const provider = document.getElementById(`${prefix}-provider`)?.value;
  const model = document.getElementById(`${prefix}-model`)?.value.trim();
  const config = _harnessMetadata[harness]?.effort || {};
  const levels = config.models?.[model] ?? config.providers?.[provider] ?? config.levels ?? {};
  const previous = selected === undefined ? select.value : selected;
  select.disabled = !Object.keys(levels).length;
  select.innerHTML = `<option value="">${select.disabled ? 'N/A' : 'Default'}</option>` +
    Object.entries(levels).map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join('');
  select.value = Object.hasOwn(levels, previous) ? previous : '';
}

function syncAgentModelControls(harness, provider, selectPrefix = 'af') {
  const homeMode = document.getElementById(`${selectPrefix}-home-mode`);
  if (homeMode) {
    const dedicated = !!_providerMetadata[provider]?.dedicated_login;
    homeMode.querySelector('option[value="blank_home"]').disabled = dedicated;
    if (dedicated && homeMode.value === 'blank_home') homeMode.value = 'user_home';
    _updateHomeModeIcon(homeMode);
  }
  const modelInput = document.getElementById(`${selectPrefix}-model`);
  const backend = runtimeRef(harness, provider || null);
  if (modelInput) modelInput.placeholder = backendModelHint(backend);
  populateModelPicker(`${selectPrefix}-model-picker`, `${selectPrefix}-model`, backend);
  syncEffortControl(selectPrefix);
}

function selectedRuntime(selectPrefix = 'af') {
  const harness = document.getElementById(`${selectPrefix}-harness`)?.value || '';
  const provider = document.getElementById(`${selectPrefix}-provider`)?.value || null;
  ensureRuntimeMetadata(harness, provider);
  return { harness, provider };
}

function refreshRuntimeMetadata(health) {
  _backendMetadata = {};
  _providerMetadata = health?.providers || {};
  _harnessMetadata = {};
  for (const h of (health?.harnesses || [])) {
    _harnessMetadata[h.id] = h;
  }

  const harnessSelect = document.getElementById('af-harness');
  if (harnessSelect) {
    const previous = harnessSelect.value;
    const harnessIds = Object.keys(_harnessMetadata).sort((a, b) =>
      (_harnessMetadata[a].label || a).localeCompare(_harnessMetadata[b].label || b)
    );
    harnessSelect.innerHTML = harnessIds
      .map(id => `<option value="${escapeHtml(id)}">${escapeHtml(_harnessMetadata[id].label || id)}</option>`).join('');
    if (_harnessMetadata[previous]) harnessSelect.value = previous;
    const provider = setProviderOptions(harnessSelect.value);
    syncAgentModelControls(harnessSelect.value, provider);
  }
  refreshAgentSlugColors();
}

function renderHarnessesCatalog(health) {
  const el = document.getElementById('harnesses-catalog');
  if (!el) return;
  // Keep an inline operation terminal and its retained output alive across
  // tab changes/health refreshes. Closing it triggers the deferred render.
  if (el.contains(agentsAuthPanel)) return;

  const harnessIds = Object.keys(_harnessMetadata).sort((a, b) =>
    (_harnessMetadata[a].label || a).localeCompare(_harnessMetadata[b].label || b)
  );
  if (!harnessIds.length) {
    el.innerHTML = '<div class="empty">No harnesses reported.</div>';
    return;
  }

  el.innerHTML = harnessIds.map(id => {
    const info = _harnessMetadata[id] || {};
    const available = !!info.installed;
    const label = info.label || id;
    const installCmd = info.install_cmd || '';
    const providers = (info.compatible_providers || [])
      .map(providerId => _providerMetadata[providerId]?.label || providerId)
      .sort((a, b) => a.localeCompare(b));
    const providerHint = providers.length ? `providers: ${providers.join(', ')}` : 'providers: none reported';

    let codingHtml;
    if (available) {
      codingHtml = `<span class="bcat-status-ok">✓ installed</span>
        <span class="bcat-hint">${escapeHtml(providerHint)}</span>`;
    } else {
      codingHtml = `<span class="bcat-status-miss">✗ CLI not found</span>` +
        (installCmd ? `<div class="bcat-install">
          <code class="bcat-cmd">${escapeHtml(installCmd)}</code>
          <button class="bcat-copy" data-cmd="${escapeHtml(installCmd)}">copy</button>
          <button class="bcat-install-btn" data-target="${escapeHtml(id)}">install</button>
        </div>` : '');
    }

    return `<div class="bcat-row">
      <div class="bcat-name">${escapeHtml(label)}</div>
      <div class="bcat-coding">${codingHtml}<span class="bcat-hint">protocol: ${escapeHtml(info.protocol || 'oneshot-cli')}</span></div>
      <div class="bcat-gauge"><span class="bcat-hint">${escapeHtml(info.default_provider || '')}</span></div>
    </div>`;
  }).join('');

  el.querySelectorAll('.bcat-copy').forEach(btn => {
    btn.addEventListener('click', () => {
      navigator.clipboard.writeText(btn.dataset.cmd).then(() => {
        btn.textContent = 'copied';
        setTimeout(() => { btn.textContent = 'copy'; }, 1500);
      });
    });
  });
  el.querySelectorAll('.bcat-install-btn').forEach(btn => {
    btn.addEventListener('click', () => openAuthPanel(btn.dataset.target, null, {
      mode: 'install', anchor: btn.closest('.bcat-row'),
    }));
  });
}

function renderProvidersCatalog() {
  const el = document.getElementById('providers-catalog');
  if (!el) return;
  if (el.contains(agentsAuthPanel)) return;

  const providerIds = Object.keys(_providerMetadata).sort((a, b) =>
    (_providerMetadata[a].label || a).localeCompare(_providerMetadata[b].label || b)
  );
  if (!providerIds.length) {
    el.innerHTML = '<div class="empty">No providers configured.</div>';
    return;
  }

  el.innerHTML = providerIds.map(id => {
    const info = _providerMetadata[id] || {};
    const gauge = info.gauge || { type: 'none' };
    const missingSecrets = info.missing_secrets || [];
    const hasMissingSecrets = missingSecrets.length > 0;
    const label = info.label || id;
    const color = info.color || '#888888';
    const authText = info.auth_type === 'api_key'
      ? (hasMissingSecrets ? `missing: ${missingSecrets.join(', ')}` : 'API key configured')
      : info.auth_type === 'none'
      ? 'no auth'
      : 'subscription auth';
    const statusClass = hasMissingSecrets ? 'bcat-status-miss' : 'bcat-status-ok';
    const statusMark = hasMissingSecrets ? '✗' : '✓';
    const gaugeText = gauge.type === 'static'
      ? (gauge.text || 'static')
      : (GAUGE_CATALOG[gauge.type] || 'no gauge configured');
    const modelCount = (info.models || []).length;
    const models = `frequently used models: <a class="bcat-link bcat-yaml-link" href="#">${modelCount}</a> · freeform selection`;
    const extraLinks = (info.links || [])
      .map(l => ` · <a class="bcat-link" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.label)}</a>`)
      .join('');

    // Binary-backed providers (ollama today, see agent/providers.py's
    // _PROVIDER_INSTALL) carry install_cmd/installed on top of the usual
    // auth fields — install-or-manage-models row, not just an auth status.
    const isBinaryBacked = info.install_cmd !== undefined;
    let localHtml = '';
    if (isBinaryBacked && !info.installed) {
      localHtml = `<div class="bcat-install">
        <code class="bcat-cmd">${escapeHtml(info.install_cmd)}</code>
        <button class="bcat-copy" data-cmd="${escapeHtml(info.install_cmd)}">copy</button>
        <button class="bcat-install-btn" data-target="${escapeHtml(id)}">install</button>
      </div>`;
    } else if (isBinaryBacked && info.installed) {
      // pulled_models is absent when the backend couldn't ask ollama (CLI
      // race, timeout) — fall back to both buttons enabled rather than
      // guessing at pulled state.
      const pulled = Array.isArray(info.pulled_models) ? new Set(info.pulled_models) : null;
      const configuredModels = (info.models || []).map(m => {
        const isPulled = pulled ? pulled.has(m) : null;
        const pullDisabled = isPulled === true ? 'disabled' : '';
        const rmDisabled = isPulled === false ? 'disabled' : '';
        return `
        <div class="bcat-model-row">
          <code class="bcat-cmd">${escapeHtml(m)}</code>
          <button class="bcat-pull-btn" data-provider="${escapeHtml(id)}" data-model="${escapeHtml(m)}" ${pullDisabled}>pull</button>
          <button class="bcat-rm-btn" data-provider="${escapeHtml(id)}" data-model="${escapeHtml(m)}" ${rmDisabled}>remove</button>
        </div>`;
      }).join('');
      localHtml = `<div class="bcat-models">${configuredModels}
        <div class="bcat-model-row bcat-custom-model">
          <input class="bcat-model-input" type="text" maxlength="200" placeholder="e.g. llama3.2:3b" aria-label="Ollama model name">
          <button class="bcat-pull-btn" data-provider="${escapeHtml(id)}" disabled>pull</button>
        </div>
      </div>`;
    }

    const agyProfile = info.subscription_harness === 'antigravity' && info.dedicated_login;
    const subscriptionName = info.subscription_harness === 'claudecode' ? 'Claude' : 'Codex';
    const loginStatus = info.subscription_busy ? 'Sign-in in progress'
      : info.subscription_needs_verification ? 'Account needs verification'
      : info.subscription_fresh_only ? 'Sign in again in Squid'
      : info.codex_signed_in ? 'Signed in' : 'Signed out';
    const subscriptionLogin = agyProfile
      ? `<span class="bcat-hint">Separate AGY login</span>
        <button type="button" class="bcat-agy-setup" data-provider="${escapeHtml(id)}">Open AGY setup</button>`
      : info.dedicated_login
      ? `<span class="bcat-hint">Separate ${subscriptionName} login</span>
        <span class="bcat-hint">${info.codex_home_unavailable || !info.codex_home
          ? `${subscriptionName} home unavailable`
          : `<a class="bcat-link bcat-auth-home-link" href="#" data-path="${escapeHtml(info.codex_home)}" title="Open in file viewer">${subscriptionName} auth home</a> · ${loginStatus}`}</span>`
      : info.subscription_harness ? '<span class="bcat-hint">Uses host login</span>' : '';
    return `<div class="bcat-row">
      <div class="bcat-name"><span class="bcat-dot" style="background:${escapeHtml(color)}"></span>${escapeHtml(label)}</div>
      <div class="bcat-coding">
        <span class="${statusClass}">${statusMark} ${escapeHtml(authText)}</span>
        <span class="bcat-hint">${models}${extraLinks}</span>
        ${localHtml}
        ${subscriptionLogin}
      </div>
      <div class="bcat-gauge"><span class="bcat-hint">${escapeHtml(gaugeText)}</span></div>
    </div>`;
  }).join('');

  el.querySelectorAll('.bcat-copy').forEach(btn => {
    btn.addEventListener('click', () => {
      navigator.clipboard.writeText(btn.dataset.cmd).then(() => {
        btn.textContent = 'copied';
        setTimeout(() => { btn.textContent = 'copy'; }, 1500);
      });
    });
  });
  el.querySelectorAll('.bcat-agy-setup').forEach(btn => {
    btn.addEventListener('click', () => {
      navigateView('chat');
      openAuthPanel('antigravity', null, { mode: 'setup', provider: btn.dataset.provider });
    });
  });
  el.querySelectorAll('.bcat-auth-home-link').forEach(link => {
    link.addEventListener('click', event => {
      event.preventDefault();
      openFileViewer(link.dataset.path);
    });
  });
  el.querySelectorAll('.bcat-yaml-link').forEach(link => {
    link.addEventListener('click', event => {
      event.preventDefault();
      navigateView('settings');
    });
  });
  el.querySelectorAll('.bcat-install-btn').forEach(btn => {
    btn.addEventListener('click', () => openAuthPanel(btn.dataset.target, null, {
      mode: 'install', anchor: btn.closest('.bcat-row'),
    }));
  });
  el.querySelectorAll('.bcat-pull-btn').forEach(btn => {
    const input = btn.closest('.bcat-custom-model')?.querySelector('.bcat-model-input');
    const pull = () => {
      const model = input ? input.value.trim() : btn.dataset.model;
      if (!model) return;
      openAuthPanel(btn.dataset.provider, null, {
        mode: 'pull', model, anchor: btn.closest('.bcat-row'),
      });
    };
    btn.addEventListener('click', pull);
    if (input) {
      input.addEventListener('input', () => { btn.disabled = !input.value.trim(); });
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && input.value.trim()) {
          event.preventDefault();
          pull();
        }
      });
    }
  });
  el.querySelectorAll('.bcat-rm-btn').forEach(btn => {
    btn.addEventListener('click', () => openAuthPanel(btn.dataset.provider, null, {
      mode: 'remove', model: btn.dataset.model, anchor: btn.closest('.bcat-row'),
    }));
  });
}

function renderRuntimeCatalogs(health) {
  updateSettingsFromHealth(health);
  refreshRuntimeMetadata(health);
  renderHarnessesCatalog(health);
  renderProvidersCatalog();
}

// ── agent manager ─────────────────────────────────────────────────────────────

let _configRevision = null;
let _configCmView = null;

// Settings may have focus on a toolbar button rather than in the editor.
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || !(event.ctrlKey || event.metaKey)
      || event.altKey || event.key.toLowerCase() !== 'f') return;
  if (!document.getElementById('view-settings')?.classList.contains('active')
      || document.querySelector('.modal.open, dialog.media-viewer[open]') || !_configCmView
      || !_configCmView.dom.querySelector('.config-find-input')) return;
  event.preventDefault();
  event.stopPropagation();
  _configCmView.dom.classList.add('config-find-open');
  _configCmView.requestMeasure();
  _configCmView.dom.querySelector('.config-find-input').focus();
}, true);

function createEditorSearchControls({ label = 'Find in file', initialSearch = '', find, reset, go }) {
  const findInput = document.createElement('input');
  findInput.className = 'fv-edit-find';
  findInput.type = 'search';
  findInput.placeholder = 'Find';
  findInput.setAttribute('aria-label', label);
  findInput.value = initialSearch;
  const findPrevBtn = document.createElement('button');
  findPrevBtn.className = 'fv-edit-tool-btn';
  findPrevBtn.type = 'button';
  findPrevBtn.title = 'Previous match';
  findPrevBtn.setAttribute('aria-label', 'Previous match');
  findPrevBtn.textContent = '↑';
  const findNextBtn = document.createElement('button');
  findNextBtn.className = 'fv-edit-tool-btn';
  findNextBtn.type = 'button';
  findNextBtn.title = 'Next match';
  findNextBtn.setAttribute('aria-label', 'Next match');
  findNextBtn.textContent = '↓';
  const lineInput = document.createElement('input');
  lineInput.className = 'fv-edit-line';
  lineInput.type = 'number';
  lineInput.min = '1';
  lineInput.placeholder = 'Line';
  lineInput.setAttribute('aria-label', 'Line number');
  const lineGoBtn = document.createElement('button');
  lineGoBtn.className = 'fv-edit-tool-btn';
  lineGoBtn.type = 'button';
  lineGoBtn.title = 'Go to line';
  lineGoBtn.setAttribute('aria-label', 'Go to line');
  lineGoBtn.textContent = 'Go';
  const dom = document.createElement('div');
  dom.className = 'fv-edit-tools';
  dom.append(findInput, findPrevBtn, findNextBtn, lineInput, lineGoBtn);
  findPrevBtn.addEventListener('click', () => find(-1));
  findNextBtn.addEventListener('click', () => find(1));
  findInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      find(event.shiftKey ? -1 : 1);
    }
  });
  findInput.addEventListener('input', () => reset?.());
  lineGoBtn.addEventListener('click', () => go(lineInput.value));
  lineInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      go(lineInput.value);
    }
  });
  return { dom, findInput, lineInput };
}

function configSearchPanel(view) {
  const { SearchQuery, setSearchQuery, findNext, findPrevious } = window._cm;
  const dom = document.createElement('div');
  dom.className = 'config-find';
  dom.classList.add('fv-edit-toolbar');
  const { dom: tools, findInput: input } = createEditorSearchControls({
    label: 'Find in config',
    find: direction => (direction < 0 ? findPrevious : findNext)(view),
    go: value => {
      const number = Math.max(1, Math.min(view.state.doc.lines, parseInt(value, 10) || 1));
      view.dispatch({ selection: { anchor: view.state.doc.line(number).from }, scrollIntoView: true });
      view.focus();
    },
  });
  input.classList.add('config-find-input');
  const count = document.createElement('span');
  count.className = 'fv-edit-status';
  count.setAttribute('aria-live', 'polite');
  let query = new SearchQuery({ search: '' });
  function updateCount() {
    let total = 0;
    if (query.search) {
      const cursor = query.getCursor(view.state.doc);
      while (!cursor.next().done) total++;
    }
    count.textContent = query.search ? `${total} match${total === 1 ? '' : 'es'}` : '';
  }
  input.addEventListener('input', () => {
    query = new SearchQuery({ search: input.value, literal: true });
    view.dispatch({ effects: setSearchQuery.of(query) });
    updateCount();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      view.dom.classList.remove('config-find-open');
      view.requestMeasure();
      view.focus();
    }
  });
  dom.append(tools, count);
  return { dom, top: true, update(update) { if (update.docChanged) updateCount(); } };
}

// View load failures share one location directly below the navigation.
function updateLoadErrorVisibility() {
  const host = document.getElementById('load-errors');
  // Retain per-view retry state, but render only the common connection box.
  host.hidden = true;
  const error = host.querySelector(`[data-view="${currentView}"]`);
  const banner = document.getElementById('connection-banner');
  if (error && !['lost', 'sync'].includes(banner.dataset.state)) {
    connectionMessage('load-error', error.textContent.replace(/Retry$/, '').trim());
  } else if (!error && banner.dataset.state === 'load-error') {
    banner.hidden = true;
  }
}
function clearLoadError(resource) {
  const host = document.getElementById('load-errors');
  host.querySelector(`[data-view="${resource}"]`)?.remove();
  updateLoadErrorVisibility();
}
// Keep save/validation errors separate, and modal errors within their dialog.
function showLoadError(container, resource, retry, detail = 'Check your connection and try again.', { local = false } = {}) {
  const panel = document.createElement('div');
  panel.className = 'load-error';
  panel.setAttribute('role', 'status');
  const copy = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'load-error-title';
  title.textContent = `Unable to load ${resource}. `;
  const advice = document.createElement('div');
  advice.className = 'load-error-detail';
  advice.textContent = detail;
  copy.append(title, advice);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-ghost';
  button.textContent = 'Retry';
  button.onclick = () => { clearLoadError(resource); retry(); };
  panel.append(copy, button);
  if (!local && container.closest('.view')) {
    container.replaceChildren();
    clearLoadError(resource);
    panel.dataset.view = resource;
    panel._retry = button.onclick;
    document.getElementById('load-errors').appendChild(panel);
    updateLoadErrorVisibility();
  } else {
    container.replaceChildren(panel);
  }
}

function setConfigStatus(text, state = 'neutral') {
  const status = document.getElementById('config-editor-status');
  if (!status) return;
  status.textContent = text || '';
  status.classList.remove('ok', 'error');
  if (state === 'ok' || state === 'error') status.classList.add(state);
}

async function loadConfigYaml() {
  clearLoadError('settings');
  const container = document.getElementById('config-editor');
  if (!container) return;
  const loadError = document.getElementById('config-load-error');
  loadError.replaceChildren();
  setConfigStatus('loading…');
  try {
    const res = await fetch('/config/yaml');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load configuration');
    _configRevision = data.revision;
    document.getElementById('config-editor-path').textContent = data.path;

    // Use CodeMirror if available
    if (window._cm) {
      const { EditorView, EditorState, basicSetup, oneDark, atomOneDarkHighlight, LANGS } = window._cm;
      if (_configCmView) _configCmView.destroy();
      const extensions = [basicSetup, oneDark];
      if (window._cm.search && window._cm.showPanel) {
        extensions.push(window._cm.search(), window._cm.showPanel.of(configSearchPanel));
      }
      if (atomOneDarkHighlight) extensions.push(atomOneDarkHighlight);
      const lang = LANGS.yaml?.();
      if (lang) extensions.push(lang);
      _configCmView = new EditorView({
        state: EditorState.create({ doc: data.content, extensions }),
        parent: container,
      });
      window._configCmView = _configCmView;
    } else {
      // Fallback: wait for CM to load
      const ok = await (window.loadCodeMirror?.() || Promise.resolve(false));
      if (ok) return loadConfigYaml();
      container.textContent = data.content;
      container.style.whiteSpace = 'pre-wrap';
      container.style.font = '12px/1.55 JetBrains Mono, ui-monospace, monospace';
      container.style.padding = '0.75rem';
      container.style.color = 'var(--text-muted)';
      container.style.overflow = 'auto';
    }
    setConfigStatus('');
  } catch (err) {
    setConfigStatus('');
    showLoadError(loadError, 'settings', () => loadConfigYaml(), err instanceof TypeError ? undefined : err.message);
  }
}

function getConfigContent() {
  if (_configCmView) return _configCmView.state.doc.toString();
  return null;
}

async function saveConfigYaml() {
  const save = document.getElementById('config-editor-save');
  save.disabled = true;
  setConfigStatus('validating…');
  const content = getConfigContent();
  if (content === null) {
    setConfigStatus('Error: editor not ready — try again', 'error');
    save.disabled = false;
    return;
  }
  try {
    const res = await fetch('/config/yaml', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, revision: _configRevision }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save configuration');
    _configRevision = data.revision;
    setConfigStatus(data.restart_required ? 'saved ✓ · restart required' : 'saved ✓', 'ok');
  } catch (err) {
    setConfigStatus(`Error: ${err.message || 'save failed'}`, 'error');
  } finally {
    save.disabled = false;
  }
}

function _updateHomeModeIcon(select) {
  const icon = select.parentElement?.querySelector('.home-mode-icon');
  if (icon) icon.textContent = select.value === 'blank_home' ? 'location_away' : 'location_home';
}

async function loadAgents() {
  clearLoadError('agents');
  const listEl = document.getElementById('agents-list');
  listEl.innerHTML = '<div class="empty">Loading…</div>';
  let agents, health;
  try {
    [agents, health] = await Promise.all([
      fetch('/config/agents').then(r => r.json()),
      fetch('/health').then(r => r.json()).catch(() => null),
    ]);
  } catch {
    showLoadError(listEl, 'agents', () => loadAgents());
    return;
  }
  if (health?.squid_home) {
    _squidHome = health.squid_home;
    const cwdInput = document.getElementById('af-cwd');
    if (cwdInput) cwdInput.placeholder = `${_squidHome}/…`;
  }
  renderRuntimeCatalogs(health);
  renderAgentTable(agents);
}

function renderAgentTable(agents) {
  const listEl = document.getElementById('agents-list');
  if (!agents.length) {
    listEl.innerHTML = '<div class="empty">No agents yet. Add one below.</div>';
    return;
  }
  const sortAgentRows = rows => rows.sort((left, right) => {
    const nameCmp = left.name.localeCompare(right.name, undefined, { sensitivity: 'base', numeric: true });
    const runtimeCmp = left.runtimeSort.localeCompare(right.runtimeSort, undefined, { sensitivity: 'base', numeric: true });
    const cmp = agentTableSort.key === 'name'
      ? nameCmp || runtimeCmp
      : runtimeCmp || nameCmp;
    return agentTableSort.dir === 'desc' ? -cmp : cmp;
  });
  const agentRows = sortAgentRows(agents.map(a => {
    const ref = agentBackendRef(a);
    const runtime = splitAgentRef(a.harness || ref, a.provider || null);
    if (!a.backend) a.backend = ref;
    ensureRuntimeMetadata(runtime.harness, runtime.provider);
    const providerText = runtime.provider === 'antigravity' ? (_providerMetadata.antigravity?.label || 'Google') : runtime.provider;
    const runtimeText = providerText ? `${runtime.harness} / ${providerText}` : runtime.harness;
    return { a, ref, runtime, runtimeText, runtimeSort: runtimeText || '', name: a.name || '' };
  }));
  const filterQuery = agentFilterQuery.trim().toLowerCase();
  const visibleRows = filterQuery
    ? agentRows.filter(({ a, runtimeText }) =>
        [a.name, runtimeText, a.model, a.cwd].filter(Boolean).join(' ').toLowerCase().includes(filterQuery))
    : agentRows;
  const rows = visibleRows.map(({ a, ref, runtime, runtimeText }) => {
    const model = a.model || '';
    const effortConfig = _harnessMetadata[runtime.harness]?.effort || {};
    const effortLevels = effortConfig.models?.[model] ?? effortConfig.providers?.[runtime.provider] ?? effortConfig.levels ?? {};
    const effortLabel = a.effort ? (effortLevels[a.effort] || a.effort) : '';
    const modelHtml = model || effortLabel
      ? `<span class="agent-model" title="${escapeHtml(model || 'Runtime default')}">${escapeHtml(model || 'Default')}${effortLabel ? ` / ${escapeHtml(effortLabel)}` : ''}</span>`
      : '<span class="col-default">—</span>';
    const cwdHtml = a.cwd
      ? `<span class="agent-cwd agent-cwd-link" data-cwd="${escapeHtml(a.cwd)}" title="Open ${escapeHtml(a.cwd)} in file viewer">${escapeHtml(a.cwd)}</span>`
      : `<span class="agent-cwd agent-cwd-link col-default" data-cwd="${escapeHtml(_squidHome)}" title="Open ${escapeHtml(_squidHome)} in file viewer">${escapeHtml(_squidHome)}</span>`;
    // A custom cwd hides the default squid home from the row entirely — give
    // it a small, grey secondary link back to squid home so it's still one
    // click away instead of only reachable from rows that have no custom cwd.
    const homeLinkHtml = (a.cwd && a.cwd !== _squidHome)
      ? `<span class="agent-cwd-home agent-cwd-link col-default" data-cwd="${escapeHtml(_squidHome)}" title="Open default (${escapeHtml(_squidHome)}) in file viewer">⌂</span>`
      : '';
    // Defaults to User Home for anything that isn't explicitly 'blank_home' --
    // covers agents with a null cwd (default squid tmp home) the same as any
    // other agent; home_mode is independent of cwd.
    const homeMode = a.home_mode === 'blank_home' ? 'blank_home' : 'user_home';
    const homeIcon = homeMode === 'blank_home' ? 'location_away' : 'location_home';
    const dedicatedLogin = !!_providerMetadata[runtime.provider]?.dedicated_login;
    const homeHtml = `<span class="home-mode-field" title="User Home: today's behavior, full environment inheritance. Blank Home: isolated plugins/skills/settings/history; credential is still symlinked from your real HOME, not isolated.">
        <span class="material-symbols-outlined home-mode-icon" aria-hidden="true">${homeIcon}</span>
        <select class="home-mode-select agent-home-select" data-name="${escapeHtml(a.name)}" data-current="${homeMode}" aria-label="Sandboxed HOME for ${escapeHtml(a.name)}">
          <option value="user_home"${homeMode === 'user_home' ? ' selected' : ''}>User Home</option>
          <option value="blank_home"${homeMode === 'blank_home' ? ' selected' : ''}${dedicatedLogin ? ' disabled' : ''}>Blank Home</option>
        </select>
      </span>`;
    return `
    <tr>
      <td><span class="agent-name">${escapeHtml(a.name)}</span></td>
      <td class="col-runtime">${escapeHtml(runtimeText)}</td>
      <td class="col-model">${modelHtml}</td>
      <td class="col-home">${homeHtml}</td>
      <td class="col-cwd"><span class="agent-cwd-cell">${cwdHtml}${homeLinkHtml}</span></td>
      <td>
        <button class="edit-btn" data-name="${escapeHtml(a.name)}" data-harness="${escapeHtml(runtime.harness)}" data-provider="${escapeHtml(runtime.provider || '')}" data-backend="${escapeHtml(ref || '')}" data-effort="${escapeHtml(a.effort || '')}" data-model="${escapeHtml(a.model || '')}" data-cwd="${escapeHtml(a.cwd || '')}" data-home-mode="${escapeHtml(homeMode)}" title="Edit agent">✎</button>
        <button class="del-btn" data-name="${escapeHtml(a.name)}" title="Delete agent (does not affect existing messages)">✕</button>
      </td>
    </tr>`;
  }).join('');
  const sortIndicator = key => agentTableSort.key === key ? (agentTableSort.dir === 'desc' ? 'v' : '^') : '';
  const ariaSort = key => agentTableSort.key === key ? (agentTableSort.dir === 'desc' ? 'descending' : 'ascending') : 'none';
  const bodyHtml = visibleRows.length
    ? rows
    : `<tr><td colspan="6" class="empty">No agents match "${escapeHtml(agentFilterQuery)}".</td></tr>`;
  listEl.innerHTML = `
    <div class="agent-filter-wrap">
      <input id="agent-filter" class="agent-filter" type="text" placeholder="Filter agents…" aria-label="Filter agents" value="${escapeHtml(agentFilterQuery)}" />
    </div>
    <table>
    <thead><tr>
      <th aria-sort="${ariaSort('name')}"><button class="agent-sort-btn" data-sort="name" type="button">Name <span class="sort-indicator">${sortIndicator('name')}</span></button></th>
      <th class="col-runtime" aria-sort="${ariaSort('runtime')}"><button class="agent-sort-btn" data-sort="runtime" type="button">Runtime <span class="sort-indicator">${sortIndicator('runtime')}</span></button></th>
      <th class="col-model">Model</th><th class="col-home">Home</th><th class="col-cwd">CWD</th><th></th>
    </tr></thead>
    <tbody>${bodyHtml}</tbody>
  </table>`;

  const filterInput = document.getElementById('agent-filter');
  filterInput.addEventListener('input', () => {
    agentFilterQuery = filterInput.value;
    const cursorPos = filterInput.selectionStart;
    renderAgentTable(agents);
    const newInput = document.getElementById('agent-filter');
    newInput.focus();
    const pos = Math.min(cursorPos, newInput.value.length);
    newInput.setSelectionRange(pos, pos);
  });

  listEl.querySelectorAll('.agent-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.sort;
      if (agentTableSort.key === key) {
        agentTableSort = { key, dir: agentTableSort.dir === 'asc' ? 'desc' : 'asc' };
      } else {
        agentTableSort = { key, dir: 'asc' };
      }
      renderAgentTable(agents);
    });
  });

  listEl.querySelectorAll('.agent-cwd-link').forEach(el => {
    el.addEventListener('click', () => openFileViewer(el.dataset.cwd));
  });

  listEl.querySelectorAll('.agent-home-select').forEach(sel => {
    sel.addEventListener('change', async () => {
      const name = sel.dataset.name;
      const prevMode = sel.dataset.current;
      const newMode = sel.value;
      if (newMode === prevMode) return;
      const statusEl = document.getElementById('agent-form-status');
      const sessions = await fetch(`/config/agents/${encodeURIComponent(name)}/sessions`).then(r => r.ok ? r.json() : null).catch(() => null);
      const activeTopics = sessions?.topics?.map(s => s.topic) ?? [];
      if (activeTopics.length > 0) {
        const ok = await confirmAgentSessionClear(name, activeTopics);
        if (!ok) { sel.value = prevMode; return; }
      }
      try {
        const res = await fetch(`/config/agents/${encodeURIComponent(name)}/home-mode`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ home_mode: newMode }),
        });
        if (res.ok) {
          const data = await res.json();
          sel.dataset.current = newMode;
          _updateHomeModeIcon(sel);
          _agentsCache = null;
          if (statusEl) {
            const cleared = data.sessions_cleared || [];
            statusEl.textContent = cleared.length ? `home mode saved ✓ (cleared sessions: ${cleared.join(', ')})` : 'home mode saved ✓';
            setTimeout(() => { statusEl.textContent = ''; }, 5000);
          }
        } else {
          sel.value = prevMode;
        }
      } catch {
        sel.value = prevMode;
      }
    });
  });

  listEl.querySelectorAll('.edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('af-name').value    = btn.dataset.name;
      document.getElementById('af-harness').value = btn.dataset.harness;
      const provider = setProviderOptions(btn.dataset.harness, btn.dataset.provider || null);
      syncAgentModelControls(btn.dataset.harness, provider);
      document.getElementById('af-model').value   = btn.dataset.model;
      syncEffortControl('af', btn.dataset.effort || '');
      document.getElementById('af-cwd').value     = btn.dataset.cwd;
      const afHomeMode = document.getElementById('af-home-mode');
      afHomeMode.value = btn.dataset.homeMode === 'blank_home' ? 'blank_home' : 'user_home';
      _updateHomeModeIcon(afHomeMode);
      document.getElementById('agent-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      document.getElementById('af-name').focus();
    });
  });

  listEl.querySelectorAll('.del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      await fetch(`/config/agents/${btn.dataset.name}`, { method: 'DELETE' });
      _agentsCache = null;
      loadAgents();
    });
  });
}

function initAliases() {
  const statusEl = document.getElementById('agent-form-status');
  const afHarness = document.getElementById('af-harness');
  const afProvider = document.getElementById('af-provider');
  afHarness.addEventListener('change', () => {
    const provider = setProviderOptions(afHarness.value);
    syncAgentModelControls(afHarness.value, provider);
  });
  afProvider.addEventListener('change', () => {
    syncAgentModelControls(afHarness.value, afProvider.value || null);
  });
  document.getElementById('af-model').addEventListener('input', () => syncEffortControl('af'));
  const afHomeMode = document.getElementById('af-home-mode');
  afHomeMode.addEventListener('change', () => _updateHomeModeIcon(afHomeMode));
  document.getElementById('config-editor-reload').addEventListener('click', loadConfigYaml);
  document.getElementById('config-editor-save').addEventListener('click', saveConfigYaml);

  document.getElementById('agent-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      name:      document.getElementById('af-name').value.trim(),
      ...selectedRuntime(),
      model:     document.getElementById('af-model').value.trim() || null,
      effort:    document.getElementById('af-effort').value || null,
      cwd:       document.getElementById('af-cwd').value.trim()   || null,
      home_mode: document.getElementById('af-home-mode').value,
    };
    if (!body.name) return;

    // Warn if key attributes changed on an existing agent with active sessions
    const existing = (_agentsCache || []).find(a => a.name === body.name);
    if (existing) {
      const keyChanged = (existing.harness || '') !== body.harness ||
                         (existing.provider || null) !== body.provider ||
                         (existing.model || null) !== body.model ||
                         (existing.effort || null) !== body.effort ||
                         (existing.cwd || null) !== body.cwd ||
                         (existing.home_mode || 'user_home') !== body.home_mode;
      if (keyChanged) {
        const sessions = await fetch(`/config/agents/${encodeURIComponent(body.name)}/sessions`).then(r => r.ok ? r.json() : null).catch(() => null);
        const activeTopics = sessions?.topics?.map(s => s.topic) ?? [];
        if (activeTopics.length > 0) {
          const ok = await confirmAgentSessionClear(body.name, activeTopics);
          if (!ok) return;
        }
      }
    }

    try {
      const res = await fetch('/config/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        const cleared = data.sessions_cleared || [];
        statusEl.textContent = cleared.length ? `saved ✓ (cleared sessions: ${cleared.join(', ')})` : 'saved ✓';
        document.getElementById('af-name').value  = '';
        document.getElementById('af-model').value = '';
        syncEffortControl('af', '');
        document.getElementById('af-cwd').value   = '';
        const afHomeModeReset = document.getElementById('af-home-mode');
        afHomeModeReset.value = 'user_home';
        _updateHomeModeIcon(afHomeModeReset);
        _agentsCache = null;
        loadAgents();
      } else {
        statusEl.textContent = 'failed';
      }
    } catch { statusEl.textContent = 'error'; }
    setTimeout(() => { statusEl.textContent = ''; }, 5000);
  });
}

// ── initial code roots setup ────────────────────────────────────────────────

function shouldShowCodeRootsSetup(card) {
  return !searchActive && (card.submissionScope === activeHistoryFilterScope() ||
    shouldShowPendingTurn(card.pendingTurn));
}

async function prepareCodeRoots(topics, parsed) {
  const submissionScope = activeHistoryFilterScope();
  const lookups = topics.map(topic => hasCodeRootsDecision(_knownMemoryMeta(topic))
    ? null : fetchMemoryMeta(topic).catch(() => null));
  for (const [index, topic] of topics.entries()) {
    const meta = await lookups[index];
    if (hasCodeRootsDecision(_knownMemoryMeta(topic))) continue;
    if (meta?.squid?.code_roots_missing && !await showCodeRootsSetup(topic, parsed, submissionScope)) return false;
  }
  return true;
}

function showCodeRootsSetup(topic, parsed, submissionScope) {
  const setupForm = document.getElementById('code-roots-template').content.firstElementChild.cloneNode(true);
  const paths = setupForm.querySelector('input');
  const error = setupForm.querySelector('[role="alert"]');
  const cancel = setupForm.querySelector('[data-cancel]');
  const skip = setupForm.querySelector('[data-skip]');
  const save = setupForm.querySelector('[type="submit"]');
  const title = `Code roots for #${topic}`;
  setupForm.setAttribute('aria-label', title);
  setupForm.querySelector('.acp-title').textContent = title;
  setupForm.querySelector('.code-roots-message').textContent = parsed.message;
  setupForm.pendingTurn = { ...parsed, flow_route: canonicalFlowRoute(parsed.route) };
  setupForm.submissionScope = submissionScope;
  const visible = shouldShowCodeRootsSetup(setupForm);
  setupForm.classList.toggle('live-hidden', !visible);
  messages.appendChild(setupForm);
  if (visible) scrollToBottom(true);

  return new Promise(resolve => {
    function close(ready) {
      const restoreFocus = setupForm.contains(document.activeElement);
      setupForm.remove();
      if (restoreFocus) input.focus();
      resolve(ready);
    }

    async function persist(payload) {
      error.textContent = '';
      for (const control of setupForm.elements) control.disabled = true;
      try {
        await saveCodeRootsDecision(topic, payload);
        close(true);
      } catch (err) {
        error.textContent = err?.message || 'Failed to save code roots.';
      } finally {
        for (const control of setupForm.elements) control.disabled = false;
      }
    }

    setupForm.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancel.click();
    });
    cancel.onclick = () => close(false);
    skip.onclick = () => persist({ code_roots_skipped: true });
    setupForm.onsubmit = event => {
      event.preventDefault();
      if (save.disabled) return;
      const roots = parseCodeRootsInput(paths.value);
      if (roots.length) {
        void persist({ code_roots: roots });
      } else {
        error.textContent = 'Enter at least one path or choose Not a code project.';
        paths.focus();
      }
    };
  });
}

// ── inline agent creation prompt ─────────────────────────────────────────────

function showAgentCreatePrompt(agentName, onSaved) {
  const existing = document.getElementById('agent-create-prompt');
  if (existing) existing.remove();

  const prompt = document.createElement('div');
  prompt.id = 'agent-create-prompt';
  prompt.className = 'agent-create-prompt';
  const harnessOptions = Object.keys(_harnessMetadata).length
    ? Object.keys(_harnessMetadata).sort((a, b) => (_harnessMetadata[a].label || a).localeCompare(_harnessMetadata[b].label || b))
    : ['claudecode', 'codex', 'cursor', 'opencode'];
  const firstHarness = harnessOptions[0];
  const firstProvider = _harnessMetadata[firstHarness]?.default_provider || providerOptionsForHarness(firstHarness)[0] || '';
  prompt.innerHTML = `
    <div class="acp-title">Agent <strong>${agentName}</strong> not found — create it?</div>
    <div class="acp-row">
      <select id="acp-harness">
        ${harnessOptions.map(id => `<option value="${escapeHtml(id)}">${escapeHtml(_harnessMetadata[id]?.label || id)}</option>`).join('')}
      </select>
      <select id="acp-provider"></select>
      <span class="agent-model-effort">
      <input id="acp-model" placeholder="${backendModelHint(runtimeRef(firstHarness, firstProvider))}" />
      <select id="acp-model-picker" class="model-picker" title="Pick a known model" aria-label="Pick a known model" hidden></select>
      <select id="acp-effort" aria-label="Reasoning effort" title="Reasoning effort"><option value="">Default</option></select>
      </span>
      <input id="acp-cwd" placeholder="cwd (default: ${_squidHome})" />
    </div>
    <div class="acp-actions">
      <button id="acp-save">Create &amp; send</button>
      <button id="acp-cancel">Cancel</button>
    </div>`;

  messages.appendChild(prompt);
  messages.scrollTop = messages.scrollHeight;

  const modelInput = prompt.querySelector('#acp-model');
  modelInput.addEventListener('input', () => syncEffortControl('acp'));
  syncEffortControl('acp');
  const harnessSelect = prompt.querySelector('#acp-harness');
  const providerSelect = prompt.querySelector('#acp-provider');
  setProviderOptions(firstHarness, firstProvider, 'acp-provider');
  populateModelPicker('acp-model-picker', 'acp-model', runtimeRef(firstHarness, providerSelect.value || firstProvider));
  syncEffortControl('acp');
  harnessSelect.addEventListener('change', e => {
    setProviderOptions(e.target.value, null, 'acp-provider');
    modelInput.placeholder = backendModelHint(runtimeRef(e.target.value, providerSelect.value || null));
    populateModelPicker('acp-model-picker', 'acp-model', runtimeRef(e.target.value, providerSelect.value || null));
    syncEffortControl('acp');
  });
  providerSelect.addEventListener('change', e => {
    modelInput.placeholder = backendModelHint(runtimeRef(harnessSelect.value, e.target.value || null));
    populateModelPicker('acp-model-picker', 'acp-model', runtimeRef(harnessSelect.value, e.target.value || null));
    syncEffortControl('acp');
  });

  prompt.querySelector('#acp-cancel').addEventListener('click', () => prompt.remove());
  prompt.querySelector('#acp-save').addEventListener('click', async () => {
    const harness = harnessSelect.value;
    const provider = providerSelect.value || null;
    const model   = prompt.querySelector('#acp-model').value.trim() || null;
    const cwd     = prompt.querySelector('#acp-cwd').value.trim()   || null;
    const res = await fetch('/config/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: agentName, harness, provider, model, effort: prompt.querySelector('#acp-effort').value || null, cwd }),
    });
    if (res.ok) {
      _agentsCache = null;  // invalidate autocomplete cache
      prompt.remove();
      onSaved();
    } else {
      prompt.querySelector('.acp-title').textContent = 'Failed to create agent.';
    }
  });
}

// ── topic / agent autocomplete ───────────────────────────────────────────────

let _topicsCache  = null;
let acOpen  = false;
let acItems = [];
let acSel   = -1;
let _acStashedForNav = false;
let acPreviewObserver = null;

function invalidateTopicsCache() { _topicsCache = null; }

async function _acTopics() {
  if (_topicsCache) return _topicsCache;
  try {
    const response = await fetch('/topics');
    if (response.ok) {
      const topics = await response.json();
      if (Array.isArray(topics)) {
        _topicsCache = topics;
        return topics;
      }
    }
  } catch { /* A later lookup can retry. */ }
  return _topicsCache || [];
}

async function _acAgents() {
  if (_agentsCache) return _agentsCache;
  if (!_agentsCachePromise) {
    _agentsCachePromise = fetch('/config/agents')
      .then(res => res.json())
      .catch(() => [])
      .then(agents => {
        return mergeAgentCache(agents);
      })
      .finally(() => { _agentsCachePromise = null; });
  }
  await _agentsCachePromise;
  refreshAgentSlugColors();
  return _agentsCache;
}

function hideAutocomplete() {
  const wasOpen = acOpen;
  acEl.classList.remove('open');
  acPreviewObserver?.disconnect();
  acPreviewObserver = null;
  acOpen = false; acItems = []; acSel = -1; _acStashedForNav = false;
  if (wasOpen) {
    updateSearchButton();
    resizeComposer();
  }
}

function _acPreview() {
  if (acSel < 0 || acSel >= acItems.length) return;
  const item = acItems[acSel];
  if (editingExpandedSlug) return;
  if (item.routeHistory) {
    applyRouteTarget(item.routeTarget);
    return;
  }
  if (!_acStashedForNav) {
    promptDraft = input.value;
    _acStashedForNav = true;
  }
  input.value = item.insert;
  input.setSelectionRange(item.insert.length, item.insert.length);
  resizeComposer();
}

function _acRestoreDraft() {
  const had = _acStashedForNav;
  hideAutocomplete();
  if (had) {
    input.value = promptDraft;
    promptDraft = '';
    resizeComposer();
  }
}

function _acHighlight() {
  acEl.querySelectorAll('.ac-item').forEach(el => {
    el.classList.toggle('selected', Number(el.dataset.i) === acSel);
  });
  if (acSel >= 0) acEl.querySelector(`.ac-item[data-i="${acSel}"]`)?.scrollIntoView({ block: 'nearest' });
}

function _acRender(items, title = 'Suggestions', selectedIndex = 0, stashTab = null, stashQuery = null) {
  if (!items.length && !stashTab) { hideAutocomplete(); return; }
  acPreviewObserver?.disconnect();
  acPreviewObserver = null;
  acItems = items; acSel = selectedIndex;
  openStashQuery = stashQuery;
  const rows = items.map((item, i) => {
    const routeSwitchLabel = item.routeSwitchLabel ? escapeHtml(item.routeSwitchLabel) : '';
    const routeButton = item.routeHtml ? `<button class="ac-route-btn" type="button" data-i="${i}" title="${routeSwitchLabel || 'Switch to this route'}"${routeSwitchLabel ? ` aria-label="${routeSwitchLabel}"` : ''}>${item.routeHtml}${item.routeSwitchIcon === false ? '' : '<span class="ac-route-switch-icon" aria-hidden="true"></span>'}</button>` : '';
    const label = `<span class="ac-label${title === 'Routes' && !item.routeHtml ? ' ac-route-label' : ''}${item.labelClass ? ` ${item.labelClass}` : ''}">${item.label}</span>`;
    const previewButton = item.promptText ? '<button class="ac-preview-btn" type="button" aria-label="View full prompt" title="View full prompt" aria-expanded="false" hidden></button>' : '';
    return `<div class="ac-item" data-i="${i}"${item.execute != null ? ' data-cmd' : ''}>` +
      `<div class="ac-row${item.rowClass ? ` ${item.rowClass}` : ''}">` +
      (item.favorite != null ? `<button class="ac-favorite-btn" type="button" data-i="${i}" aria-label="Favorite prompt" aria-pressed="${item.favorite}" title="${item.favorite ? 'Remove favorite' : 'Add favorite'}">${item.favorite ? '★' : '☆'}</button>` : '') +
      (item.routeSwitchEntry ? `${label}${previewButton} ${routeButton}` : `${routeButton}${routeButton ? ' ' : ''}${label}${previewButton}`) +
      (item.sub ? `<span class="ac-sub">${item.sub}</span>` : '') +
      (item.meta ? `<span class="ac-meta">${item.meta}</span>` : '') +
      (item.deleteTopic ? `<button class="ac-del-btn" data-topic="${item.deleteTopic}" type="button" title="Delete #${item.deleteTopic} sessions">✕</button>` : '') +
      (((item.deletePromptEntry != null && stashTab !== 'favorites') || item.deleteRouteKey) ? `<button class="ac-del-btn ac-del-prompt-btn" data-i="${i}" type="button" title="Remove from history" aria-label="Remove from history">✕</button>` : '') +
      `</div></div>`;
  }).reverse().join('');
  acEl.innerHTML =
    `<div class="ac-list">${rows || '<div class="ac-stash-empty">' + (stashQuery?.trim() ? (stashTab === 'favorites' ? 'No matching favorites' : 'No matching recent prompts') : (stashTab === 'favorites' ? 'No favorite prompts yet' : 'No recent prompts')) + '</div>'}</div>` +
    `<div class="ac-header">` +
    (stashTab ? `<div class="ac-stash-tabs" role="group" aria-label="Prompt Stash">
      <button type="button" data-stash-tab="recent" aria-pressed="${stashTab === 'recent'}">Recent</button>
      <button type="button" data-stash-tab="favorites" aria-pressed="${stashTab === 'favorites'}">Favorites</button>
    </div>` : `<div class="ac-title">${escapeHtml(title)}</div>`) +
    `<button class="ac-close" type="button" aria-label="Close suggestions">` +
    `<span class="ac-close-desktop">Esc</span><span class="ac-close-mobile">×</span>` +
    `</button>` +
    `</div>`;
  acEl.querySelectorAll('[data-stash-tab], .ac-favorite-btn').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (btn.dataset.stashTab) {
        renderPromptStash(btn.dataset.stashTab, { query: stashQuery });
      } else {
        const item = acItems[Number(btn.dataset.i)];
        const key = promptHistoryDedupKey(item.deletePromptEntry);
        const favorite = !item.favorite;
        queueComposerHistory('favorite', key, favorite ? item.deletePromptEntry : '', !favorite);
        if (stashTab === 'favorites') {
          renderPromptStash(stashQuery?.trim() && acItems.length === 1 ? null : stashTab, {
            query: stashQuery, scrollTop: acEl.querySelector('.ac-list').scrollTop,
          });
        } else {
          item.favorite = favorite;
          btn.setAttribute('aria-pressed', String(item.favorite));
          btn.title = item.favorite ? 'Remove favorite' : 'Add favorite';
          btn.textContent = item.favorite ? '★' : '☆';
          return;
        }
      }
      if (e.detail === 0) {
        const activeTab = acOpen ? acEl.querySelector('[data-stash-tab][aria-pressed="true"]') : null;
        (activeTab || input).focus();
      }
    });
  });
  acEl.querySelectorAll('.ac-item').forEach(el =>
    el.addEventListener('mousedown', e => {
      if (e.target.closest('.ac-del-btn, .ac-favorite-btn, .ac-route-btn, .ac-preview-btn, .ac-full-prompt')) return;
      e.preventDefault();
      _acSelect(Number(el.dataset.i));
    })
  );
  acEl.querySelectorAll('.ac-route-btn').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const idx = Number(btn.dataset.i);
      const item = acItems[idx];
      if (!item) return;
      if (item.routeSwitchEntry) {
        hideAutocomplete();
        applyPromptHistoryEntry(item.routeSwitchEntry);
        recordHistoryRoute(splitPromptHistoryEntry(item.routeSwitchEntry).route || currentPromptHistoryRoute());
        input.focus();
      } else {
        _acSelect(idx);
      }
    });
  });
  acEl.querySelectorAll('.ac-del-btn:not(.ac-del-prompt-btn)').forEach(btn =>
    btn.addEventListener('mousedown', async e => {
      e.preventDefault(); e.stopPropagation();
      const name = btn.dataset.topic;
      await fetch(`/topics/${encodeURIComponent(name)}/hidden`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hidden: true }),
      });
      invalidateTopicsCache();
      acItems = acItems.filter(it => it.deleteTopic !== name);
      btn.closest('.ac-item').remove();
      if (!acEl.querySelector('.ac-item')) hideAutocomplete();
    })
  );
  acEl.querySelectorAll('.ac-del-prompt-btn').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const idx = Number(btn.dataset.i);
      if (idx < 0 || idx >= acItems.length) return;
      const { deletePromptEntry, deleteRouteKey } = acItems[idx];
      if (deleteRouteKey) {
        queueComposerHistory('route', deleteRouteKey, '', true);
      } else if (deletePromptEntry) {
        hidePrompt(deletePromptEntry);
      }
      const items = acItems.filter((item, i) => i !== idx && (!deleteRouteKey || item.deleteRouteKey !== deleteRouteKey));
      const acSelBeforeRemoval = acSel;
      const selected = acItems[acSel];
      const nextSelection = items.indexOf(selected);
      if (stashTab) {
        renderPromptStash(stashQuery?.trim() && !items.length ? null : stashTab, {
          query: stashQuery, scrollTop: acEl.querySelector('.ac-list').scrollTop,
        });
        if (e.detail === 0) input.focus();
        return;
      }
      _acRender(items, title);
      if (e.detail === 0) input.focus();
      if (items.length) {
        acSel = nextSelection >= 0 ? nextSelection : Math.min(acSelBeforeRemoval, items.length - 1);
        _acHighlight();
      }
    });
  });
  const closeButton = acEl.querySelector('.ac-close');
  closeButton.addEventListener('mousedown', e => e.preventDefault());
  closeButton.addEventListener('click', e => {
    e.stopPropagation();
    hideAutocomplete();
    if (stashTab) input.focus();
    else messages.focus();
  });
  acEl.classList.add('open');
  if (!acOpen) updateSearchButton();
  acOpen = true;
  const list = acEl.querySelector('.ac-list');
  const previewButtons = [...list.querySelectorAll('.ac-preview-btn')];
  if (previewButtons.length) {
    const preview = document.createElement('div');
    preview.className = 'ac-full-prompt';
    preview.id = 'ac-full-prompt';
    preview.tabIndex = 0;
    preview.setAttribute('role', 'region');
    preview.setAttribute('aria-label', 'Full prompt');
    preview.setAttribute('aria-keyshortcuts', 'Enter');
    let expandedButton = null;
    const selectPreview = () => {
      if (expandedButton) _acSelect(Number(expandedButton.closest('.ac-item').dataset.i));
    };
    preview.addEventListener('click', () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(preview, true)) return;
      selectPreview();
    });
    let enterPressedInPreview = false;
    preview.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      if (!event.repeat) enterPressedInPreview = true;
    });
    // Keep repeated Enter events in the preview until the key is released.
    preview.addEventListener('keyup', event => {
      if (event.key !== 'Enter' || !enterPressedInPreview) return;
      enterPressedInPreview = false;
      if (!event.isComposing) selectPreview();
    });
    preview.addEventListener('blur', () => { enterPressedInPreview = false; });
    const rows = previewButtons.map(button => {
      const row = button.closest('.ac-item');
      return {
        button, row, label: row.querySelector('.ac-prompt-label'),
        promptText: items[Number(row.dataset.i)].promptText,
      };
    });
    const placePreview = row => {
      const inline = isMobileViewport() || getComputedStyle(acEl).getPropertyValue('--ac-inline-preview') === '1';
      const parent = inline ? row : acEl;
      if (preview.parentElement === parent) return;
      const hadFocus = document.activeElement === preview;
      const scrollTop = preview.scrollTop;
      if (parent === row) row.appendChild(preview);
      else list.after(preview);
      preview.scrollTop = scrollTop;
      if (hadFocus) preview.focus({ preventScroll: true });
    };
    let measuredWidth;
    const updatePreviewButtons = () => {
      if (expandedButton) placePreview(expandedButton.closest('.ac-item'));
      if (list.clientWidth === measuredWidth) return;
      measuredWidth = list.clientWidth;
      // Measure each label with the full space available before adding its button.
      const focusedButton = document.activeElement;
      for (const { button } of rows) button.hidden = true;
      const visible = rows.map(({ button, label, promptText }) =>
        button === expandedButton || /[\r\n]/.test(promptText) || label.scrollWidth > label.clientWidth);
      rows.forEach(({ button }, index) => { button.hidden = !visible[index]; });
      if (previewButtons.includes(focusedButton) && focusedButton.hidden) input.focus();
    };
    for (const { button, row, promptText } of rows) {
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', event => {
        const wasExpanded = expandedButton === button;
        const hadFocus = document.activeElement === preview;
        if (expandedButton) {
          expandedButton.setAttribute('aria-expanded', 'false');
          expandedButton.removeAttribute('aria-controls');
        }
        expandedButton = wasExpanded ? null : button;
        if (wasExpanded) {
          preview.remove();
          if (hadFocus) button.focus();
        } else {
          button.setAttribute('aria-expanded', 'true');
          button.setAttribute('aria-controls', preview.id);
          preview.textContent = promptText;
          placePreview(row);
          preview.scrollTop = 0;
          if (event.detail === 0 || hadFocus) preview.focus();
          else if (preview.parentElement === row) preview.scrollIntoView({ block: 'nearest' });
        }
        measuredWidth = undefined;
        updatePreviewButtons();
      });
    }
    updatePreviewButtons();
    acPreviewObserver = new ResizeObserver(updatePreviewButtons);
    acPreviewObserver.observe(list);
  }
  _acHighlight();
  if (!stashTab) {
    requestAnimationFrame(() => {
      if (list.isConnected && acSel === 0) list.scrollTop = list.scrollHeight;
    });
  }
}

function _acSelect(idx) {
  if (idx < 0 || idx >= acItems.length) return;
  const item = acItems[idx];
  hideAutocomplete();
  if (item.execute) {
    input.value = item.insert;
    resizeComposer();
    form.requestSubmit();
    return;
  }
  if (item.replaceSlug && editingExpandedSlug) {
    const promptSeparator = input.value.indexOf(' ');
    if (promptSeparator >= 0) {
      input.value = item.insert + input.value.slice(promptSeparator);
      input.setSelectionRange(item.insert.length, item.insert.length);
      resizeComposer();
      input.focus();
      input.dispatchEvent(new Event('input'));
      return;
    }
  }
  if (item.deletePromptEntry) {
    input.value = item.insert;
    input.setSelectionRange(item.insert.length, item.insert.length);
    resizeComposer();
    input.focus();
    return;
  }
  if (item.routeTarget) {
    const separator = editingExpandedSlug ? input.value.indexOf(' ') : -1;
    applyRouteTarget(item.routeTarget, separator >= 0 ? input.value.slice(separator + 1) : '');
    recordHistoryRoute(item.routeTarget.loopRoute || currentPromptHistoryRoute());
    input.focus();
    return;
  }
  if (item.promoteRoute) {
    const chain = parseRouteChain(item.insert);
    if (chain) {
      setTopicChip(chain.topic, chain.origin, chain.originFresh, 0, {
        route: chain.route,
        chainTarget: chain.target,
        chainTargetFresh: chain.targetFresh,
        chainOperator: chain.operator,
        chainRounds: chain.rounds,
        chainTargetTopic: chain.targetTopic,
        flowOrigins: chain.origins,
      });
      recordHistoryRoute(currentPromptHistoryRoute());
      input.value = '';
      resizeComposer();
      input.focus();
      input.dispatchEvent(new Event('input'));
      return;
    }
  }
  if (item.clearChip && stickyChip) clearTopicChip();
  input.value = item.trail === false ? item.insert : item.insert + ' ';
  resizeComposer();
  input.focus();
  input.dispatchEvent(new Event('input'));
}

function _agentStyleAttr(agentName, backendFallback = null) {
  return ` style="--agent-color:${agentSlugColor(agentName, backendFallback)}" data-agent-name="${escapeHtml(agentName || '')}"${backendFallback ? ` data-backend-fallback="${escapeHtml(backendFallback)}"` : ''}`;
}

function _coloredRouteHtml(route) {
  const src = String(route || '');
  let out = '';
  let last = 0;
  const tokenRe = new RegExp(`#${TOPIC_SLUG_SRC}|@${AGENT_SLUG_SRC}!?`, 'g');
  for (const match of src.matchAll(tokenRe)) {
    const token = match[0];
    out += escapeHtml(src.slice(last, match.index));
    if (token.startsWith('#')) {
      out += `<span class="ac-topic">${escapeHtml(token)}</span>`;
    } else {
      const agent = token.slice(1).replace(/!$/, '');
      out += `<span class="ac-agent"${_agentStyleAttr(agent)}>${escapeHtml(token)}</span>`;
    }
    last = match.index + token.length;
  }
  out += escapeHtml(src.slice(last));
  return out;
}

function appendColoredRouteTokens(parent, route, opts = {}) {
  const topicClass = opts.topicClass || 'chip-topic';
  const agentClass = opts.agentClass || 'chip-agent';
  const freshClass = opts.freshClass || 'chip-adhoc';
  const src = String(route || '');
  let last = 0;
  const tokenRe = new RegExp(`#${TOPIC_SLUG_SRC}|@${AGENT_SLUG_SRC}!?`, 'g');
  for (const match of src.matchAll(tokenRe)) {
    const token = match[0];
    if (match.index > last) parent.appendChild(document.createTextNode(src.slice(last, match.index)));
    if (token.startsWith('#')) {
      const span = document.createElement('span');
      span.className = topicClass;
      span.textContent = token;
      parent.appendChild(span);
    } else {
      const fresh = token.endsWith('!');
      const agent = token.slice(1).replace(/!$/, '');
      const agentSpan = document.createElement('span');
      agentSpan.className = agentClass;
      agentSpan.textContent = '@' + agent;
      setAgentSlugColor(agentSpan, agent);
      parent.appendChild(agentSpan);
      if (fresh) {
        const freshSpan = document.createElement('span');
        freshSpan.className = freshClass;
        freshSpan.textContent = '!';
        setAgentSlugColor(freshSpan, agent);
        parent.appendChild(freshSpan);
      }
    }
    last = match.index + token.length;
  }
  if (last < src.length) parent.appendChild(document.createTextNode(src.slice(last)));
}

function _acRouteLabel(topic, agent = '', backendFallback = null) {
  const cleanAgent = agent.replace(/[!]\d*$/, '');
  return `<span class="ac-topic">#${escapeHtml(topic)}</span>` +
    (agent ? `<span class="ac-agent"${_agentStyleAttr(cleanAgent, backendFallback)}>@${escapeHtml(agent)}</span>` : '');
}

function _acRouteHtml(route) {
  if (parseLoopRoute(route)) return _coloredRouteHtml(route);
  const cm = parseRouteChain(route);
  if (cm) {
    if (cm.complex) return _coloredRouteHtml(cm.route || route);
    return _acRouteLabel(cm.topic, cm.origin + (cm.originFresh ? '!' : '')) +
      `<span class="ac-route-chain-arrow">${escapeHtml(cm.operator)}</span>` +
      `<span class="ac-agent"${_agentStyleAttr(cm.target)}>@${escapeHtml(cm.target)}${cm.targetFresh ? '!' : ''}</span>`;
  }
  const broadcast = parseOriginBroadcast(route);
  if (broadcast) {
    let lastTopic = null;
    return broadcast.agents.map((a, i) => {
      const sep = i > 0 ? '<span class="ac-broadcast-sep">,</span>' : '';
      let topicHtml = '';
      if (a.topic !== lastTopic) {
        topicHtml = `<span class="ac-topic">#${escapeHtml(a.topic)}</span>`;
        lastTopic = a.topic;
      }
      const agentHtml = `<span class="ac-agent"${_agentStyleAttr(a.agent)}>@${escapeHtml(a.agent)}${a.fresh ? '!' : ''}</span>`;
      return sep + topicHtml + agentHtml;
    }).join('');
  }
  const rm = String(route || '').match(new RegExp(`^#(${TOPIC_SLUG_SRC})(?:@(${AGENT_SLUG_SRC}))?(!\\d*)?$`));
  if (rm) return _acRouteLabel(rm[1], (rm[2] || '') + (rm[3] || ''));
  // Neither parser resolved this route — e.g. a join whose origins span
  // different topics leaves a bare `@target` topic-ambiguous, so
  // parseRouteChain returns null while the composer is still mid-type.
  // Render the raw tokens instead of going blank; it becomes a normal
  // colored/parsed label again once the missing piece (usually the target's
  // #topic) is typed.
  return _coloredRouteHtml(route);
}

function _acLastPrompt(prompt) {
  if (!prompt) return '';
  return `<span class="ac-last-badge">last</span> ${escapeHtml(truncate(prompt, 55))}`;
}

function topicAutocompleteItems(topics, replacingSlug) {
  return topics.map(t => ({
    label: _acRouteLabel(t.name, t.agent || '', t.last_backend || null),
    insert: '#' + t.name,
    replaceSlug: replacingSlug,
    deleteTopic: t.name,
    meta: t.active ? '● live' : t.queue_depth > 0 ? `queue ${t.queue_depth}` : '',
    sub: _acLastPrompt(t.last_prompt),
  }));
}

async function updateAutocomplete() {
  const val = input.value;
  const promptSeparator = editingExpandedSlug ? val.indexOf(' ') : -1;
  const slugVal = promptSeparator >= 0 ? val.slice(0, promptSeparator) : val;
  const replacingSlug = editingExpandedSlug && promptSeparator >= 0;
  if (editingExpandedSlug) {
    if (slugVal === originalExpandedRoute?.tag) {
      openRouteHistoryAutocomplete(null, slugVal, originalExpandedRoute.lookback);
      return;
    }
    if (slugVal === '#' && openRouteHistoryAutocomplete(null, '')) return;
  }
  if (editingExpandedSlug && acItems[0]?.routeHistory) hideAutocomplete();

  const loop = parseLoopRoute(slugVal);
  if (loop) {
    _acRender([{ label: _acRouteHtml(loop.loopRoute), insert: loop.loopRoute, routeTarget: loop }], 'Routes');
    return;
  }

  // Command popup: message portion starts with /
  const { message: msgPart, agent: commandAgent } = parseInput(val);
  if (!editingExpandedSlug && msgPart.startsWith('/')) {
    const slashIdx = val.lastIndexOf('/');
    const before   = val.slice(0, slashIdx);           // prefix to preserve (#topic@alias )
    const partial  = msgPart.slice(1).toLowerCase();   // typed after /
    const matched  = SQUID_COMMANDS.filter(c => (c.name !== 'pair' || shoreEnabled) && (
      c.name.toLowerCase().startsWith(partial) ||
      (c.alias && c.alias.toLowerCase().startsWith(partial)))
    );
    if (matched.some(c => c.name === 'login')) {
      const selectedAgent = commandAgent || stickyChip?.agent;
      const agents = selectedAgent ? await _acAgents() : [];
      if (input.value !== val || editingExpandedSlug ||
          selectedAgent !== (parseInput(val).agent || stickyChip?.agent)) return;
      const harness = agents.find(agent => agent.name === selectedAgent)?.harness;
      if (!LOGIN_HARNESSES.has(harness)) matched.splice(matched.findIndex(c => c.name === 'login'), 1);
    }
    if (matched.length) {
      _acRender(matched.map(c => ({
        label:   `<span class="ac-cmd">/${c.name}${c.alias ? ', /' + c.alias : ''}</span>`,
        sub:     c.desc,
        insert:  before + '/' + c.name,
        execute: !c.args,
      })), 'Commands');
    } else {
      hideAutocomplete();
    }
    return;
  }

  // An active chip already owns routing (parseInput reuses it unconditionally
  // now — see _maybeCollapseExpandedSlug/_maybePromoteSlug), so "#topic@agent"
  // typed as ordinary message text no longer functions as a route unless the
  // chip is explicitly opened for editing first. Route-shaped autocomplete
  // would be misleading in that state — picking a suggestion would just
  // insert literal text, not set a route — so skip it and fall through to
  // the same handling any other message text gets (prompt history, below).
  const routeSyntaxActive = !stickyChip || editingExpandedSlug;
  const chainSyntaxActive = routeSyntaxActive || new RegExp(`^#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:[+,](?:#${TOPIC_SLUG_SRC})?(?:@${AGENT_SLUG_SRC})?!?)*(?:<>?|>|=>)`).test(slugVal);
  const broadcastSyntaxActive = routeSyntaxActive || new RegExp(`^#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:,(?:#${TOPIC_SLUG_SRC}@?${AGENT_SLUG_PARTIAL_SRC}|@${AGENT_SLUG_PARTIAL_SRC}|#${TOPIC_SLUG_SRC}|${AGENT_SLUG_PARTIAL_SRC})!?)*,$`).test(slugVal);
  const mTopic = routeSyntaxActive && slugVal.match(new RegExp(`^#(${TOPIC_SLUG_PARTIAL_SRC})[!]?$`));
  const mMultiOriginChainAlias = chainSyntaxActive && slugVal.match(new RegExp(`^(#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:[+,](?:#${TOPIC_SLUG_SRC})?(?:@${AGENT_SLUG_SRC})?!?)+)(<>?|>|=>)(?:@?)(${AGENT_SLUG_PARTIAL_SRC})(!)?$`));
  const mChainAlias = chainSyntaxActive && slugVal.match(new RegExp(`^#(${TOPIC_SLUG_SRC})@(${AGENT_SLUG_SRC})(!)?(<>?|=>|>)(?:@?)(${AGENT_SLUG_PARTIAL_SRC})(!)?$`));
  const mChainTopicTarget = chainSyntaxActive && slugVal.match(new RegExp(`^#(${TOPIC_SLUG_SRC})@(${AGENT_SLUG_SRC})(!)?(<>?|=>|>)#(${TOPIC_SLUG_PARTIAL_SRC})$`));
  const mAlias = routeSyntaxActive && slugVal.match(new RegExp(`^#(${TOPIC_SLUG_SRC})@(${AGENT_SLUG_PARTIAL_SRC})(!\\d*)?$`));
  // Origin Broadcast (ADR-0032): autocomplete for whichever trailing atom is
  // currently being typed after the last comma — everything before it (the
  // already-typed atoms) is preserved verbatim, never rewritten. `,` and
  // `,@agent` suggest agents; `,#topic` suggests topics; `,#topic@agent`
  // suggests agents scoped to the explicit topic if one was typed, else to
  // the rolling-anchor topic that atom would currently inherit.
  const _BROADCAST_PREFIX_SRC = `#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}!?(?:,(?:#${TOPIC_SLUG_SRC}@${AGENT_SLUG_SRC}|#${TOPIC_SLUG_SRC}|@${AGENT_SLUG_SRC})!?)*`;
  const mBroadcastFull = broadcastSyntaxActive && slugVal.match(new RegExp(`^(${_BROADCAST_PREFIX_SRC}),#(${TOPIC_SLUG_SRC})@(${AGENT_SLUG_PARTIAL_SRC})$`));
  const mBroadcastAgent = broadcastSyntaxActive && slugVal.match(new RegExp(`^(${_BROADCAST_PREFIX_SRC}),@?(${AGENT_SLUG_PARTIAL_SRC})$`));
  const mBroadcastTopic = broadcastSyntaxActive && slugVal.match(new RegExp(`^(${_BROADCAST_PREFIX_SRC}),#(${TOPIC_SLUG_PARTIAL_SRC})$`));
  if (mBroadcastFull || mBroadcastAgent) {
    const prefix = mBroadcastFull ? mBroadcastFull[1] : mBroadcastAgent[1];
    const explicitTopic = mBroadcastFull ? mBroadcastFull[2].toLowerCase() : null;
    const agentPrefix = (mBroadcastFull ? mBroadcastFull[3] : mBroadcastAgent[2]).toLowerCase();
    let topic = explicitTopic;
    if (!topic) {
      const resolved = _resolveBroadcastAtoms(prefix.split(','));
      topic = resolved ? resolved[resolved.length - 1].topic : null;
    }
    if (!topic) { hideAutocomplete(); return; }
    const prefixAgentKeys = new Set((_resolveBroadcastAtoms(prefix.split(',')) || [])
      .map(a => `${a.topic}\0${String(a.agent || '').toLowerCase()}`));
    const [agents, history] = await Promise.all([
      _acAgents(),
      fetch(`/topics/${encodeURIComponent(topic)}/agents/history`).then(r => r.ok ? r.json() : []).catch(() => []),
    ]);
    if (input.value !== val) return;
    const usedNames = new Set(history.map(h => h.agent));
    const backendByAgent = new Map(agents.map(a => [a.name, a.backend]));
    let items = [];
    const topicPrefix = explicitTopic ? `#${topic}` : ''; // omit if the topic was inherited, not typed
    const addItem = (name, fresh, sub, meta) => {
      if (prefixAgentKeys.has(`${topic}\0${String(name || '').toLowerCase()}`)) return;
      const route = `${prefix},${topicPrefix}@${name}${fresh ? '!' : ''}`;
      items.push({
        label: _acRouteHtml(route),
        insert: route,
        replaceSlug: replacingSlug,
        sub,
        meta: fresh ? 'fresh' : meta,
      });
    };
    for (const h of history) {
      if (!h.agent.toLowerCase().startsWith(agentPrefix)) continue;
      // ADR-0032: autocomplete should prefer `!` on broadcast origins —
      // comparing agents usually wants independent fresh takes.
      addItem(h.agent, true, _acLastPrompt(h.last_adhoc_prompt));
      addItem(h.agent, false, _acLastPrompt(h.last_prompt));
    }
    appendMatchingRouteHistoryItems(items, slugVal);
    if (agentPrefix) {
      for (const a of agents) {
        if (usedNames.has(a.name)) continue;
        if (!a.name.toLowerCase().startsWith(agentPrefix)) continue;
        addItem(a.name, true, '', a.backend);
        addItem(a.name, false, '', a.backend);
      }
    }
    _acRender(items.slice(0, 10), 'Routes');
  } else if (mBroadcastTopic) {
    const prefix = mBroadcastTopic[1];
    const topicPrefix = mBroadcastTopic[2].toLowerCase();
    const topics = await _acTopics();
    if (input.value !== val) return;
    _acRender(
      topics.filter(t => t.name.toLowerCase().startsWith(topicPrefix)).slice(0, 8)
        .map(t => ({
          label: _acRouteLabel(t.name, t.agent || '', t.last_backend || null),
          insert: `${prefix},#${t.name}`,
          replaceSlug: replacingSlug,
          meta: t.active ? '● live' : t.queue_depth > 0 ? `queue ${t.queue_depth}` : '',
          sub: _acLastPrompt(t.last_prompt),
        })),
      'Routes'
    );
  } else if (mTopic) {
    const prefix = mTopic[1].toLowerCase();
    const topics = await _acTopics();
    if (input.value !== val) return;
    _acRender(
      topicAutocompleteItems(topics.filter(t => t.name.toLowerCase().startsWith(prefix)).slice(0, 8), replacingSlug),
      'Routes'
    );
  } else if (mMultiOriginChainAlias) {
    const originGroup = mMultiOriginChainAlias[1];
    const operator = mMultiOriginChainAlias[2].startsWith('<') ? '<>' : mMultiOriginChainAlias[2];
    const prefix = mMultiOriginChainAlias[3].toLowerCase();
    const targetFreshTyped = mMultiOriginChainAlias[4] !== undefined;
    const resolvedOrigins = _resolveBroadcastAtoms(originGroup.split(/[+,]/));
    const topic = resolvedOrigins && new Set(resolvedOrigins.map(a => a.topic)).size === 1 ? resolvedOrigins[0].topic : null;
    const [agents, history] = await Promise.all([
      _acAgents(),
      topic ? fetch(`/topics/${encodeURIComponent(topic)}/agents/history`).then(r => r.ok ? r.json() : []).catch(() => []) : Promise.resolve([]),
    ]);
    if (input.value !== val) return;

    const usedNames = new Set(history.map(h => h.agent));
    const backendByAgent = new Map(agents.map(a => [a.name, a.backend]));
    let items = [];
    const routePrefix = `${originGroup}${operator}@`;
    const addChainItem = (agentName, fresh, meta) => {
      const route = `${routePrefix}${agentName}${fresh ? '!' : ''}`;
      items.push({
        label: _acRouteHtml(route),
        insert: route,
        replaceSlug: replacingSlug,
        promoteRoute: true,
        sub: _acLastPrompt(lastPromptForFlowRoute(route)),
        meta,
      });
    };

    for (const h of history) {
      if (!h.agent.toLowerCase().startsWith(prefix)) continue;
      if (targetFreshTyped) {
        addChainItem(h.agent, true, 'fresh');
        continue;
      }
      addChainItem(h.agent, false, backendByAgent.get(h.agent) || null);
      addChainItem(h.agent, true, 'fresh');
    }

    for (const a of agents) {
      if (usedNames.has(a.name)) continue;
      if (!a.name.toLowerCase().startsWith(prefix)) continue;
      addChainItem(a.name, targetFreshTyped, targetFreshTyped ? 'fresh' : a.backend);
    }

    appendMatchingRouteHistoryItems(items, slugVal);
    _acRender(items.slice(0, 10), 'Routes');
  } else if (mChainTopicTarget) {
    const originTopic = mChainTopicTarget[1];
    const originAgent = mChainTopicTarget[2];
    const originFresh = mChainTopicTarget[3] || '';
    const operator = mChainTopicTarget[4].startsWith('<') ? '<>' : mChainTopicTarget[4];
    const topicPrefix = mChainTopicTarget[5].toLowerCase();
    const topics = await _acTopics();
    if (input.value !== val) return;
    const items = topics.filter(t => t.name.toLowerCase().startsWith(topicPrefix)).slice(0, 8)
      .map(t => {
        const route = `#${originTopic}@${originAgent}${originFresh}${operator}#${t.name}`;
        return {
        label: escapeHtml(route),
        insert: route,
        replaceSlug: replacingSlug,
        promoteRoute: true,
        meta: t.active ? '● live' : t.queue_depth > 0 ? `queue ${t.queue_depth}` : '',
        sub: _acLastPrompt(lastPromptForFlowRoute(route)),
      };
      });
    appendMatchingRouteHistoryItems(items, slugVal);
    _acRender(items.slice(0, 10), 'Routes');
  } else if (mChainAlias) {
    const topic = mChainAlias[1];
    const originAgent = mChainAlias[2];
    const originFresh = mChainAlias[3] || '';
    // Autocomplete offers agents as soon as the operator starts (e.g. a bare
    // "<"), not just once it's fully typed as "<>" — auto-close the bracket
    // since numbered rounds ("<N>") aren't accepted yet.
    const operator = mChainAlias[4].startsWith('<') ? '<>' : mChainAlias[4];
    const prefix = mChainAlias[5].toLowerCase();
    const targetFreshTyped = mChainAlias[6] !== undefined;
    const [agents, history] = await Promise.all([
      _acAgents(),
      fetch(`/topics/${encodeURIComponent(topic)}/agents/history`).then(r => r.ok ? r.json() : []).catch(() => []),
    ]);
    if (input.value !== val) return;

    const usedNames = new Set(history.map(h => h.agent));
    const backendByAgent = new Map(agents.map(a => [a.name, a.backend]));
    const items = [];
    const routePrefix = `#${topic}@${originAgent}${originFresh}${operator}@`;
    const addChainItem = (agentName, fresh, meta) => {
      const route = `${routePrefix}${agentName}${fresh ? '!' : ''}`;
      items.push({
        label: _acRouteHtml(route),
        insert: route,
        replaceSlug: replacingSlug,
        promoteRoute: true,
        sub: _acLastPrompt(lastPromptForFlowRoute(route)),
        meta,
      });
    };

    for (const h of history) {
      if (!h.agent.toLowerCase().startsWith(prefix)) continue;
      if (targetFreshTyped) {
        addChainItem(h.agent, true, 'fresh');
        continue;
      }
      addChainItem(h.agent, false, backendByAgent.get(h.agent) || null);
      addChainItem(h.agent, true, 'fresh');
    }

    for (const a of agents) {
      if (usedNames.has(a.name)) continue;
      if (!a.name.toLowerCase().startsWith(prefix)) continue;
      addChainItem(a.name, targetFreshTyped, targetFreshTyped ? 'fresh' : a.backend);
    }

    appendMatchingRouteHistoryItems(items, slugVal);
    _acRender(items.slice(0, 10), 'Routes');
  } else if (mAlias) {
    const topic  = mAlias[1];
    const prefix = mAlias[2].toLowerCase();
    const adhocSuffix = mAlias[3] || '';
    const preserveAdhocSuffix = mAlias[3] !== undefined;
    const [agents, history] = await Promise.all([
      _acAgents(),
      fetch(`/topics/${encodeURIComponent(topic)}/agents/history`).then(r => r.ok ? r.json() : []).catch(() => []),
    ]);
    if (input.value !== val) return;

    const usedNames = new Set(history.map(h => h.agent));
    const backendByAgent = new Map(agents.map(a => [a.name, a.backend]));
    const items = [];
    const isDefault = topic.toLowerCase() === 'default';

    // Used agents — with last prompt
    for (const h of history) {
      if (!h.agent.toLowerCase().startsWith(prefix)) continue;
      if (preserveAdhocSuffix) {
        items.push({
          label:  _acRouteLabel(topic, h.agent + adhocSuffix, backendByAgent.get(h.agent) || null),
          insert: `#${topic}@${h.agent}${adhocSuffix}`,
          replaceSlug: replacingSlug,
          sub:    _acLastPrompt(h.last_adhoc_prompt),
          meta:   'adhoc',
        });
        continue;
      }
      // Default topic: suppress session variant — adhoc only
      if (!isDefault) {
        items.push({
          label:  _acRouteLabel(topic, h.agent, backendByAgent.get(h.agent) || null),
          insert: `#${topic}@${h.agent}`,
          replaceSlug: replacingSlug,
          sub:    _acLastPrompt(h.last_prompt),
        });
      }
      items.push({
        label:  _acRouteLabel(topic, h.agent + '!', backendByAgent.get(h.agent) || null),
        insert: `#${topic}@${h.agent}!`,
        replaceSlug: replacingSlug,
        sub:    _acLastPrompt(h.last_adhoc_prompt),
        meta:   'adhoc',
      });
    }

    // Other available agents — no prompt
    for (const a of agents) {
      if (usedNames.has(a.name)) continue;
      if (!a.name.toLowerCase().startsWith(prefix)) continue;
      if (preserveAdhocSuffix) {
        items.push({
          label:  _acRouteLabel(topic, a.name + adhocSuffix, a.backend),
          insert: `#${topic}@${a.name}${adhocSuffix}`,
          replaceSlug: replacingSlug,
          meta:   a.backend,
        });
        continue;
      }
      // Default topic: only offer adhoc variant
      items.push({
        label:  _acRouteLabel(topic, isDefault ? a.name + '!' : a.name, a.backend),
        insert: `#${topic}@${a.name}${isDefault ? '!' : ''}`,
        replaceSlug: replacingSlug,
        meta:   a.backend,
      });
    }

    appendMatchingRouteHistoryItems(items, slugVal);
    _acRender(items.slice(0, 10), 'Routes');
  } else if (editingExpandedSlug) {
    hideAutocomplete();
  } else if (promptHistory.length || getFavoritePrompts().length || (acOpen && acEl.querySelector('[data-stash-tab]'))) {
    renderPromptStash(null, { query: val });
  } else {
    hideAutocomplete();
  }
}

// ── pull-to-refresh (bottom overscroll) ──────────────────────────────────────

function initPullToRefresh() {
  let startY = 0;
  let startedAtBottom = false;
  const GESTURE_ZONE = 64; // px from bottom edge reserved for Android nav gesture
  const REFRESH_DRAG_THRESHOLD = 480;

  messages.addEventListener('touchstart', (e) => {
    const y = e.touches[0].clientY;
    // Ignore touches starting in the Android system gesture zone
    if (y > window.innerHeight - GESTURE_ZONE) return;
    startY = y;
    // Gesture recognition tolerates being near the edge; message following
    // uses the strict bottom check independently.
    startedAtBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 150;
  }, { passive: true });

  messages.addEventListener('touchend', (e) => {
    if (!startedAtBottom || !startY) return;
    const dy = startY - e.changedTouches[0].clientY; // positive = finger moved up
    if (dy > REFRESH_DRAG_THRESHOLD) void syncConnectionHistory(true, true);
    startY = 0;
  }, { passive: true });
}

// ── boot banner ──────────────────────────────────────────────────────────────

const BOOT_FALLBACK_TEXT = 'More Done, Less Tokens';
const INSIGHTS_URL = 'https://agentsquid.ai/insights.json';

const BOOT_LOGO_ART = ` 🦑 AGENT
 ██████╗ ██████╗ ██╗   ██╗██╗██████╗
██╔════╝██╔═══██╗██║   ██║██║██╔══██╗
╚█████╗ ██║   ██║██║   ██║██║██║  ██║
 ╚═══██╗██║▄▄ ██║██║   ██║██║██║  ██║
██████╔╝╚██████╔╝╚██████╔╝██║██████╔╝
╚═════╝  ╚══▀▀═╝  ╚═════╝ ╚═╝╚═════╝`;

const BOOT_LOGO_MOBILE = '🦑 AGENT-SQUID';

// ── streak ──────────────────────────────────────────────────────────────────

function _todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getStreak() {
  try {
    const dates = JSON.parse(localStorage.getItem('squid_active_days') || '[]');
    const set = new Set(dates);
    set.add(_todayKey());
    localStorage.setItem('squid_active_days', JSON.stringify([...set].sort().slice(-400)));
    let streak = 0;
    const d = new Date();
    while (true) {
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (set.has(k)) { streak++; d.setDate(d.getDate() - 1); }
      else break;
    }
    return streak;
  } catch { return 1; }
}

// ── insights fetch ─────────────────────────────────────────────────────────

async function fetchInsights() {
  try {
    // Cache-bust to avoid stale CDN edge cache
    const res = await fetch(`${INSIGHTS_URL}?_=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    localStorage.setItem('squid_insights', JSON.stringify(data));
    return data;
  } catch {
    try {
      return JSON.parse(localStorage.getItem('squid_insights'));
    } catch {}
    return null;
  }
}

// ── message picker ─────────────────────────────────────────────────────────

const MEASURE_DEFAULT_AGG = {
  turns: 'sum', sessions: 'sum', cost: 'sum',
  tokens_in: 'sum', tokens_out: 'sum', tokens_total: 'sum',
  cache_read: 'sum', cache_write: 'sum', new_input: 'sum',
  quota: 'sum', duration: 'sum',
  marked_bad: 'sum',
  cache_hit_rate: 'avg', avg_tokens_turn: 'sum',
};

function _measureRowValue(row, measure) {
  // Map measure name to the column in a /stats row.
  // Rows from get_aggregated_stats have fields like total_turns, cost_usd, etc.
  // Chart series values are in chart_{measure}_{agg} columns.
  switch (measure) {
    case 'turns': return row.total_turns || 0;
    case 'sessions': return row.sessions || 0;
    case 'cost': return row.cost_usd || 0;
    case 'tokens_in': return _statsInputTokens(row);
    case 'tokens_out': return row.output_tokens || 0;
    case 'tokens_total': return _statsInputTokens(row) + (row.output_tokens || 0);
    case 'cache_read': return _splitInputTokens(row).cacheRead;
    case 'cache_write': return _splitInputTokens(row).cacheWrite;
    case 'new_input': return _splitInputTokens(row).newInput;
    case 'cache_hit_rate': return _cacheHitRate(row) || 0;
    case 'avg_tokens_turn': return _avgTokensPerTurn(row) || 0;
    case 'quota': return row.quota_delta || 0;
    case 'marked_bad': return row.marked_bad || 0;
    case 'duration': return (row.duration_ms || 0) / 1000;
    default: return 0;
  }
}

function _aggregateRows(rows, measure, agg) {
  if (!rows.length) return 0;
  const vals = rows.map(r => _measureRowValue(r, measure)).filter(v => v != null);
  if (!vals.length) return 0;
  switch (agg) {
    case 'sum': return vals.reduce((a, b) => a + b, 0);
    case 'avg': return vals.reduce((a, b) => a + b, 0) / vals.length;
    case 'min': return Math.min(...vals);
    case 'max': return Math.max(...vals);
    default: return vals.reduce((a, b) => a + b, 0);
  }
}

function _fmtValue(raw, measure, fmt) {
  if (fmt === 'delta') {
    const sign = raw >= 0 ? '+' : '';
    return `${sign}${Math.round(raw)}`;
  }
  if (fmt === 'pp') {
    const sign = raw >= 0 ? '+' : '';
    return `${sign}${raw.toFixed(1)} pp`;
  }
  if (fmt === 'pct') {
    const sign = raw >= 0 ? '+' : '';
    return `${sign}${raw.toFixed(1)}%`;
  }
  // Default formatting by measure type
  if (measure === 'cache_hit_rate') return `${raw.toFixed(1)}%`;
  if (measure === 'cost') return `$${raw.toFixed(2)}`;
  if (measure === 'duration') {
    const m = Math.floor(raw / 60);
    const s = Math.round(raw % 60);
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  }
  return String(Math.round(raw));
}

async function resolveInsightMeasures(insights) {
  const measures = insights?.measures?.values;
  if (!measures || !measures.length) return null;

  const defaultPeriod = insights.measures.period || '7d';
  const dbMeasures = measures.filter(m => m.measure);

  if (!dbMeasures.length) return null;

  // Group by period to minimize API calls
  const groups = new Map();
  for (const m of dbMeasures) {
    const period = m.period || defaultPeriod;
    const hasCompare = !!m.compare;
    const key = `${period}|${hasCompare}`;
    if (!groups.has(key)) groups.set(key, { period, hasCompare, measures: [] });
    groups.get(key).measures.push(m);
  }

  const values = {};
  // Seed local/clock sources
  for (const m of measures) {
    if (m.source === 'local' && m.key === 'streak') values[m.key] = getStreak();
    if (m.source === 'clock' && m.key === 'hour') values[m.key] = new Date().getHours();
    if (m.source === 'clock' && m.key === 'dow') values[m.key] = new Date().getDay();
  }

  for (const [, group] of groups) {
    const days = Math.max(parseInt(group.period) || 7, 7);

    const fetchRows = async (anchor) => {
      const params = new URLSearchParams();
      params.set('period', days <= 14 ? 'weekly' : 'daily');
      params.set('days', String(days));
      if (anchor) params.set('anchor', anchor);
      if (group.measures[0].filter?.agent) params.set('agent', group.measures[0].filter.agent);
      if (group.measures[0].filter?.topic) params.set('topic', group.measures[0].filter.topic);
      if (group.measures[0].filter?.adhoc) params.set('adhoc', group.measures[0].filter.adhoc);
      try {
        const res = await fetch(`/stats?${params}`);
        return res.ok ? await res.json() : [];
      } catch { return []; }
    };

    const currentRows = await fetchRows();
    // Fetch the previous window as its own exact N-day query (anchored to
    // N days ago) instead of doubling the range and splitting rows in half —
    // weekly buckets are calendar-aligned (Sunday-start), not aligned to the
    // request's day count, so a 2N-day fetch can split into an uneven number
    // of buckets and a naive halfway slice mismatches window sizes badly.
    const prevRows = group.hasCompare
      ? await fetchRows(new Date(Date.now() - days * 86400000).toISOString())
      : null;

    for (const m of group.measures) {
      const agg = m.agg || MEASURE_DEFAULT_AGG[m.measure] || 'sum';

      if (m.compare === 'prev_period') {
        const cur = _aggregateRows(currentRows, m.measure, agg);
        const prev = _aggregateRows(prevRows, m.measure, agg);
        values[m.key] = cur - prev;  // raw delta for conditions
        values[`_${m.key}_cur`] = cur;   // current period raw value
        values[`_${m.key}_prev`] = prev;  // previous period raw value
      } else {
        values[m.key] = _aggregateRows(currentRows, m.measure, agg);
      }
    }
  }

  // Attach measure metadata for formatting during substitution
  values._measures = measures;
  return values;
}

function _evalCondition(value, cond) {
  if (cond === null || cond === undefined) return true;
  if (typeof cond === 'object' && cond !== null && !Array.isArray(cond)) {
    if ('eq' in cond) return value === cond.eq;
    if ('gte' in cond) return value >= cond.gte;
    if ('lte' in cond) return value <= cond.lte;
    if ('gt' in cond) return value > cond.gt;
    if ('lt' in cond) return value < cond.lt;
    if ('in' in cond) return cond.in.includes(value);
    if ('between' in cond) return value >= cond.between[0] && value < cond.between[1];
  }
  // Bare value: exact match
  return value === cond;
}

function pickBootMessage(insights, values) {
  const section = insights?.boot;
  if (!section || !section.templates) return section?.default || BOOT_FALLBACK_TEXT;

  const measures = values?._measures || [];
  const measureByKey = {};
  for (const m of measures) measureByKey[m.key] = m;

  // Fisher-Yates shuffle so every matching template gets equal probability.
  // `random` weights on individual templates still act as a per-template gate.
  const templates = [...section.templates];
  for (let i = templates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [templates[i], templates[j]] = [templates[j], templates[i]];
  }

  for (const t of templates) {
    const w = t.when || {};

    // Per-template random gate (optional — omit for equal distribution)
    if (w.random != null && Math.random() > w.random) continue;

    let match = true;
    for (const [key, cond] of Object.entries(w)) {
      if (key === 'random') continue;
      const raw = values[key];
      if (!_evalCondition(raw, cond)) { match = false; break; }
    }
    if (!match) continue;

    return t.text.replace(/\{(\w+)\}/g, (_, k) => {
      const raw = values[k];
      if (raw === undefined || raw === null) return `{${k}}`;
      const m = measureByKey[k];
      return _fmtValue(raw, m?.measure, m?.fmt);
    }) + (t.encore || '');
  }
  return section.default || BOOT_FALLBACK_TEXT;
}

// ── render ──────────────────────────────────────────────────────────────────

function bootLogoHtml(bubbleText) {
  const forced = Number(window.__squidBootLogoVariant);
  const variant = Number.isInteger(forced) && forced >= 0 && forced <= 2
    ? forced
    : Math.floor(Math.random() * 3);
  const logo = '<img class="boot-logo-icon" src="/favicon.png" width="400" height="400" alt="" />';
  const bubble = bubbleText ? `<div class="boot-logo-bubble">${bubbleText}</div>` : '';
  if (variant === 0) {
    return `<pre class="boot-art">${BOOT_LOGO_ART}</pre>` +
      `<div class="boot-art-mobile">${BOOT_LOGO_MOBILE}</div>`;
  }
  if (variant === 1) {
    return `<div class="boot-logo-lockup boot-logo-squid-only">${logo}</div>`;
  }
  return `<div class="boot-logo-lockup boot-logo-talking-squid">${logo}${bubble}</div>`;
}

// Keep client-only banners between the same turns when server history is rebuilt.
function rememberBootBannerPositions() {
  const rows = [...messages.children];
  rows.forEach((banner, index) => {
    if (!banner.classList.contains('boot-banner')) return;
    const before = rows.slice(0, index).map(el => el.dataset.msgId).filter(Boolean);
    const after = rows.slice(index + 1).map(el => el.dataset.msgId).filter(Boolean);
    if (before.length || after.length || !banner._historyNeighbors) {
      banner._historyNeighbors = { before, after };
    }
  });
}

function restoreBootBannerPositions() {
  for (const banner of messages.querySelectorAll(':scope > .boot-banner')) {
    const neighbors = banner._historyNeighbors;
    if (!neighbors) continue;
    const following = neighbors.after.map(id => messages.querySelector(`:scope > [data-msg-id="${id}"]`)).find(Boolean);
    if (following) {
      const anchor = following.classList.contains('msg-thinking')
        ? liveGroupElements(following)[0] : following;
      messages.insertBefore(banner, anchor);
      continue;
    }
    const previousId = [...neighbors.before].reverse().find(id => messages.querySelector(`:scope > [data-msg-id="${id}"]`));
    if (!previousId) continue;
    const matches = messages.querySelectorAll(`:scope > [data-msg-id="${previousId}"]`);
    let previous = matches[matches.length - 1];
    // Include this turn's timestamp, stats and diff blocks, and prior banners.
    while (previous.nextElementSibling && previous.nextElementSibling !== banner &&
           !previous.nextElementSibling.dataset.msgId &&
           !previous.nextElementSibling.classList.contains('msg')) {
      previous = previous.nextElementSibling;
    }
    previous.after(banner);
  }
}

async function appendBootBannerAtBottom(el, { followBottom = false, beforePending = false } = {}) {
  await initialHistoryReady;
  const shouldFollow = followBottom || isAtBottom();
  // Recovered pending turns can appear between completed replies. Only a
  // pending turn after the last completed reply can anchor the startup banner.
  let live = beforePending ? messages.querySelector(':scope > .msg.user:not(.history-item)') : null;
  if (beforePending && !live) {
    for (let row = messages.lastElementChild; row; row = row.previousElementSibling) {
      if (row.matches('.msg.assistant:not(.msg-thinking), .msg-thinking-done, .prompt-only-history-item')) break;
      if (row.matches('.msg-thinking')) live = row;
    }
  }
  const anchor = live?.classList.contains('msg-thinking') ? liveGroupElements(live)[0] : live;
  messages.insertBefore(el, anchor);
  rememberBootBannerPositions();
  if (!shouldFollow) return;

  messages.scrollTop = messages.scrollHeight;
  const alignedTop = messages.scrollTop;
  const images = [...el.querySelectorAll('img')];
  await Promise.all(images.map(img => img.complete
    ? Promise.resolve()
    : new Promise(resolve => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      })));
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  // Preserve an intentional user scroll made while the logo was loading. If
  // Safari merely left scrollTop unchanged while late layout grew scrollHeight,
  // finish the original follow-to-bottom operation.
  if (isAtBottom() || Math.abs(messages.scrollTop - alignedTop) < 2) {
    messages.scrollTop = messages.scrollHeight;
  }
}

async function currentBootMessage() {
  const insightsPromise = fetchInsights();
  const streak = getStreak();
  const now = new Date();
  const insights = await insightsPromise;
  const values = (await resolveInsightMeasures(insights)) || {};
  // Always seed clock sources even if measures block is absent
  if (!values.streak) values.streak = streak;
  if (values.hour === undefined) values.hour = now.getHours();
  if (values.dow === undefined) values.dow = now.getDay();
  return pickBootMessage(insights, values);
}

async function showBootBanner() {
  try {
    const res = await fetch('/health');
    if (!res.ok) return;
    const data = await res.json();
    _providerMetadata = data.providers || {};
    _harnessMetadata = {};
    for (const h of (data.harnesses || [])) _harnessMetadata[h.id] = h;
    updateSettingsFromHealth(data);
    checkForSquidUpdate(data.version);
    await updateActiveQuotaGauge();
    if (activeQuotaBackend) fetchQuotaForBackend(activeQuotaBackend);
    const bootTime = data.boot_time ? fmtTime(data.boot_time) : '';

    const bubbleText = await currentBootMessage();

    const el = document.createElement('div');
    el.className = 'boot-banner';
    el.innerHTML = bootLogoHtml(bubbleText) +
      `<div class="boot-meta">AgentSquid${bootTime ? `  ·  started ${bootTime}` : ''}</div>`;
    await appendBootBannerAtBottom(el, { beforePending: true });

    const anyAvailable = (data.harnesses || []).some(h => h.installed);
    if (!anyAvailable) {
      const setup = document.createElement('div');
      setup.className = 'no-agent-setup';
      const agents = [
        { name: 'Claude Code',  cmd: 'curl -fsSL https://claude.ai/install.sh | bash' },
        { name: 'Codex',        cmd: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh' },
        { name: 'Cursor Agent', cmd: 'curl -fsS https://cursor.com/install | bash' },
        { name: 'OpenCode',     cmd: 'curl -fsSL https://opencode.ai/install | bash' },
      ];
      setup.innerHTML = `
        <div class="no-agent-title">No coding agents found</div>
        <div class="no-agent-sub">Install at least one to get started, then restart Squid.</div>
        <div class="no-agent-list">
          ${agents.map(a => `
            <div class="no-agent-row">
              <span class="no-agent-name">${a.name}</span>
              <code class="no-agent-cmd">${a.cmd}</code>
              <button class="no-agent-copy" data-cmd="${a.cmd}">copy</button>
            </div>`).join('')}
        </div>
        <div class="no-agent-restart">Then restart squid.</div>`;
      setup.querySelectorAll('.no-agent-copy').forEach(btn => {
        btn.addEventListener('click', () => {
          navigator.clipboard.writeText(btn.dataset.cmd).then(() => {
            btn.textContent = 'copied';
            setTimeout(() => { btn.textContent = 'copy'; }, 1500);
          });
        });
      });
      const shouldFollowSetup = isAtBottom();
      messages.appendChild(setup);
      if (shouldFollowSetup) messages.scrollTop = messages.scrollHeight;
    }
  } catch {
    // Reachability belongs to the connection banner, which clears on recovery.
    // A transcript error would become stale independently of that state.
  }
}

// ── ctx popup ─────────────────────────────────────────────────────────────────

function showCtxPopup(spanEl) {
  let popup = document.getElementById('ctx-popup');
  if (!popup) {
    popup = document.createElement('div');
    popup.id = 'ctx-popup';
    document.getElementById('app').appendChild(popup);
  }
  if (popup._forSpanEl === spanEl && popup.classList.contains('open')) {
    popup.classList.remove('open');
    popup._forSpanEl = null;
    return;
  }
  popup._forSpanEl = spanEl;
  popup._forStatsTurnsEl = null;
  _setCtxPopupLayer(popup, spanEl.closest(CTX_POPUP_MODAL_SCOPE) ? 'modal-context-popup' : 'page-context-popup');

  const sid    = spanEl.dataset.sessionId || '';
  const flowRunId = spanEl.dataset.flowRunId || '';
  const msgId  = spanEl.dataset.msgId || '';
  const cwd    = spanEl.dataset.cwd || '';
  const agent  = spanEl.dataset.agent || '';
  const mem    = spanEl.dataset.mem === 'true';
  const topic  = spanEl.dataset.topic || '';
  const sessionTurnCount = parseInt(spanEl.dataset.sessionTurnCount || '0', 10) || 0;
  const pinIds = JSON.parse(spanEl.dataset.pinnedIds || '[]');
  const attachedPaths = JSON.parse(spanEl.dataset.attachedPaths || '[]');
  const hasTrace = spanEl.dataset.hasTrace === 'true';
  const shell = spanEl.dataset.shell === 'true';

  let html = '';
  if (msgId) {
    html += `<div class="ctx-popup-row ctx-popup-jump-row" data-jump-msg-id="${escapeHtml(msgId)}"><span class="ctx-popup-key">message</span><span class="ctx-popup-val ctx-popup-link" title="/jump ${escapeHtml(msgId)}">#${escapeHtml(msgId)}</span></div>`;
  }
  if (flowRunId) {
    html += `<div class="ctx-popup-row ctx-popup-jump-row" data-jump-flow-run-id="${escapeHtml(flowRunId)}"><span class="ctx-popup-key">flow run</span><span class="ctx-popup-val ctx-popup-link" title="/jump flow:${escapeHtml(flowRunId)}">${escapeHtml(flowRunId)}</span></div>`;
    html += '<button type="button" class="proc-stop-btn ctx-flow-stop" hidden>Stop Flow</button>';
  }
  if (shell) {
    const shellCwd = spanEl.dataset.shellCwd || '';
    const shellExit = spanEl.dataset.shellExit || '';
    if (shellCwd) html += `<div class="ctx-popup-row ctx-popup-cwd-row" data-cwd="${escapeHtml(shellCwd)}"><span class="ctx-popup-key">cwd</span><span class="ctx-popup-val ctx-popup-link" title="Open in file viewer">${escapeHtml(shellCwd)}</span></div>`;
    if (shellExit) html += `<div class="ctx-popup-row"><span class="ctx-popup-key">exit</span><span class="ctx-popup-val">${escapeHtml(shellExit)}</span></div>`;
  }
  if (!shell && (sid || cwd)) {
    if (sid && agent) {
      html += `<div class="ctx-popup-row ctx-popup-session-row" data-session-id="${escapeHtml(sid)}" data-agent="${escapeHtml(agent)}" data-cwd="${escapeHtml(cwd)}" data-msg-id="${escapeHtml(msgId)}"><span class="ctx-popup-key">session</span><span class="ctx-popup-val ctx-popup-link" title="Open raw session log">${sid}</span></div>`;
    } else {
      html += `<div class="ctx-popup-row"><span class="ctx-popup-key">session</span><span class="ctx-popup-val">${sid}</span></div>`;
    }
    if (sessionTurnCount > 0) {
      html += `<div class="ctx-popup-row"><span class="ctx-popup-key">session context</span><span class="ctx-popup-val">${sessionTurnCount} turn${sessionTurnCount !== 1 ? 's' : ''}</span></div>`;
    }
    if (cwd) html += `<div class="ctx-popup-row ctx-popup-cwd-row" data-cwd="${escapeHtml(cwd)}"><span class="ctx-popup-key">cwd</span><span class="ctx-popup-val ctx-popup-link" title="Open in file viewer">${cwd}</span></div>`;
  } else if (!shell && sessionTurnCount > 0) {
    html += `<div class="ctx-popup-row"><span class="ctx-popup-key">session context</span><span class="ctx-popup-val">${sessionTurnCount} turn${sessionTurnCount !== 1 ? 's' : ''}</span></div>`;
  }
  if (!shell && mem && topic) {
    if (html) html += `<div class="ctx-popup-divider"></div>`;
    html += `<div class="ctx-popup-row ctx-popup-mem-row" data-topic="${topic}">
      <span class="ctx-popup-key">memory</span>
      <span class="ctx-popup-val ctx-popup-link">#${topic}</span>
    </div>`;
  }
  if (!shell && pinIds.length) {
    if (html) html += `<div class="ctx-popup-divider"></div>`;
    html += `<div class="ctx-popup-row"><span class="ctx-popup-key">pins</span></div>`;
    pinIds.forEach(id => {
      html += `<div class="ctx-popup-pin" data-pin-id="${id}">
        <span class="ctx-popup-tag">#${id}</span>
        <span class="ctx-popup-preview" id="ctx-pin-preview-${id}">loading…</span>
      </div>`;
    });
  }
  if (attachedPaths.length) {
    if (html) html += '<div class="ctx-popup-divider"></div>';
    html += '<div class="ctx-popup-row"><span class="ctx-popup-key">files</span></div>';
    for (const path of attachedPaths) {
      const url = '/localfile?' + new URLSearchParams({ path });
      html += `<div class="ctx-popup-row"><a class="ctx-popup-val ctx-popup-link" data-attached-path="${escapeHtml(path)}" href="${escapeHtml(url)}" title="${escapeHtml(path)}">${escapeHtml(path.split('/').pop())}</a></div>`;
    }
  }
  if (!shell && msgId && hasTrace) {
    if (html) html += `<div class="ctx-popup-divider"></div>`;
    html += `<div class="ctx-popup-row ctx-popup-trace-row" data-msg-id="${msgId}">
      <span class="ctx-popup-key">trace</span>
      <span class="ctx-popup-val ctx-popup-link">thoughts</span>
    </div>`;
  }
  if (msgId && !shell) html += '<div id="ctx-sources-section"></div>';
  if (topic) html += `<div id="ctx-roots-section"></div>`;
  if (!html) html = `<div class="ctx-popup-row"><span class="ctx-popup-key">${spanEl.textContent.trim()}</span></div>`;

  popup.innerHTML = html;
  popup.classList.add('open');

  const flowStop = popup.querySelector('.ctx-flow-stop');
  if (flowStop) {
    const flowUrl = `/chat/flow/${encodeURIComponent(flowRunId)}`;
    fetch(`${flowUrl}/steps?after_id=${Number.MAX_SAFE_INTEGER}`)
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.can_stop && flowStop.isConnected) flowStop.hidden = false;
      })
      .catch(() => {});
    flowStop.addEventListener('click', async event => {
      event.stopPropagation();
      flowStop.disabled = true;
      try {
        const response = await fetch(`${flowUrl}/stop`, { method: 'POST' });
        if (!response.ok) throw new Error('Could not stop Flow');
        const { status } = await response.json();
        flowStop.textContent = status === 'cancelled' ? 'Flow stopped' : 'Flow ended';
      } catch {
        flowStop.disabled = false;
        flowStop.textContent = 'Retry Stop Flow';
      }
    });
  }

  if (msgId && !shell) loadCtxSources(popup, spanEl, msgId);

  const messageRow = popup.querySelector('.ctx-popup-jump-row[data-jump-msg-id]');
  if (messageRow) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'trace-tool-copy ctx-message-copy';
    copy.title = 'Copy message ID';
    copy.setAttribute('aria-label', 'Copy message ID');
    copy.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">content_copy</span>';
    copy.addEventListener('click', async event => {
      event.stopPropagation();
      const icon = copy.querySelector('.material-symbols-outlined');
      try {
        await navigator.clipboard.writeText(msgId);
        icon.textContent = 'check';
        copy.title = 'Copied';
      } catch {
        icon.textContent = 'error';
        copy.title = 'Copy failed';
      }
      setTimeout(() => {
        icon.textContent = 'content_copy';
        copy.title = 'Copy message ID';
      }, 1200);
    });
    messageRow.appendChild(copy);
  }

  popup.querySelectorAll('.ctx-popup-jump-row .ctx-popup-link').forEach(link => {
    link.addEventListener('click', e => {
      e.stopPropagation();
      const row = link.closest('.ctx-popup-jump-row');
      const jumpMsgId = row.dataset.jumpMsgId ? parseInt(row.dataset.jumpMsgId, 10) : null;
      const jumpFlowRunId = row.dataset.jumpFlowRunId || null;
      jumpToMessage(jumpMsgId, jumpFlowRunId);
    });
  });

  const memRow = popup.querySelector('.ctx-popup-mem-row');
  if (memRow) {
    memRow.addEventListener('click', () => {
      _closeCtxPopup(popup);
      openMemoryEditor(memRow.dataset.topic);
    });
  }

  popup.querySelectorAll('a[data-attached-path]').forEach(link => {
    link.addEventListener('click', e => {
      e.preventDefault();
      _closeCtxPopup(popup);
      openFileViewer(link.dataset.attachedPath);
    });
  });

  const cwdRow = popup.querySelector('.ctx-popup-cwd-row');
  if (cwdRow) {
    cwdRow.addEventListener('click', () => {
      _closeCtxPopup(popup);
      openFileViewer(cwdRow.dataset.cwd);
    });
  }

  const sessionRow = popup.querySelector('.ctx-popup-session-row');
  if (sessionRow) {
    sessionRow.addEventListener('click', async () => {
      const valEl = sessionRow.querySelector('.ctx-popup-val');
      const original = valEl.textContent;
      const { sessionId, agent: rowAgent, cwd: rowCwd, msgId: rowMsgId } = sessionRow.dataset;
      try {
        const q = new URLSearchParams({ agent: rowAgent, session_id: sessionId, cwd: rowCwd || '' });
        const { path, entries, source, turns } = await fetch(`/session-log?${q}`).then(r => r.json());
        if (path) {
          const text = await fetch('/localfile?' + new URLSearchParams({ path, _t: Date.now() })).then(r => r.text());
          _closeCtxPopup(popup);
          openLogViewer(sessionId, _parseJsonlEntries(text),
            source === 'agy-ndjson' ? 'AGY output captured by Squid. Includes submitted prompts and native events from when capture began.' : undefined,
            turns, rowMsgId, path);
        } else if (entries) {
          _closeCtxPopup(popup);
          openLogViewer(
            `opencode ${sessionId}`, entries,
            source === 'opencode-sqlite'
              ? "Reconstructed from opencode's SQLite session log (opencode.db) — opencode has no per-session transcript file the way other harnesses do."
              : undefined,
            turns, rowMsgId, path,
          );
        } else {
          valEl.textContent = 'no local transcript found';
          setTimeout(() => { valEl.textContent = original; }, 1500);
        }
      } catch {
        valEl.textContent = 'lookup failed';
        setTimeout(() => { valEl.textContent = original; }, 1500);
      }
    });
  }

  popup.querySelectorAll('.ctx-popup-pin[data-pin-id]').forEach(row => {
    row.addEventListener('click', () => {
      _closeCtxPopup(popup);
      openMsgModal(parseInt(row.dataset.pinId));
    });
  });

  const traceRow = popup.querySelector('.ctx-popup-trace-row');
  if (traceRow) {
    traceRow.addEventListener('click', () => {
      _closeCtxPopup(popup);
      openTraceModal(parseInt(traceRow.dataset.msgId, 10));
    });
  }

  pinIds.forEach(id => {
    fetch(`/chat/${id}/status`)
      .then(r => r.json())
      .then(msg => {
        const el = document.getElementById(`ctx-pin-preview-${id}`);
        if (el) el.textContent = (msg.content || msg.prompt || '(empty)').slice(0, 80);
      })
      .catch(() => {
        const el = document.getElementById(`ctx-pin-preview-${id}`);
        if (el) el.textContent = 'failed to load';
      });
  });

  if (topic) {
    fetchMemoryMeta(topic).then(meta => {
      const roots = meta?.squid?.code_roots || [];
      const placeholder = document.getElementById('ctx-roots-section');
      if (!placeholder) return;
      if (!roots.length) { placeholder.remove(); return; }
      const frag = document.createDocumentFragment();
      const divider = document.createElement('div');
      divider.className = 'ctx-popup-divider';
      frag.appendChild(divider);
      const row = document.createElement('div');
      row.className = 'ctx-popup-inline';
      row.innerHTML = '<span class="ctx-popup-key">roots</span>';
      roots.forEach((root, i) => {
        const link = document.createElement('a');
        link.className = 'ctx-popup-link ctx-popup-root';
        link.href = '#';
        link.title = 'Open in file viewer';
        link.textContent = root;
        link.addEventListener('click', event => {
          event.preventDefault();
          _closeCtxPopup(popup);
          openFileViewer(root);
        });
        row.append(i ? ', ' : ' ', link);
      });
      frag.appendChild(row);
      placeholder.replaceWith(frag);
    }).catch(() => {
      const placeholder = document.getElementById('ctx-roots-section');
      if (placeholder) placeholder.remove();
    });
  }

  _positionCtxPopupNearAnchor(popup, spanEl);
}

async function loadCtxSources(popup, spanEl, msgId) {
  const section = popup.querySelector('#ctx-sources-section');
  try {
    const response = await fetch(`/chat/${encodeURIComponent(msgId)}/context`);
    if (!response.ok) throw new Error('context lookup failed');
    const data = await response.json();
    if (popup._forSpanEl !== spanEl || !section?.isConnected) return;
    if (data.loop) {
      const { state, reason, limit } = data.loop;
      let status = 'In progress';
      if (state === 'cancelled') status = 'Stopped';
      else if (reason === 'loop_complete') status = 'Complete';
      else if (reason === 'loop_limit_reached') status = `Pass limit reached (${limit})`;
      else if (reason === 'step_failed') status = 'Pass failed';
      else if (reason === 'sync_failed') status = 'Sync failed';
      else if (['ambiguous', 'blocked', 'failed'].includes(state)) status = 'Interrupted';
      const row = document.createElement('div');
      row.className = 'ctx-popup-row';
      row.innerHTML = `<span class="ctx-popup-key">Prompt loop</span><span class="ctx-popup-val">${escapeHtml(status)}</span>`;
      section.appendChild(row);
    }
    const attempts = data.attempts?.length ? data.attempts : [data];
    for (const [index, attempt] of attempts.entries()) {
      if (!attempt.sources?.length && !attempt.instructions?.length && !attempt.tools) continue;
      const divider = document.createElement('div');
      divider.className = 'ctx-popup-divider';
      section.appendChild(divider);
      if (attempts.length > 1) {
        const label = document.createElement('div');
        label.className = 'ctx-popup-row';
        label.textContent = `Launch ${index + 1}${attempt.resume_session_id ? ' · resume' : ' · fresh'}`;
        section.appendChild(label);
      }
      for (const source of attempt.sources || []) {
        const row = document.createElement('div');
        row.className = 'ctx-popup-row ctx-popup-jump-row';
        row.innerHTML = `<span class="ctx-popup-key">${escapeHtml(source.label)}</span><span class="ctx-popup-val ctx-popup-link">#${escapeHtml(String(source.message_id))} · ${escapeHtml(source.delivery)}</span>`;
        row.querySelector('.ctx-popup-link').title = `#${source.message_id} · ${source.delivery}`;
        row.querySelector('.ctx-popup-link').addEventListener('click', () => {
          _closeCtxPopup(popup);
          jumpToMessage(source.message_id);
        });
        section.appendChild(row);
      }
      if (attempt.tools) {
        const row = document.createElement('div');
        row.className = 'ctx-popup-row';
        row.innerHTML = '<span class="ctx-popup-key">tools</span>';
        const link = document.createElement('a');
        link.className = 'ctx-popup-link';
        link.href = '#';
        link.textContent = 'Squid';
        link.addEventListener('click', event => {
          event.preventDefault();
          _closeCtxPopup(popup);
          document.getElementById('msg-modal-title').textContent = 'Squid tools · CLI';
          const pre = document.createElement('pre');
          pre.className = 'trace-tool-pre';
          const tools = attempt.tools;
          const entries = (tools.operations || []).map(tool =>
            `${tool.name}\nSquid turn-scoped ${tool.name.replaceAll('_', ' ')}\n${JSON.stringify(tool.input_schema, null, 2)}`);
          pre.textContent = [
            'Available through agentsquid CLI commands at launch. MCP is an optional adapter; its connection is not recorded here.',
            'Tool availability does not grant permission to execute every operation.',
            ...entries,
            ...(tools.watch_operations?.length ? ['Watch operations: ' + tools.watch_operations.join(', ')] : []),
            ...(!entries.length && !tools.watch_operations?.length ? ['No Squid tools exposed for this launch.'] : []),
          ].join('\n\n');
          document.getElementById('msg-modal-body').replaceChildren(pre);
          document.getElementById('msg-modal').classList.add('open');
        });
        row.appendChild(link);
        section.appendChild(row);
      }
      const instructions = attempt.instructions || [];
      const instructionRow = document.createElement('div');
      instructionRow.className = 'ctx-popup-inline';
      instructionRow.innerHTML = '<span class="ctx-popup-key">instruct</span>';
      if (instructions.length) section.appendChild(instructionRow);
      instructions.forEach((instruction, i) => {
        const link = document.createElement('a');
        link.className = 'ctx-popup-link ctx-popup-instruction';
        link.href = '#';
        link.textContent = instruction.source.split('/').pop().replace(/\.md$/i, '');
        link.title = `${instruction.source} · ${instruction.delivery}`;
        link.addEventListener('click', (event) => {
          event.preventDefault();
          _closeCtxPopup(popup);
          const modal = document.getElementById('msg-modal');
          document.getElementById('msg-modal-title').textContent = instruction.source;
          const body = document.getElementById('msg-modal-body');
          const pre = document.createElement('pre');
          pre.className = 'trace-tool-pre';
          pre.textContent = `Revision: ${instruction.revision}\n\n${instruction.content}`;
          body.replaceChildren(pre);
          modal.classList.add('open');
        });
        instructionRow.append(i ? ', ' : ' ', link);
      });
    }
    _positionCtxPopupNearAnchor(popup, spanEl);
  } catch {
    if (popup._forSpanEl === spanEl && section?.isConnected) section.textContent = 'Context sources unavailable';
  }
}

async function openMsgModal(msgId) {
  const modal = document.getElementById('msg-modal');
  const title = document.getElementById('msg-modal-title');
  const body  = document.getElementById('msg-modal-body');
  title.textContent = `Message #${msgId}`;
  body.innerHTML = '<div class="ctx-popup-row" style="padding:1rem"><span class="ctx-popup-key">Loading…</span></div>';
  modal.classList.add('open');
  try {
    const msg = await fetch(`/chat/${msgId}/status`).then(r => r.json());
    title.textContent = `Message #${msgId} · #${msg.topic || ''}${msg.agent ? ' @' + msg.agent : ''}`;
    body.innerHTML = '';
    appendHistoryItem(msg, body);
  } catch {
    body.innerHTML = '<div class="ctx-popup-row" style="padding:1rem"><span class="ctx-popup-key">Failed to load</span></div>';
  }
}

function makeTraceToolBlock(tool) {
  const block = document.createElement('div');
  block.className = 'tool-block trace-tool-block';
  const header = document.createElement('div');
  header.className = 'trace-tool-header';
  const toggle = document.createElement('button');
  toggle.className = 'tool-toggle';
  toggle.textContent = toolLabel(tool);
  const body = document.createElement('div');
  body.className = 'tool-body';
  const scroll = document.createElement('div');
  scroll.className = 'diff-scroll';
  const pre = document.createElement('pre');
  pre.className = 'trace-tool-pre';
  pre.textContent = tool.name === 'Bash' ? (tool.command || '') : JSON.stringify(tool, null, 2);
  scroll.appendChild(pre);
  body.appendChild(scroll);
  if (tool.name === 'Bash' && tool.command) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'trace-tool-copy';
    copy.setAttribute('aria-label', 'Copy command');
    copy.title = 'Copy command';
    copy.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">content_copy</span>';
    copy.addEventListener('click', async e => {
      e.stopPropagation();
      const icon = copy.querySelector('.material-symbols-outlined');
      try {
        await navigator.clipboard.writeText(tool.command);
        icon.textContent = 'check';
        copy.title = 'Copied';
      } catch {
        icon.textContent = 'error';
        copy.title = 'Copy failed';
      }
      setTimeout(() => {
        icon.textContent = 'content_copy';
        copy.title = 'Copy command';
      }, 1200);
    });
    header.appendChild(copy);
  }
  toggle.addEventListener('click', () => block.classList.toggle('tool-expanded'));
  header.prepend(toggle);
  block.appendChild(header);
  block.appendChild(body);
  return block;
}

// One-shot parse of an SSE response body into an ordered event list. Mirrors
// the live chat stream parser's line handling (event:/data: fields, multi-line
// data joined by \n on blank-line boundaries) but returns everything at once
// instead of driving UI state incrementally.
function _parseSseEvents(text) {
  const events = [];
  let eventName = null;
  let dataLines = [];
  const flush = () => {
    if (eventName !== null || dataLines.length) events.push({ type: eventName, data: dataLines.join('\n') });
    eventName = null;
    dataLines = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const field = line.slice(5);
      dataLines.push(field.startsWith(' ') ? field.slice(1) : field);
    } else if (line === '') {
      flush();
    }
  }
  flush();
  return events;
}

// Reconstruct the true chronological interleaving of narration and tool calls
// from the run_events log (shared seq counter across event types — see
// agent/topic_queue.py) rather than the collapsed status_raw/context fields.
function renderTraceTimeline(events, container) {
  const timeline = [];
  let narration = '';
  const finalText = events
    .filter(ev => ev.type === null || ev.type === 'text')
    .map(ev => ev.data || '')
    .join('');
  const flushNarration = () => {
    const text = _traceStatusText(narration, finalText);
    if (text) timeline.push({ kind: 'status', text });
    narration = '';
  };
  for (const ev of events) {
    if (ev.type === 'status') {
      narration += ev.data;
    } else if (ev.type === 'tool') {
      flushNarration();
      try { timeline.push({ kind: 'tool', tool: JSON.parse(ev.data) }); } catch {}
    }
    // 'text' (default/unnamed event — the final answer), 'stats', 'error', 'done' aren't part of the trace.
  }
  flushNarration();
  if (!timeline.length) return false;
  for (const item of timeline) {
    if (item.kind === 'status') {
      const section = document.createElement('div');
      section.className = 'trace-status';
      section.textContent = item.text.trim();
      container.appendChild(section);
    } else {
      container.appendChild(makeTraceToolBlock(item.tool));
    }
  }
  return true;
}

function renderTraceBody(msg, container) {
  const statusRaw = _traceStatusText(msg.status_raw, msg.content || '');
  if (statusRaw) {
    const section = document.createElement('div');
    section.className = 'trace-status';
    section.textContent = statusRaw;
    container.appendChild(section);
  }
  let tools = [];
  try {
    const parsed = typeof msg.context === 'string' ? JSON.parse(msg.context) : msg.context;
    if (Array.isArray(parsed)) tools = parsed;
  } catch {}
  if (tools.length) {
    const toolsWrap = document.createElement('div');
    toolsWrap.className = 'tool-calls';
    tools.forEach(tool => toolsWrap.appendChild(makeTraceToolBlock(tool)));
    container.appendChild(toolsWrap);
  }
  if (!statusRaw && !tools.length) {
    container.innerHTML = '<div class="ctx-popup-row" style="padding:1rem"><span class="ctx-popup-key">No trace recorded</span></div>';
  }
}

// Turns a harness's raw .jsonl transcript into the same {kind, type,
// time_created, data} shape _opencode_session_transcript_rows() returns for
// opencode's SQLite rows, so both feed the same openLogViewer(). Field names
// vary per harness (claudecode/codex/pi use timestamp+type, cursor uses
// role+message with no timestamp) -- this reads what's there and falls back
// to line position for entries with no parseable time.
function _parseJsonlEntries(text) {
  const entries = [];
  let seq = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    seq += 1;
    let data;
    try { data = JSON.parse(line); } catch { data = { _unparsed: raw }; }
    const type = (data && typeof data === 'object') ? (data.type || data.role || data.event || null) : null;
    let time_created = null;
    if (data && typeof data === 'object' && data.timestamp) {
      const t = Date.parse(data.timestamp);
      if (!Number.isNaN(t)) time_created = t;
    }
    // Squid envelopes preserve AGY stdout and supply receipt timestamps.
    if (data && data.event === 'squid_agy_stdout') {
      try {
        const native = JSON.parse(data.raw);
        const step = native && native.step_update;
        entries.push({ kind: 'agy', type: step ? `${native.event} · ${step.step_type || ''} · ${step.state || ''}` : (native && native.event),
          seq, time_created, data: native });
      } catch {
        entries.push({ kind: 'agy', type: 'unparsed stdout', seq, time_created, data });
      }
      continue;
    }
    entries.push({ kind: 'line', type, seq, time_created, data });
  }
  return entries;
}

function _logEntryLabel(entry) {
  const parts = [];
  if (entry.kind && entry.kind !== 'line') parts.push(entry.kind);
  if (entry.type) parts.push(entry.type);
  parts.push(entry.time_created ? new Date(entry.time_created).toLocaleString() : `line ${entry.seq}`);
  return parts.join(' · ');
}

// Tags each entry with which squid turn it falls in, using /session-log's
// `turns` (squid's own per-turn timestamps for this session_id -- the raw
// log itself, jsonl or SQLite, has no notion of squid's turn grouping).
// `turns` must be sorted ascending by time_ms, `entries` in chronological
// order (both already are, from the server for opencode and from file order
// for jsonl).
//
// Some jsonl line types carry no timestamp at all -- e.g. claudecode's
// ai-title/last-prompt/mode metadata lines -- and they're not rare: one real
// 42-turn session had 224 of out 1414 lines with no timestamp, scattered
// throughout, not just at the start. Treating "no timestamp" as "before the
// first turn" made that divider reappear constantly instead of once. Since
// entries are already chronological, an untimed entry belongs with whatever
// turn came immediately before it in the file. Only entries before the
// *first* timestamped entry (no prior turn to inherit) stay untagged --
// that's the one legitimate "before first turn" case.
function _assignTurnIndices(entries, turns) {
  if (!turns || !turns.length) return;
  let lastTurn = null;
  for (const e of entries) {
    if (e.time_created == null) { e._turn = lastTurn; continue; }
    let turn = null;
    for (const t of turns) {
      if (t.time_ms <= e.time_created) turn = t.turn_index;
      else break;
    }
    e._turn = turn;
    lastTurn = turn;
  }
}

// A "turn" here is one squid prompt sent into this session through to
// squid's recorded reply -- everything between this divider and the next
// happened while the harness was processing that single prompt (which, for
// an agentic turn, can be dozens of internal tool calls -- see the entry
// count jump across dividers on a turn that did a lot of file/tool work).
const _TURN_DIVIDER_HINT = 'One squid turn: everything below, up to the next divider, happened while the harness processed this one prompt (may include many internal tool calls).';

function _makeTurnDivider(turnIndex, turnsByIndex) {
  const div = document.createElement('div');
  div.className = 'log-viewer-turn-divider';
  div.title = _TURN_DIVIDER_HINT;
  div.dataset.turn = turnIndex == null ? '' : String(turnIndex);
  if (turnIndex == null) {
    div.textContent = 'before first squid turn';
  } else {
    const t = turnsByIndex.get(turnIndex);
    const when = t ? new Date(t.time_ms).toLocaleString() : '';
    div.textContent = `squid turn ${turnIndex}${when ? ' · ' + when : ''}`;
  }
  return div;
}

// Case-insensitive JSON haystack for search, computed once and cached on the
// entry -- a big session (one real one had 1414 log lines) re-stringifying
// every entry's full data on every search keystroke is real, avoidable jank.
function _entrySearchText(entry) {
  if (entry._searchText == null) entry._searchText = JSON.stringify(entry.data).toLowerCase();
  return entry._searchText;
}

function _entryMatches(entry, q) {
  return _entrySearchText(entry).includes(q)
    || (entry.type || '').toLowerCase().includes(q)
    || (entry.kind || '').toLowerCase().includes(q);
}

// entry._expanded persists across re-renders (list.innerHTML is rebuilt on
// every keystroke/reverse-toggle) so a block a user opened -- or one the
// search jumped to -- doesn't silently re-collapse out from under them.
function _makeLogEntryBlock(entry, isMatch) {
  const block = document.createElement('div');
  block.className = 'tool-block trace-tool-block';
  if (isMatch) block.classList.add('log-viewer-entry-match');
  const toggle = document.createElement('button');
  toggle.className = 'tool-toggle';
  toggle.textContent = _logEntryLabel(entry);
  const body = document.createElement('div');
  body.className = 'tool-body';
  const scroll = document.createElement('div');
  scroll.className = 'diff-scroll';
  const pre = document.createElement('pre');
  pre.className = 'trace-tool-pre';
  scroll.appendChild(pre);
  body.appendChild(scroll);
  // Pretty-printing (indent=2) is deferred to first expand, not done for
  // every entry on every render -- most entries in a large session are
  // never opened, so paying for that upfront (and again on every re-render
  // from search/reverse) is wasted work.
  const expand = () => {
    if (!pre.textContent) pre.textContent = JSON.stringify(entry.data, null, 2);
    entry._expanded = true;
    block.classList.add('tool-expanded');
  };
  if (entry._expanded) expand();
  toggle.addEventListener('click', () => {
    if (block.classList.contains('tool-expanded')) {
      entry._expanded = false;
      block.classList.remove('tool-expanded');
    } else {
      expand();
    }
  });
  block.appendChild(toggle);
  block.appendChild(body);
  return block;
}

// Shared viewer for both opencode's SQLite-reconstructed session rows and a
// harness's raw .jsonl transcript (once normalized by _parseJsonlEntries) --
// same entry shape, same search/reverse-order toolbar either way.
function openLogViewer(title, entries, bannerText, turns, currentMsgId, sourcePath) {
  const modal = document.getElementById('msg-modal');
  const titleEl = document.getElementById('msg-modal-title');
  const body = document.getElementById('msg-modal-body');
  if (sourcePath) {
    titleEl.innerHTML = '';
    const link = document.createElement('a');
    link.textContent = title;
    link.className = 'msg-modal-title-link';
    link.title = `Open raw transcript: ${sourcePath}`;
    link.addEventListener('click', () => openFileViewer(sourcePath));
    titleEl.appendChild(link);
  } else {
    titleEl.textContent = title;
  }
  body.innerHTML = '';
  _assignTurnIndices(entries, turns);
  const hasTurns = !!(turns && turns.length);
  const turnsByIndex = new Map((turns || []).map(t => [t.turn_index, t]));

  if (bannerText) {
    const banner = document.createElement('div');
    banner.className = 'trace-status';
    banner.textContent = bannerText;
    body.appendChild(banner);
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'log-viewer-toolbar';
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.placeholder = 'Search…';
  searchInput.className = 'log-viewer-search';
  const prevMatchBtn = document.createElement('button');
  prevMatchBtn.type = 'button';
  prevMatchBtn.className = 'log-viewer-nav-btn';
  prevMatchBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">keyboard_arrow_up</span>';
  prevMatchBtn.title = 'Previous match (Shift+Enter)';
  prevMatchBtn.setAttribute('aria-label', 'Previous match');
  prevMatchBtn.hidden = true;
  const nextMatchBtn = document.createElement('button');
  nextMatchBtn.type = 'button';
  nextMatchBtn.className = 'log-viewer-nav-btn';
  nextMatchBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">keyboard_arrow_down</span>';
  nextMatchBtn.title = 'Next match (Enter)';
  nextMatchBtn.setAttribute('aria-label', 'Next match');
  nextMatchBtn.hidden = true;
  const reverseBtn = document.createElement('button');
  reverseBtn.type = 'button';
  reverseBtn.className = 'log-viewer-reverse-btn';
  const countEl = document.createElement('span');
  countEl.className = 'log-viewer-count';
  toolbar.appendChild(searchInput);
  toolbar.appendChild(prevMatchBtn);
  toolbar.appendChild(nextMatchBtn);
  toolbar.appendChild(reverseBtn);
  toolbar.appendChild(countEl);
  body.appendChild(toolbar);

  const list = document.createElement('div');
  list.className = 'log-viewer-list';
  body.appendChild(list);
  const scrollBody = list.parentElement;
  const scrollToEl = el => {
    const elRect = el.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    scrollBody.scrollTop += elRect.top - toolbarRect.bottom - 6;
  };

  // Newest-first by default: the biggest turn number (the most recent one)
  // is what you see first, matching the button label below at all times --
  // the label always names the order currently on screen, not an action.
  let reversed = true;
  const updateReverseLabel = () => { reverseBtn.textContent = reversed ? 'Newest first' : 'Oldest first'; };

  // Search is find-in-page, not a filter: matching entries are highlighted
  // and stepped through with the surrounding log still visible for context,
  // rather than hiding everything else. A common keyword (e.g. "error")
  // shouldn't force every hit open at once, so only `currentEntry` -- the
  // one currently jumped to -- gets auto-expanded; other matches just get an
  // accent-colored label (.log-viewer-entry-match) until you step to them.
  let currentEntry = null;
  const render = () => {
    const q = searchInput.value.trim().toLowerCase();
    const ordered = reversed ? entries.slice().reverse() : entries;
    const matches = q ? ordered.filter(e => _entryMatches(e, q)) : [];
    if (q) {
      if (!currentEntry || !matches.includes(currentEntry)) currentEntry = matches[0] || null;
      if (currentEntry) currentEntry._expanded = true;
    } else {
      currentEntry = null;
    }
    const matchSet = q ? new Set(matches) : null;
    list.innerHTML = '';
    if (!ordered.length) {
      const empty = document.createElement('div');
      empty.className = 'ctx-popup-row';
      empty.style.padding = '1rem';
      empty.textContent = 'No entries.';
      list.appendChild(empty);
    } else {
      let lastTurn;
      for (const entry of ordered) {
        if (hasTurns && entry._turn !== lastTurn) {
          lastTurn = entry._turn;
          list.appendChild(_makeTurnDivider(lastTurn, turnsByIndex));
        }
        const el = _makeLogEntryBlock(entry, matchSet?.has(entry));
        if (entry === currentEntry) el.classList.add('log-viewer-current-match');
        list.appendChild(el);
      }
    }
    if (q) highlightTextNodes(list, [q]);
    prevMatchBtn.hidden = nextMatchBtn.hidden = !q;
    if (q) {
      const idx = matches.indexOf(currentEntry);
      countEl.textContent = matches.length ? `match ${idx + 1} of ${matches.length}` : 'No matches';
      const currentEl = list.querySelector('.log-viewer-current-match');
      if (currentEl) scrollToEl(currentEl);
    } else {
      countEl.textContent = `${entries.length} entries`;
    }
  };

  const stepMatch = delta => {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) return;
    const ordered = reversed ? entries.slice().reverse() : entries;
    const matches = ordered.filter(e => _entryMatches(e, q));
    if (!matches.length) return;
    const cur = currentEntry ? matches.indexOf(currentEntry) : -1;
    const idx = cur === -1 ? (delta > 0 ? 0 : matches.length - 1) : (cur + delta + matches.length) % matches.length;
    currentEntry = matches[idx];
    render();
  };

  // Debounced -- rebuilding the whole list (list.innerHTML = '' + rebuild)
  // on every keystroke is the other big cost on a large session; 150ms
  // feels instant while typing but collapses a fast typist's keystrokes
  // into one rebuild instead of one per character.
  let searchDebounce = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(render, 150);
  });
  searchInput.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    stepMatch(e.shiftKey ? -1 : 1);
  });
  prevMatchBtn.addEventListener('click', () => stepMatch(-1));
  nextMatchBtn.addEventListener('click', () => stepMatch(1));
  reverseBtn.addEventListener('click', () => {
    reversed = !reversed;
    updateReverseLabel();
    render();
  });

  updateReverseLabel();
  render();
  modal.classList.add('open');

  // Jump straight to the turn the popup was opened from, instead of always
  // landing on the newest turn regardless of which message you came from.
  if (currentMsgId != null && turns) {
    const openedTurn = turns.find(t => String(t.msg_id) === String(currentMsgId));
    if (openedTurn) {
      const divider = list.querySelector(`[data-turn="${openedTurn.turn_index}"]`);
      if (divider) {
        scrollToEl(divider);
        divider.classList.add('log-viewer-turn-divider-target');
        setTimeout(() => divider.classList.remove('log-viewer-turn-divider-target'), 2000);
      }
    }
  }
}

async function openTraceModal(msgId) {
  const modal = document.getElementById('msg-modal');
  const title = document.getElementById('msg-modal-title');
  const body  = document.getElementById('msg-modal-body');
  title.textContent = `Message #${msgId} · thought trace`;
  body.innerHTML = '<div class="ctx-popup-row" style="padding:1rem"><span class="ctx-popup-key">Loading…</span></div>';
  modal.classList.add('open');
  try {
    const eventsText = await fetch(`/chat/${msgId}/events?after_seq=-1`).then(r => r.text());
    const events = _parseSseEvents(eventsText);
    body.innerHTML = '';
    const rendered = renderTraceTimeline(events, body);
    if (!rendered) {
      // Older messages predate the run_events log — fall back to the collapsed
      // status_raw/context fields, which have no cross-type ordering.
      const msg = await fetch(`/chat/${msgId}/status`).then(r => r.json());
      renderTraceBody(msg, body);
    }
  } catch {
    body.innerHTML = '<div class="ctx-popup-row" style="padding:1rem"><span class="ctx-popup-key">Failed to load</span></div>';
  }
}

// ── pin basket ────────────────────────────────────────────────────────────────

const memoryModal = document.getElementById('memory-modal');
const memoryEditor = document.getElementById('memory-editor');
const memoryTitle = document.getElementById('memory-modal-title');
const memoryPath = document.getElementById('memory-path');
const memoryTokenCount = document.getElementById('memory-token-count');
const memoryTokenHelp = document.getElementById('memory-token-help');
const memorySaveBtn = document.getElementById('memory-save');
const memoryCloseBtn = document.getElementById('memory-modal-close');
const _memoryCache = {};
const _sessionLookupCache = {};
const _memorySelectionOverrides = {};
const pendingCartContextByRoute = new Map();
const pendingAttachmentCounts = new Map();
const pendingAttachmentsByRoute = new Map();
let _editingMemoryTopic = null;

function updateMemoryTokenCount() {
  const n = Math.ceil((memoryEditor.value || '').length / 4);
  memoryTokenCount.textContent = n > 0 ? ` · ~${fmtNum(n)} tokens` : '';
}
memoryEditor.addEventListener('input', updateMemoryTokenCount);

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function getPinnedItems() {
  try { return (JSON.parse(localStorage.getItem('pinnedItems') || '[]')).sort((a, b) => a.id - b.id); } catch { return []; }
}
function contextCartSnapshot(topic) {
  return {
    selectedPins: getSelectedPins(topic),
    stagedFiles: getAttachedFiles(topic).filter(file => !pendingAttachmentCounts.has(file.id)),
  };
}

function getSelectedPins(topic) {
  const root = _memoryRootTopic(topic);
  return getPinnedItems().filter(item => item.selectedTrees?.includes(root));
}

function setPinSelected(id, topic, selected) {
  const root = _memoryRootTopic(topic);
  setPinnedItems(getPinnedItems().map(item => {
    if (item.id !== id) return item;
    const trees = (item.selectedTrees || []).filter(tree => tree !== root);
    return { ...item, selectedTrees: selected ? [...trees, root] : trees };
  }));
}

function refreshPinnedContextUi() {
  const pinnedIds = new Set(getPinnedItems().map(item => Number(item.id)));
  document.querySelectorAll('.msg-pin-btn[data-msg-id]').forEach(btn => {
    btn.classList.toggle('pinned', pinnedIds.has(Number(btn.dataset.msgId)));
  });
  updateInContextMarkers();
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}
function setPinnedItems(items) {
  localStorage.setItem('pinnedItems', JSON.stringify(items));
  refreshPinnedContextUi();
}

// localStorage mutations in another Squid tab do not fire in the tab that
// performed the write, but they do fire here. Keep the open cart and its
// badge/bubble selections convergent across desktop/mobile or duplicate tabs.
window.addEventListener('storage', event => {
  if (event.key === 'pinnedItems') refreshPinnedContextUi();
  if (event.key === 'attachedFilesInSession') refreshContextCartUi();
  if (event.key === COMPOSER_HISTORY_SNAPSHOT_KEY) restoreComposerHistorySnapshot();
  if ([STASHED_PROMPTS_KEY, STASHED_PROMPT_TIMES_KEY, COMPOSER_HISTORY_OUTBOX_KEY,
    HIDDEN_ROUTES_KEY, HIDDEN_PROMPTS_KEY].includes(event.key)) applyComposerHistory();
});

function getStagedAttachments() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('attachedFiles') || '{}');
    if (saved?.byRoot) return saved.byRoot;
    if (saved?.root) return { [saved.root]: saved.items || [] };
  } catch {}
  return {};
}
function clearAttachmentsForTreeSwitch(topic) {
  const root = _memoryRootTopic(topic);
  const byRoot = getStagedAttachments();
  // The saved chip can be restored before restorePendingCartTurns runs.
  const pendingIds = new Set(Object.values(readPendingCartTurns()).flatMap(turn => turn.fileIds || []));
  let changed = false;
  for (const [key, files] of Object.entries(byRoot)) {
    if (key === root) continue;
    const kept = files.filter(file => file.used || pendingAttachmentCounts.has(file.id) || pendingIds.has(file.id));
    if (kept.length === files.length) continue;
    if (kept.length) byRoot[key] = kept;
    else delete byRoot[key];
    changed = true;
  }
  if (changed) sessionStorage.setItem('attachedFiles', JSON.stringify({ byRoot }));
}
function getAttachedFiles(topic = _currentContextTarget().topic) {
  const root = _memoryRootTopic(topic);
  const staged = getStagedAttachments();
  const items = Object.hasOwn(staged, root) ? staged[root] : [];
  if (items.every(file => file.id)) return items;
  const previouslySent = new Set(Object.values(getAttachedFilesInSession()).flat());
  const migrated = items.map(file => file.id ? file : {
    ...file, id: newAttachmentId(),
    ...(previouslySent.has(file.path) ? { selected: false, used: true } : {}),
  });
  setAttachedFiles(migrated, topic);
  return migrated;
}
function setAttachedFiles(items, topic = _currentContextTarget().topic) {
  const byRoot = { ...getStagedAttachments(), [_memoryRootTopic(topic)]: items };
  sessionStorage.setItem('attachedFiles', JSON.stringify({ byRoot }));
}
function newAttachmentId() {
  return globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
}

function setAttachedFileSelected(path, topic, selected) {
  setAttachedFiles(getAttachedFiles(topic).map(file =>
    file.path === path ? { ...file, selected } : file), topic);
}

const unpersistedSessionAttachments = new Map();

function getAttachedFilesInSession() {
  let sessions = {};
  try { sessions = JSON.parse(localStorage.getItem('attachedFilesInSession') || '{}') || {}; } catch {}
  for (const [sessionId, paths] of unpersistedSessionAttachments) {
    sessions[sessionId] = [...new Set([...(sessions[sessionId] || []), ...paths])];
  }
  return sessions;
}
function rememberSessionAttachments(sessionId, paths) {
  if (!sessionId || !paths?.length) return;
  const sessions = getAttachedFilesInSession();
  const previous = sessions[sessionId] || [];
  const merged = [...new Set([...previous, ...paths])];
  if (merged.length !== previous.length) {
    sessions[sessionId] = merged;
    try {
      localStorage.setItem('attachedFilesInSession', JSON.stringify(sessions));
      unpersistedSessionAttachments.clear();
    } catch {
      unpersistedSessionAttachments.set(sessionId, merged);
    }
  }
}

function sessionAttachmentPaths({ topic, agent, adhoc }, sessions = getAttachedFilesInSession()) {
  const sessionId = !adhoc && _sessionIds[`${topic}@${agent || '_'}`];
  return sessionId ? sessions[sessionId] || [] : [];
}

function _removeAttachedFilePath(path, topic = _currentContextTarget().topic) {
  const items = getAttachedFiles(topic);
  const next = items.filter(file => file.path !== path);
  if (next.length === items.length) return false;
  setAttachedFiles(next, topic);
  return true;
}
function removeAttachedFilePath(path) {
  const changed = _removeAttachedFilePath(path);
  if (changed) {
    updatePinCount();
    if (pinPanel.classList.contains('open')) renderPinPanel();
  }
  return changed;
}
async function checkAttachedFiles(topic = _currentContextTarget().topic, files = getAttachedFiles(topic)) {
  const paths = [...new Set(files.map(f => f.path).filter(Boolean))];
  if (!paths.length) return new Map();
  try {
    const res = await fetch('/localfile/check-paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    if (!res.ok) return new Map();
    const data = await res.json();
    const availability = new Map((data.paths || []).map(item =>
      [item.path, !item.exists || !item.is_file]));
    const checkedIds = new Set(files.map(file => file.id));
    const current = getAttachedFiles(topic);
    const next = current.map(file => {
      const unavailable = availability.get(file.path);
      return checkedIds.has(file.id) && unavailable !== undefined && unavailable !== !!file.unavailable
        ? { ...file, unavailable } : file;
    });
    if (next.some((file, index) => file !== current[index])) {
      setAttachedFiles(next, topic);
      refreshContextCartUi();
    }
    return availability;
  } catch {
    return new Map();
  }
}
function getAttachmentsForSend(target, files, availability, broadcastTarget) {
  // Broadcast heads share the attachment selection captured for this input.
  const usedIds = new Set(broadcastTarget ? [] : getAttachedFiles(target.topic)
    .filter(file => file.used && file.selected === false).map(file => file.id));
  const inSession = new Set(sessionAttachmentPaths(target));
  return files.filter(file => file.selected !== false
    && !inSession.has(file.path)
    && !(availability.get(file.path) ?? file.unavailable)
    && (broadcastTarget || (!pendingAttachmentCounts.has(file.id) && !usedIds.has(file.id))));
}

function addAttachedFile(path) {
  const items = getAttachedFiles();
  if (items.some(f => f.path === path)) return;
  const used = Object.values(getAttachedFilesInSession()).some(paths => paths.includes(path));
  setAttachedFiles([...items, { id: newAttachmentId(), path, name: path.split('/').filter(Boolean).pop() || path,
    selected: !used, used }]);
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}
function openFileUploadPicker() {
  const savedPath = localStorage.getItem('squid_fv_last_path_picker') || null;
  const root = _memoryRootTopic(_currentContextTarget().topic);
  openFileViewer(savedPath, null, null, null, null, {
    onPick: path => {
      if (_memoryRootTopic(_currentContextTarget().topic) === root) addAttachedFile(path);
    },
  }, { persistKey: 'picker' });
}
function clearAttachedFiles() {
  setAttachedFiles([]);
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}
function clearPinnedItems() {
  setPinnedItems([]);
  document.querySelectorAll('.msg-pin-btn.pinned').forEach(b => b.classList.remove('pinned'));
  document.querySelectorAll('.msg.assistant.pinned-sel').forEach(b => b.classList.remove('pinned-sel'));
  const { topic, adhoc, lookback, routeAgent } = _currentContextTarget();
  if (adhoc && lookback > 0) {
    _lookbackSelections.set(_lookbackSelectionKey(topic, lookback, routeAgent), { cleared: true, ids: new Set() });
  }
  updateInContextMarkers();
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}
function getInjectedInto() {
  try { return JSON.parse(localStorage.getItem('injectedInto') || '{}'); } catch { return {}; }
}
function setInjectedInto(map) { localStorage.setItem('injectedInto', JSON.stringify(map)); }

function _currentContextTarget() {
  const parsed = parseInput(input.value);
  const chip = parsed.loopRoute ? null : stickyChip;
  const topic = parsed.topic || chip?.topic || 'default';
  const adhoc = parsed.adhoc || (chip?.adhoc ?? false);
  // parsed.lookback is 0 both for "explicit !0" and "regex didn't match" (default path).
  // Use chip's lookback when the adhoc regex didn't match (parsed.adhoc is false but chip is adhoc).
  const fromChip = !!(chip && !input.value.startsWith('#'));
  const lookback = adhoc
    ? (fromChip || !parsed.adhoc ? (chip?.lookback || 0) : parsed.lookback)
    : 0;
  const routeAgent = parsed.agent || null;
  let agent = routeAgent || chip?.agent || null;
  if (!agent && _topicsCache) {
    agent = _topicsCache.find(t => t.name === topic)?.agent || null;
  } else if (!agent) {
    _acTopics().then(() => {
      if (!_topicsCache) return;
      updatePinCount();
      if (pinPanel.classList.contains('open')) renderPinPanel();
      updateInContextMarkers();
    });
  }
  return { topic, agent, adhoc, lookback, routeAgent, loopRoute: parsed.loopRoute };
}

function _memoryOverrideKey(topic, agent, adhoc) {
  return `${topic}@${agent || '_'}:${adhoc ? 'adhoc' : 'session'}`;
}

function _memoryInjectedKey(topic, agent) {
  return `${topic}@${agent || '_'}`;
}

function _memoryRevision(meta) {
  return meta?.revision || `content:${meta?.content || ''}`;
}

function _memoryRootTopic(topic) {
  return String(topic || 'default').toLowerCase().split('.', 1)[0] || 'default';
}

function _knownMemoryMeta(topic) {
  return _memoryCache[_memoryRootTopic(topic)] || null;
}

function _cacheMemoryMeta(topic, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const meta = { ...data, loading: false };
  _memoryCache[_memoryRootTopic(topic)] = meta;
  return meta;
}

function _clearMemorySelectionOverridesForTree(topic) {
  const root = _memoryRootTopic(topic);
  for (const key of Object.keys(_memorySelectionOverrides)) {
    if (key.startsWith(`${root}@`) || key.startsWith(`${root}.`)) delete _memorySelectionOverrides[key];
  }
}

function _rememberSessionMemoryRevision(topic, agent, session) {
  if (!session?.memory_injected && !session?.memory_revision) return;
  _memoryInjectedInto[_memoryInjectedKey(topic, agent)] = session.memory_revision || 'legacy:unknown';
}

function _getMemoryMeta(topic) {
  const root = _memoryRootTopic(topic);
  const cached = _knownMemoryMeta(topic);
  if (cached) return cached;
  const placeholder = { topic: root, exists: false, content: '', path: `~/.squid/context/topics/${root}/memory.md`, loading: true };
  _memoryCache[root] = placeholder;
  fetch(`/topics/${encodeURIComponent(topic)}/memory`)
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      // A newer write (save, code-roots decision, or a send's own fresh fetch) may have
      // already replaced the cache entry while this request was in flight — don't clobber it.
      if (data && _memoryCache[root] === placeholder) _cacheMemoryMeta(topic, data);
      updatePinCount();
      if (pinPanel.classList.contains('open')) renderPinPanel();
    })
    .catch(() => { if (_memoryCache[root] === placeholder) placeholder.loading = false; });
  return _memoryCache[root];
}

async function fetchMemoryMeta(topic) {
  const previous = _knownMemoryMeta(topic);
  const data = await fetch(`/topics/${encodeURIComponent(topic)}/memory`, {
    signal: AbortSignal.timeout(8000),
  }).then(r => r.ok ? r.json() : null);
  const current = _knownMemoryMeta(topic);
  // A save can finish while a first-prompt or context lookup is in flight.
  if (current && current !== previous && !current.loading) return current;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  return _cacheMemoryMeta(topic, data);
}

function hasCodeRootsDecision(meta) {
  return !!(meta?.squid?.code_roots?.length || meta?.squid?.code_roots_skipped);
}

function parseCodeRootsInput(value) {
  return (value || '')
    .split(/[\n,]/)
    .map(s => s.trim())
    .filter(Boolean);
}

async function saveCodeRootsDecision(topic, payload) {
  const oldRevision = _memoryRevision(_knownMemoryMeta(topic));
  const res = await fetch(`/topics/${encodeURIComponent(topic)}/memory/squid/code-roots`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
  if (_memoryRevision(data) !== oldRevision) {
    _clearMemorySelectionOverridesForTree(topic);
  }
  const meta = _cacheMemoryMeta(topic, data);
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
  return meta;
}


function _getSessionMeta(topic, agent) {
  if (!agent) return { session_id: null, cwd: null, loading: false };
  const key = `${topic}@${agent}`;
  const cachedSid = _sessionIds[`${topic}@${agent}`];
  if (cachedSid && Object.prototype.hasOwnProperty.call(_sessionTurnCounts, cachedSid)) {
    return { session_id: cachedSid, cwd: null, session_turn_count: _sessionTurnCounts[cachedSid], loading: false };
  }
  if (_sessionLookupCache[key]) return _sessionLookupCache[key];
  _sessionLookupCache[key] = { session_id: null, cwd: null, loading: true };
  const sessionIdAtRequest = _sessionIds[key] || null;
  fetch(`/topics/${encodeURIComponent(topic)}/session?agent=${encodeURIComponent(agent)}`)
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const currentSessionId = _sessionIds[key] || null;
      if (currentSessionId !== sessionIdAtRequest && data.session_id !== currentSessionId) return;
      _sessionLookupCache[key] = { ...(data || { session_id: null, cwd: null }), loading: false };
      if (data?.session_id) _sessionIds[`${topic}@${agent}`] = data.session_id;
      if (data.session_turn_count != null) {
        _setKnownSessionTurnCount(topic, agent, data.session_turn_count, data.session_id || null);
      }
      if (data?.session_id) {
        rememberSessionAttachments(data.session_id, data.attached_paths);
        _rememberSessionMemoryRevision(topic, agent, data);
        if (data.injected_ids?.length) {
          const inj = getInjectedInto();
          inj[data.session_id] = [...new Set([...(inj[data.session_id] || []), ...data.injected_ids])];
          setInjectedInto(inj);
        }
      }
      if (!_acStashedForNav && stickyChip && !stickyChip.adhoc && !stickyChip.route &&
          stickyChip.topic === topic && stickyChip.agent === agent) {
        const count = _knownSessionTurnCount(topic, agent);
        if (count != null) _renderChipTurnCount(count, { allowZero: true });
      }
      updatePinCount();
      if (pinPanel.classList.contains('open')) renderPinPanel();
      updateInContextMarkers();
      evaluateAdvisory();
    })
    .catch(() => { _sessionLookupCache[key].loading = false; });
  return _sessionLookupCache[key];
}

const _composerSessionRefreshSeq = {};

async function refreshComposerSessionCount(topic, agent) {
  if (!agent) return;
  const key = `${topic}@${agent}`;
  const sessionIdAtRequest = _sessionIds[key];
  const seq = (_composerSessionRefreshSeq[key] || 0) + 1;
  _composerSessionRefreshSeq[key] = seq;
  try {
    const res = await fetch(`/topics/${encodeURIComponent(topic)}/session?agent=${encodeURIComponent(agent)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (_composerSessionRefreshSeq[key] !== seq || !data || typeof data !== 'object' || Array.isArray(data)) return;
    const currentSessionId = _sessionIds[key];
    if (currentSessionId !== sessionIdAtRequest && data.session_id !== currentSessionId) return;
    _sessionLookupCache[key] = { ...data, loading: false };
    if (data.session_id) _sessionIds[key] = data.session_id;
    else delete _sessionIds[key];
    _setKnownSessionTurnCount(topic, agent, data.session_turn_count ?? 0, data.session_id || null);
    rememberSessionAttachments(data.session_id, data.attached_paths);
    refreshContextCartUi();
    if (stickyChip && !stickyChip.adhoc && !stickyChip.route
        && stickyChip.topic === topic && stickyChip.agent === agent) {
      _renderChipTurnCount(data.session_turn_count ?? 0, { allowZero: true });
    }
  } catch {}
}

async function refreshRouteTurnCounts(route, opts = {}) {
  const targets = _routePersistentSessionTargets(route);
  if (!targets.length) return;
  const force = !!opts.force;
  const minAgeMs = opts.minAgeMs ?? 5000;
  await Promise.all(targets.map(async target => {
    const key = `${target.topic}@${target.agent}`;
    if (!force && Object.prototype.hasOwnProperty.call(_sessionTurnCountsByRoute, key)) return;
    const now = Date.now();
    if (force && now - (_routeTurnCountRefreshAt[key] || 0) < minAgeMs) return;
    _routeTurnCountRefreshAt[key] = now;
    const sessionIdAtRequest = _sessionIds[key] || null;
    try {
      const res = await fetch(`/topics/${encodeURIComponent(target.topic)}/session?agent=${encodeURIComponent(target.agent)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      const currentSessionId = _sessionIds[key] || null;
      if (currentSessionId !== sessionIdAtRequest && data.session_id !== currentSessionId) return;
      _sessionLookupCache[key] = { ...(data || { session_id: null, cwd: null }), loading: false };
      if (data?.session_id) {
        _sessionIds[key] = data.session_id;
        if (data.session_turn_count != null
            && !_setKnownSessionTurnCount(target.topic, target.agent, data.session_turn_count, data.session_id)) return;
        rememberSessionAttachments(data.session_id, data.attached_paths);
        _rememberSessionMemoryRevision(target.topic, target.agent, data);
      } else {
        delete _sessionIds[key];
      }
      if (data && data.session_turn_count != null && !data.session_id) {
        _setKnownSessionTurnCount(target.topic, target.agent, data.session_turn_count, data.session_id || null);
      }
    } catch {}
  }));
  refreshContextCartUi();
}

function _topicMemoryState(target = null) {
  const { topic, agent, adhoc } = target || _currentContextTarget();
  const meta = _getMemoryMeta(topic);
  const session = _getSessionMeta(topic, agent);
  const exists = !!(meta.exists && (meta.content || '').trim());
  const key = _memoryOverrideKey(topic, agent, adhoc);
  const injectedKey = _memoryInjectedKey(topic, agent);
  const revision = _memoryRevision(meta);
  const pending = !!revision && hasPendingCartMemory({ topic, agent, adhoc }, revision);
  const injectedRevision = _memoryInjectedInto[injectedKey];
  const injected = !adhoc && !!injectedRevision && injectedRevision === revision;
  const stale = !adhoc && !!injectedRevision && injectedRevision !== revision;
  const defaultSelected = exists && !pending && (adhoc || stale || (!injectedRevision && !session.loading && !session.session_id));
  const selected = exists && (_memorySelectionOverrides[key] ?? defaultSelected);
  return { topic, agent, adhoc, meta, session, exists, selected, key, injected, stale, pending, revision };
}

async function _topicMemoryStateForSend(topic, agent, adhoc, checkAttachments) {
  const meta = await fetchMemoryMeta(topic).catch(() => null);
  const exists = !!(meta?.exists && (meta.content || '').trim());
  if (!exists && !checkAttachments) return { selected: false };

  let session = { session_id: null };
  if (agent && !adhoc) {
    const key = `${topic}@${agent}`;
    const sessionIdAtRequest = _sessionIds[key];
    session = await fetch(`/topics/${encodeURIComponent(topic)}/session?agent=${encodeURIComponent(agent)}`)
      .then(r => r.ok ? r.json() : null)
      .catch(() => null);
    if (_sessionIds[key] === sessionIdAtRequest) {
      if (session?.session_id) _sessionIds[key] = session.session_id;
      else if (session?.session_id === null) delete _sessionIds[key];
    }
    rememberSessionAttachments(session?.session_id, session?.attached_paths);
    _rememberSessionMemoryRevision(topic, agent, session);
  }
  if (!exists) return { selected: false };
  const revision = _memoryRevision(meta);
  const key = _memoryOverrideKey(topic, agent, adhoc);
  const injectedKey = _memoryInjectedKey(topic, agent);
  const injectedRevision = _memoryInjectedInto[injectedKey];
  const stale = !adhoc && !!injectedRevision && injectedRevision !== revision;
  const defaultSelected = adhoc || stale || (!injectedRevision && !session?.session_id);
  const pending = !!revision && hasPendingCartMemory({ topic, agent, adhoc }, revision);
  return { selected: !pending && (_memorySelectionOverrides[key] ?? defaultSelected), revision };
}

function _injectablePinnedIds(topic, agent, adhoc, items = getSelectedPins(topic)) {
  const taKey = `${topic}@${agent || '_'}`;
  const target = { topic, agent, adhoc };
  if (adhoc) return items.filter(item => !hasPendingCartPin(target, item.id)).map(item => item.id);
  const currentSid = _sessionIds[taKey] || null;
  const injected = getInjectedInto();
  return items
    .filter(item => {
      const sameSession = item.session_id && currentSid && item.session_id === currentSid;
      if (sameSession || hasPendingCartPin(target, item.id)) return false;
      if (currentSid && (injected[currentSid] || []).includes(item.id)) return false;
      return true;
    })
    .map(item => item.id);
}

function refreshContextCartUi() {
  updateInContextMarkers();
  updatePinCount();
  if (pinPanel.classList.contains('open')) renderPinPanel();
}

function contextCartRouteKey({ topic, agent, adhoc }) {
  return `${topic}@${agent || '_'}:${adhoc ? 'fresh' : 'session'}`;
}

function hasPendingCartPin(target, id) {
  const turns = pendingCartContextByRoute.get(contextCartRouteKey(target));
  return !!turns && Array.from(turns).some(turn => turn.pinIds.includes(id));
}

function hasPendingCartMemory(target, revision) {
  const turns = pendingCartContextByRoute.get(contextCartRouteKey(target));
  return !!turns && Array.from(turns).some(turn => turn.revision === revision);
}

function trackPendingCartContext(target, pinIds, revision, lookbackItems = []) {
  if (!pinIds.length && !revision) return () => {};
  const key = contextCartRouteKey(target);
  const turns = pendingCartContextByRoute.get(key) || new Set();
  const turn = { pinIds, revision, lookbackItems: lookbackItems.filter(item => pinIds.includes(item.id)) };
  turns.add(turn);
  pendingCartContextByRoute.set(key, turns);
  refreshContextCartUi();

  return () => {
    if (!turns.delete(turn)) return;
    if (!turns.size && pendingCartContextByRoute.get(key) === turns) pendingCartContextByRoute.delete(key);
    refreshContextCartUi();
  };
}

function readPendingCartTurns() {
  try { return JSON.parse(sessionStorage.getItem('squid_pending_cart_turns') || '{}') || {}; }
  catch { return {}; }
}

function savePendingCartTurn(id, turn) {
  try {
    const turns = readPendingCartTurns();
    if (turn) turns[id] = turn;
    else if (turns[id]) delete turns[id];
    else return;
    sessionStorage.setItem('squid_pending_cart_turns', JSON.stringify(turns));
  } catch {}
}

function restorePendingCartTurns() {
  for (const [id, turn] of Object.entries(readPendingCartTurns())) {
    const { fileIds, pinIds, revision, topic, agent, adhoc, lookback } = turn;
    const settleFiles = trackAttachmentSend(turn, fileIds.map(id => ({ id })));
    const clearContext = trackPendingCartContext(turn, pinIds, revision, turn.lookbackItems);
    async function reconcile() {
      try {
        const res = await fetch(`/chat/${id}/status`);
        if (res.ok || res.status === 404) {
          const data = res.ok ? await res.json() : {};
          if (data.status !== 'pending') {
            const done = data.status === 'done';
            const sessionId = data.session_id || data.stats?.session_id;
            if (done && sessionId && (!adhoc || lookback)) {
              const deliveredPins = data.prompt_context === undefined ? pinIds : historyPromptContext(data).pins;
              const injected = getInjectedInto();
              if (deliveredPins.length) {
                injected[sessionId] = [...new Set([...(injected[sessionId] || []), ...deliveredPins])];
                setInjectedInto(injected);
              }
            }
            if (done && !adhoc && revision) {
              _memoryInjectedInto[_memoryInjectedKey(topic, agent)] = revision;
            }
            if (done) {
              const paths = data.prompt_context === undefined
                ? getAttachedFiles(topic).filter(file => fileIds.includes(file.id)).map(file => file.path)
                : historyPromptContext(data).attachedPaths;
              rememberSessionAttachments(sessionId, paths);
            }
            settleFiles(done);
            clearContext();
            savePendingCartTurn(id, null);
            return;
          }
        }
      } catch {}
      setTimeout(reconcile, 2000);
    }
    void reconcile();
  }
}

function trackAttachmentSend(target, files) {
  const { topic } = target;
  const routeKey = contextCartRouteKey(target);
  const ids = new Set(files.map(file => file.id).filter(Boolean));
  if (!ids.size) return () => {};
  const routeCounts = pendingAttachmentsByRoute.get(routeKey) || new Map();
  pendingAttachmentsByRoute.set(routeKey, routeCounts);
  for (const id of ids) {
    routeCounts.set(id, (routeCounts.get(id) || 0) + 1);
    pendingAttachmentCounts.set(id, (pendingAttachmentCounts.get(id) || 0) + 1);
  }
  refreshContextCartUi();

  return success => {
    if (!ids.size) return;
    for (const id of ids) {
      const count = pendingAttachmentCounts.get(id);
      if (count > 1) pendingAttachmentCounts.set(id, count - 1);
      else pendingAttachmentCounts.delete(id);
      const routeCount = routeCounts.get(id);
      if (routeCount > 1) routeCounts.set(id, routeCount - 1);
      else routeCounts.delete(id);
    }
    if (!routeCounts.size) pendingAttachmentsByRoute.delete(routeKey);
    if (success) {
      const current = getAttachedFiles(topic);
      if (current.some(file => ids.has(file.id))) {
        setAttachedFiles(current.map(file => ids.has(file.id)
          ? { ...file, selected: false, used: true } : file), topic);
      }
    }
    ids.clear();
    refreshContextCartUi();
  };
}

function _attachedFilesState(targets, files) {
  const sessionPaths = targets.map(target => sessionAttachmentPaths(target));
  const selected = [];
  const available = [];
  for (const file of files) {
    const state = _attachedFileStatus(file, sessionPaths);
    if (!state.disabled) (state.checked ? selected : available).push(file);
  }
  return { selected, available };
}

function updatePinCount() {
  const target = _currentContextTarget();
  const { topic, adhoc, lookback, routeAgent } = target;
  const heads = target.loopRoute ? null : stickyChip?.broadcastAgents;
  const targets = heads
    ? heads.map(head => ({ topic: head.topic, agent: head.agent, adhoc: !!head.fresh }))
    : [target];
  const lookbackItems = heads ? [] : _allLookbackItems(adhoc, lookback);
  const lookbackWindowIds = new Set(lookbackItems.map(item => item.id));
  let ready = _activeLookbackItems(topic, adhoc, lookback, routeAgent, lookbackItems).length;
  let sending = 0;
  let available = lookbackItems.length - ready;
  const pins = new Map(getPinnedItems().map(item => [item.id, item]));
  for (const destination of targets) {
    for (const turn of pendingCartContextByRoute.get(contextCartRouteKey(destination)) || []) {
      for (const item of turn.lookbackItems) {
        if (!pins.has(item.id)) pins.set(item.id, item);
      }
    }
  }
  for (const item of pins.values()) {
    if (lookbackWindowIds.has(item.id)) continue;
    const states = targets.map(destination => _pinStatus(item, destination,
      item.selectedTrees?.includes(_memoryRootTopic(destination.topic))));
    if (states.some(state => !state.disabled && state.checked)) ready++;
    else if (states.some(state => state.text === 'Sending')) sending++;
    else if (states.some(state => !state.disabled)) available++;
  }
  const memories = targets.map(destination => _topicMemoryState(destination));
  if (memories.some(state => state.selected && !state.pending)) ready++;
  else if (memories.some(state => state.pending)) sending++;
  else if (memories.some(state => state.exists && !state.pending && !state.injected && !state.meta.loading && !state.session.loading)) available++;
  const files = getAttachedFiles(target.topic);
  const attached = _attachedFilesState(targets, files);
  const sendingRoutes = targets.map(destination => pendingAttachmentsByRoute.get(contextCartRouteKey(destination)));
  sending += files.filter(file => sendingRoutes.some(counts => counts?.has(file.id))).length;
  ready += attached.selected.length;
  available += attached.available.length;
  const count = ready || sending || available;
  const label = ready ? `${ready} ready to send`
    : sending ? `${sending} sending`
    : available ? `${available} available to select` : '';
  pinCountEl.textContent = count || '';
  pinCountEl.classList.toggle('visible', count > 0);
  pinBtn.classList.toggle('has-context', ready > 0);
  pinBtn.classList.toggle('has-context-pending', !ready && sending > 0);
  pinBtn.title = label ? `Pinned context · ${label}` : 'Pinned context';
  pinBtn.setAttribute('aria-label', pinBtn.title);
}

function _pinTagStr(item) {
  if (item.context_tag === 'previous_step_output') return '<previous_step_output>';
  return item.agent ? `#${item.topic}@${item.agent}` : `#${item.topic}`;
}

function _pinStatus(item, { topic, agent, adhoc }, selected) {
  const key = `${topic}@${agent || '_'}`;
  const sessionId = !adhoc && _sessionIds[key];
  if (sessionId && (item.session_id === sessionId || (getInjectedInto()[sessionId] || []).includes(item.id))) {
    return { text: 'In session', checked: true, disabled: true };
  }
  if (hasPendingCartPin({ topic, agent, adhoc }, item.id)) {
    return { text: 'Sending', checked: true, disabled: true };
  }
  return {
    text: !selected && !item.selectedTrees?.includes(_memoryRootTopic(topic)) && item.selectedTrees?.length
      ? 'Other topic' : '',
    checked: !!selected,
    disabled: false,
  };
}

function _memoryStatus(state) {
  if (state.meta.loading || state.session.loading) return { text: 'checking', cls: 'pin-status-session' };
  if (!state.exists) return { text: 'no memory', cls: 'pin-status-empty' };
  if (state.pending) return { text: 'Sending', cls: 'pin-status-session' };
  if (!state.selected && state.injected) return { text: 'In session', cls: 'pin-status-session' };
  return { text: '', cls: '' };
}

function _attachedFileStatus(file, sessionPaths) {
  if (sessionPaths.every(paths => paths.includes(file.path))) {
    return { text: 'In session', checked: true, disabled: true };
  }
  if (file.unavailable) return { text: 'No file', checked: false, disabled: true };
  if (pendingAttachmentCounts.has(file.id)) return { text: 'Sending', checked: true, disabled: true };
  return { text: file.used ? 'Used' : '', checked: file.selected !== false, disabled: false };
}

function renderPinPanel() {
  const items = getPinnedItems();
  const listEl = document.getElementById('pin-panel-list');
  const clearBtn = document.getElementById('pin-panel-clear');
  const clearFilesBtn = document.getElementById('pin-panel-clear-files');
  const target = _currentContextTarget();
  const { topic, adhoc, lookback, routeAgent } = target;
  const lookbackItems = _allLookbackItems(adhoc, lookback);
  const lookbackIds = new Set(lookbackItems.map(item => item.id));
  const selectedIds = new Set([
    ..._activeLookbackItems(topic, adhoc, lookback, routeAgent, lookbackItems).map(item => item.id),
    ...getSelectedPins(topic).filter(item => !lookbackIds.has(item.id)).map(item => item.id),
  ]);
  const manualPinIds = new Set(items.map(item => item.id));
  const pendingLookbackItems = new Map();
  for (const turn of pendingCartContextByRoute.get(contextCartRouteKey(target)) || []) {
    for (const item of turn.lookbackItems) {
      if (!lookbackIds.has(item.id) && !manualPinIds.has(item.id)) pendingLookbackItems.set(item.id, item);
    }
  }
  const mergedItems = [...lookbackItems, ...items.filter(item => !lookbackIds.has(item.id)), ...pendingLookbackItems.values()];
  if (clearBtn) clearBtn.disabled = mergedItems.length === 0 && !(adhoc && lookback > 0);
  let html = '';
  const memoryState = _topicMemoryState();
  const memoryStatus = _memoryStatus(memoryState);
  const preview = memoryState.exists
    ? (memoryState.meta.content || '').trim().replace(/\s+/g, ' ').slice(0, 90)
    : 'No memory yet';
  const memoryLocked = memoryState.pending || (memoryState.injected && !memoryState.selected);
  const memoryControl = memoryState.exists
    ? `<label class="pin-item-checkbox-slot"><input class="pin-item-checkbox" data-memory-select type="checkbox" aria-label="Include topic memory in next send${memoryStatus.text ? ` · ${memoryStatus.text}` : ''}"${memoryState.selected || memoryLocked ? ' checked' : ''}${memoryLocked ? ' disabled' : ''}></label>`
    : '<button class="pin-item-toggle" data-memory-add type="button">Add</button>';
  html += `<div class="memory-item">
    <span class="pin-item-tag">#${escapeHtml(memoryState.topic)}</span>
    <span class="memory-item-preview" data-memory-edit="1">Topic memory · ${escapeHtml(preview)}</span>
    <span class="memory-item-status ${memoryStatus.cls}"${memoryStatus.text ? '' : ' hidden'}>${memoryStatus.text}</span>
    ${memoryControl}
  </div>`;

  if (mergedItems.length) {
    html += `<div class="pin-section-label">Pinned</div>`;
    mergedItems.forEach(item => {
      const st = lookbackIds.has(item.id)
        ? {
          text: hasPendingCartPin(target, item.id) ? 'Sending' : '',
          checked: selectedIds.has(item.id),
          disabled: false,
        }
        : _pinStatus(item, target, selectedIds.has(item.id));
      const tag = _pinTagStr(item);
      const preview = (item.content || '').replace(/\s+/g, ' ').slice(0, 90);
      const itemCls = lookbackIds.has(item.id) ? 'pin-item pin-item-lookback' : 'pin-item';
      const remove = manualPinIds.has(item.id)
        ? `<button class="pin-item-remove" data-id="${item.id}" aria-label="Remove pin" type="button">✕</button>`
        : '';
      html += `<div class="${itemCls}" data-open-id="${item.id}">
        <span class="pin-item-tag">${escapeHtml(tag)}</span>
        <span class="pin-item-preview">${escapeHtml(preview)}</span>
        <span class="pin-item-status"${st.text ? '' : ' hidden'}>${st.text}</span>
        <label class="pin-item-checkbox-slot"><input class="pin-item-checkbox" data-pin-select="${item.id}" type="checkbox" aria-label="Include pinned context in next send${st.text ? ` · ${st.text}` : ''}"${st.checked ? ' checked' : ''}${st.disabled ? ' disabled' : ''}></label>
        ${remove || '<span class="pin-item-remove-slot" aria-hidden="true"></span>'}
      </div>`;
    });
  } else {
    html += '<div style="padding:0.5rem 0.8rem;color:#484858;font-size:0.78em">No pins yet.<br>Click <svg width="10" height="11" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" style="vertical-align:-0.1em"><path d="M25 21v1H8v-1l2-2L11 4L9 2V1h15v1l-2 2l1 15l2 2zM16 31h1l1-8h-3l1 8z"/></svg> on any response to add it.</div>';
  }

  const attachedFiles = getAttachedFiles();
  if (clearFilesBtn) clearFilesBtn.disabled = attachedFiles.length === 0;
  if (attachedFiles.length) {
    html += `<div class="pin-section-label">Files</div>`;
    const heads = target.loopRoute ? null : stickyChip?.broadcastAgents;
    const targets = heads?.map(head => ({
      topic: head.topic, agent: head.agent, adhoc: !!head.fresh,
    })) || [target];
    const sessionPaths = targets.map(destination => sessionAttachmentPaths(destination));
    attachedFiles.forEach(file => {
      const st = _attachedFileStatus(file, sessionPaths);
      const lastSlash = file.path.lastIndexOf('/');
      const dirPart = lastSlash >= 0 ? file.path.slice(0, lastSlash + 1) : '';
      const namePart = lastSlash >= 0 ? file.path.slice(lastSlash + 1) : file.path;
      html += `<div class="pin-item" data-file-path="${escapeHtml(file.path)}">
        <span class="pin-item-tag"><span class="material-symbols-outlined" aria-hidden="true">description</span></span>
        <span class="pin-item-preview pin-item-preview-path" title="${escapeHtml(file.path)}"><span class="pin-item-path-dir">${escapeHtml(dirPart)}</span><span class="pin-item-path-name">${escapeHtml(namePart)}</span></span>
        <span class="pin-item-status"${st.text ? '' : ' hidden'}>${st.text}</span>
        <label class="pin-item-checkbox-slot"><input class="pin-item-checkbox" data-file-select="${escapeHtml(file.path)}" type="checkbox" aria-label="Include ${escapeHtml(namePart)} in next send${st.text ? ` · ${st.text}` : ''}"${st.checked ? ' checked' : ''}${st.disabled ? ' disabled' : ''}></label>
        <button class="pin-item-remove" data-file-remove="${escapeHtml(file.path)}" aria-label="Remove ${escapeHtml(namePart)}" type="button">✕</button>
      </div>`;
    });
  }

  listEl.innerHTML = html;
  listEl.querySelectorAll('[data-memory-edit]').forEach(el => {
    el.addEventListener('mousedown', e => {
      e.preventDefault();
      openMemoryEditor(memoryState.topic);
    });
  });
  listEl.querySelector('[data-memory-add]')?.addEventListener('click', () => openMemoryEditor(memoryState.topic));
  listEl.querySelector('[data-memory-select]')?.addEventListener('change', event => {
    _memorySelectionOverrides[memoryState.key] = event.currentTarget.checked;
    updatePinCount();
    renderPinPanel();
    listEl.querySelector('[data-memory-select]')?.focus({ preventScroll: true });
  });
  listEl.querySelectorAll('.pin-item[data-open-id]').forEach(row => {
    row.querySelectorAll('.pin-item-tag, .pin-item-preview').forEach(el => {
      el.addEventListener('click', () => openMsgModal(parseInt(row.dataset.openId, 10)));
    });
  });
  listEl.querySelectorAll('[data-pin-select]').forEach(checkbox => {
    checkbox.addEventListener('change', () => {
      const selected = checkbox.checked;
      const id = Number(checkbox.dataset.pinSelect);
      if (lookbackIds.has(id)) {
        _setLookbackSelected(topic, lookback, routeAgent, id, selected);
        refreshPinnedContextUi();
      } else {
        setPinSelected(id, topic, selected);
      }
      listEl.querySelector(`[data-pin-select="${id}"]`)?.focus({ preventScroll: true });
    });
  });
  listEl.querySelectorAll('.pin-item[data-file-path]').forEach(row => {
    row.querySelectorAll('.pin-item-preview').forEach(el => {
      el.addEventListener('click', () => openFileViewer(row.dataset.filePath));
    });
  });
  listEl.querySelectorAll('[data-file-select]').forEach(checkbox => {
    checkbox.addEventListener('change', () => {
      const selected = checkbox.checked;
      const path = checkbox.dataset.fileSelect;
      setAttachedFileSelected(path, topic, selected);
      updatePinCount();
      renderPinPanel();
      listEl.querySelector(`[data-file-select="${CSS.escape(path)}"]`)?.focus({ preventScroll: true });
    });
  });
  listEl.querySelectorAll('[data-file-remove]').forEach(btn => {
    btn.addEventListener('click', () => removeAttachedFilePath(btn.dataset.fileRemove));
  });
  listEl.querySelectorAll('.pin-item-remove[data-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      setPinnedItems(getPinnedItems().filter(i => i.id !== id));
    });
  });
}

async function openMemoryEditor(topic) {
  _editingMemoryTopic = topic;
  closePinPanel();
  memoryTitle.textContent = `Topic memory · #${topic}`;
  memoryEditor.value = 'Loading...';
  memoryPath.textContent = `~/.squid/context/topics/${topic}/memory.md`;
  memoryTokenCount.textContent = '';
  memoryModal.classList.add('open');
  try {
    const data = await fetch(`/topics/${encodeURIComponent(topic)}/memory/squid/seed`, { method: 'POST' }).then(r => r.json());
    _cacheMemoryMeta(topic, data);
    memoryEditor.value = data.content || '';
    memoryPath.textContent = data.path || `~/.squid/context/topics/${topic}/memory.md`;
    updateMemoryTokenCount();
    memoryEditor.focus();
  } catch {
    memoryEditor.value = '';
    updateMemoryTokenCount();
  }
}

function closeMemoryEditor() {
  memoryModal.classList.remove('open');
  _editingMemoryTopic = null;
}

async function saveMemoryEditor() {
  if (!_editingMemoryTopic) return;
  const topic = _editingMemoryTopic;
  const oldRevision = _memoryRevision(_knownMemoryMeta(topic));
  const idleLabel = 'Save';
  memorySaveBtn.disabled = true;
  memorySaveBtn.textContent = 'Saving...';
  memoryPath.textContent = `~/.squid/context/topics/${topic}/memory.md`;
  try {
    const res = await fetch(`/topics/${encodeURIComponent(topic)}/memory`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: memoryEditor.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
    if (_memoryRevision(data) !== oldRevision) {
      _clearMemorySelectionOverridesForTree(topic);
    }
    _cacheMemoryMeta(topic, data);
    memoryPath.textContent = `${data.path || `~/.squid/context/topics/${topic}/memory.md`} · saved`;
    memorySaveBtn.textContent = 'Saved';
    updatePinCount();
    if (pinPanel.classList.contains('open')) renderPinPanel();
  } catch (err) {
    memoryPath.textContent = err?.message || 'Save failed';
    memorySaveBtn.textContent = idleLabel;
  } finally {
    memorySaveBtn.disabled = false;
    if (memorySaveBtn.textContent === 'Saved') {
      setTimeout(() => {
        if (!memorySaveBtn.disabled) memorySaveBtn.textContent = idleLabel;
      }, 1200);
    }
  }
}

function openPinPanel() {
  updateInContextMarkers();
  renderPinPanel();
  pinPanel.classList.add('open');
  checkAttachedFiles();
}
function closePinPanel({ restoreFocus = false } = {}) {
  pinPanel.classList.remove('open');
  if (restoreFocus) input.focus({ preventScroll: true });
}

// ── Bookmarks ─────────────────────────────────────────────────────────────

let _bookmarkItems = [];
let _bookmarkIds = new Set();
const _pendingBookmarkWrites = new Map();
let _badResponseIds = new Set();

function getBookmarkedItems() { return _bookmarkItems; }

async function _loadBookmarks() {
  try {
    const res = await fetch('/bookmarks');
    if (!res.ok) return;
    const data = await res.json();
    _bookmarkItems = data.items || [];
    _bookmarkIds = new Set(_bookmarkItems.map(i => i.id));
    // one-time migration: push any localStorage bookmarks to the server
    const legacy = (() => { try { return JSON.parse(localStorage.getItem('bookmarkedItems') || '[]'); } catch { return []; } })();
    for (const item of legacy) {
      if (!_bookmarkIds.has(item.id)) {
        await fetch('/bookmarks', { method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ msg_id: item.id }) });
      }
    }
    if (legacy.length) {
      localStorage.removeItem('bookmarkedItems');
      const res2 = await fetch('/bookmarks');
      if (res2.ok) { const d = await res2.json(); _bookmarkItems = d.items || []; _bookmarkIds = new Set(_bookmarkItems.map(i => i.id)); }
    }
  } catch { /* ignore — falls back to empty */ }
}

async function _apiToggleBookmark(msgId, topic, agent) {
  const existing = _pendingBookmarkWrites.get(msgId);
  if (existing) return (await existing) ?? _bookmarkIds.has(msgId);

  const bookmarked = !_bookmarkIds.has(msgId);
  const signal = AbortSignal.timeout(8000);
  const request = (async () => {
    try {
      const response = bookmarked
        ? await fetch('/bookmarks', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msg_id: msgId }) })
        : await fetch(`/bookmarks/${msgId}`, { method: 'DELETE', signal });
      if (!response.ok) return;
      if (bookmarked) {
        _bookmarkIds.add(msgId);
        _bookmarkItems = [{ id: msgId, topic, agent: agent || null, saved_at: new Date().toISOString() }, ..._bookmarkItems];
      } else {
        _bookmarkIds.delete(msgId);
        _bookmarkItems = _bookmarkItems.filter(item => item.id !== msgId);
      }
      return bookmarked;
    } catch {
      // Keep the last confirmed state if the write fails.
    }
  })();
  _pendingBookmarkWrites.set(msgId, request);
  try {
    return (await request) ?? _bookmarkIds.has(msgId);
  } finally {
    _pendingBookmarkWrites.delete(msgId);
  }
}

let bookmarkOnlyHistory = false;
let badOnlyHistory = false;

function updateHistoryToggleButtons() {
  for (const [id, active] of [['search-bar-bookmarks', bookmarkOnlyHistory], ['search-bar-bad', badOnlyHistory]]) {
    const button = document.getElementById(id);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

function updateBookmarkButton() {
  bookmarkBtn.classList.toggle('active', bookmarkOnlyHistory);
  updateHistoryToggleButtons();
  bookmarkBtn.setAttribute('aria-pressed', bookmarkOnlyHistory ? 'true' : 'false');
  bookmarkBtn.title = bookmarkOnlyHistory ? 'show full thread: /bm' : 'bookmarks and live turns: /bm';
}

function toggleBookmarkOnlyHistory() {
  bookmarkOnlyHistory = !bookmarkOnlyHistory;
  if (bookmarkOnlyHistory && promptOnlyHistory) {
    promptOnlyHistory = false;
    updatePromptOnlyButton();
  }
  updateBookmarkButton();
  _updateFilterBadge();
  if (searchActive) {
    ++searchLoadGeneration;
    document.querySelectorAll('.search-result-item, .date-divider, #messages > .cmd-feedback.search-no-results').forEach(el => el.remove());
    loadSearchResults();
  } else {
    reloadHistory(historyFilter);
  }
  syncHistoryPanel();
}

function toggleBadOnlyHistory() {
  badOnlyHistory = !badOnlyHistory;
  if (badOnlyHistory && promptOnlyHistory) {
    promptOnlyHistory = false;
    updatePromptOnlyButton();
  }
  _updateFilterBadge();
  if (searchActive) {
    ++searchLoadGeneration;
    document.querySelectorAll('.search-result-item, .date-divider, #messages > .cmd-feedback.search-no-results').forEach(el => el.remove());
    loadSearchResults();
  } else {
    reloadHistory(historyFilter);
  }
  syncHistoryPanel();
}

function addBookmarkButton(bubbleEl, msgId, topic, agent) {
  const existing = bubbleEl.querySelector(`.msg-bookmark-btn[data-msg-id="${msgId}"]`);
  if (existing) return existing;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-bookmark-btn';
  btn.dataset.msgId = String(msgId);
  btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 1h8a1 1 0 0 1 1 1v12l-5-2.8-5 2.8V2a1 1 0 0 1 1-1z"/></svg>`;
  if (_bookmarkIds.has(msgId)) {
    btn.classList.add('bookmarked');
    btn.title = 'Remove bookmark';
  } else {
    btn.title = 'Bookmark';
  }
  btn.addEventListener('click', async e => {
    e.stopPropagation();
    const nowBookmarked = await _apiToggleBookmark(msgId, topic, agent);
    btn.classList.toggle('bookmarked', nowBookmarked);
    btn.title = nowBookmarked ? 'Remove bookmark' : 'Bookmark';
  });
  const header = bubbleEl.querySelector('.response-header');
  const target = header || bubbleEl;
  target.insertBefore(btn, target.firstChild);
}

function initBookmark() {
  bookmarkBtn.addEventListener('click', toggleBookmarkOnlyHistory);
  updateBookmarkButton();
  _loadBookmarks();
}

async function _loadBadResponses() {
  try {
    const res = await fetch('/annotations?kind=bad_response');
    if (!res.ok) return;
    const data = await res.json();
    _badResponseIds = new Set((data.items || []).map(i => i.msg_id));
    document.querySelectorAll('.msg-bad-response-btn[data-msg-id]').forEach(btn => {
      const marked = _badResponseIds.has(parseInt(btn.dataset.msgId, 10));
      btn.classList.toggle('marked-bad', marked);
      btn.title = marked ? 'Unmark bad response' : 'Mark bad response';
      btn.setAttribute('aria-pressed', marked ? 'true' : 'false');
    });
  } catch { /* ignore — falls back to unmarked */ }
}

async function _apiToggleBadResponse(msgId, topic, agent) {
  if (_badResponseIds.has(msgId)) {
    _badResponseIds.delete(msgId);
    fetch(`/annotations/bad_response/${msgId}`, { method: 'DELETE' }).catch(() => {});
    return false;
  }
  _badResponseIds.add(msgId);
  fetch('/annotations', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({
      msg_id: msgId,
      kind: 'bad_response',
      payload: {},
    }),
  }).catch(() => {});
  return true;
}

function addBadResponseButton(bubbleEl, msgId, topic, agent, marked = false) {
  const existing = bubbleEl.querySelector(`.msg-bad-response-btn[data-msg-id="${msgId}"]`);
  if (existing) return existing;
  if (marked) _badResponseIds.add(msgId);
  const isMarked = marked || _badResponseIds.has(msgId);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-bad-response-btn';
  btn.dataset.msgId = String(msgId);
  btn.title = isMarked ? 'Unmark bad response' : 'Mark bad response';
  btn.setAttribute('aria-label', btn.title);
  btn.setAttribute('aria-pressed', isMarked ? 'true' : 'false');
  btn.innerHTML = `<span class="material-symbols-outlined">thumb_down</span>`;
  btn.classList.toggle('marked-bad', isMarked);
  btn.addEventListener('click', async e => {
    e.stopPropagation();
    const nowMarked = await _apiToggleBadResponse(msgId, topic, agent);
    btn.classList.toggle('marked-bad', nowMarked);
    btn.title = nowMarked ? 'Unmark bad response' : 'Mark bad response';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', nowMarked ? 'true' : 'false');
  });
  bubbleEl.appendChild(btn);
  return btn;
}

const CONTEXT_PIN_ICON = `<svg width="14" height="15" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
    <path d="M25 21v1H8v-1l2-2L11 4L9 2V1h15v1l-2 2l1 15l2 2zM16 31h1l1-8h-3l1 8z"/>
  </svg>`;

function addPinButton(bubbleEl, msgId, topic, agent, sessionId = null) {
  const existing = bubbleEl.querySelector(`.msg-pin-btn[data-msg-id="${msgId}"]`);
  if (existing) {
    if (sessionId) bubbleEl.dataset.sessionId = sessionId;
    return existing;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-pin-btn';
  btn.dataset.msgId = String(msgId);
  btn.title = 'Pin as context';
  btn.innerHTML = CONTEXT_PIN_ICON;
  if (sessionId) bubbleEl.dataset.sessionId = sessionId;
  if (getPinnedItems().find(i => i.id === msgId)) {
    btn.classList.add('pinned');
  }
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const target = _currentContextTarget();
    const pinned = getPinnedItems();
    const lookbackItems = _allLookbackItems(target.adhoc, target.lookback);
    if (lookbackItems.some(item => item.id === msgId)) {
      const selected = _activeLookbackItems(target.topic, target.adhoc, target.lookback, target.routeAgent, lookbackItems)
        .some(item => item.id === msgId);
      _setLookbackSelected(target.topic, target.lookback, target.routeAgent, msgId, !selected);
      updateInContextMarkers();
    } else if (pinned.find(i => i.id === msgId)) {
      setPinnedItems(pinned.filter(i => i.id !== msgId));
    } else {
      const text = _messageBodyText(bubbleEl).slice(0, 300);
      const sid = bubbleEl.dataset.sessionId || null;
      setPinnedItems([...pinned, { id: msgId, topic, agent: agent || null, session_id: sid, content: text, selectedTrees: [_memoryRootTopic(target.topic)] }]);
    }
    updatePinCount();
    if (pinPanel.classList.contains('open')) renderPinPanel();
  });
  const header = bubbleEl.querySelector('.response-header');
  (header || bubbleEl).appendChild(btn);
}

function addDeepDiveButton(bubbleEl, topic, agent, adhoc, statsEl, msgId, timestamp, status = 'done') {
  if (!statsEl) statsEl = bubbleEl.nextElementSibling;
  if (!statsEl || !statsEl.classList.contains('stats')) return;
  const existing = statsEl.querySelector('.stats-deep-dive-btn');
  if (!existing) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stats-deep-dive-btn';
    btn.title = 'Deep Dive by Turns';
    btn.innerHTML = `<span class="material-symbols-outlined">ssid_chart</span>`;
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (msgId) _navigateToAnchoredStats(topic, agent, adhoc, msgId, timestamp, status);
      else _navigateToDeepDive(topic, agent, adhoc, status);
    });
    statsEl.appendChild(btn);
  }
  return statsEl.querySelector('.stats-deep-dive-btn');
}

function addReplyButton(bubbleEl, topic, agent, adhoc) {
  if (bubbleEl.querySelector('.msg-reply-btn')) return;
  bubbleEl.classList.add('has-reply-btn');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-reply-btn';
  btn.title = 'Reply';
  btn.innerHTML = `<span class="material-symbols-outlined">reply</span>`;
  btn.addEventListener('click', e => {
    e.stopPropagation();
    replyToMessage(bubbleEl, topic, agent, !!adhoc);
  });
  // Anchored via position:absolute (bottom-right corner of the bubble, see
  // .msg-reply-btn) — not part of the .stats row, so it doesn't inherit that
  // row's shrink-wrapped width and stays pinned to the bubble's actual edge
  // regardless of how long the stats text or topic tag are.
  bubbleEl.appendChild(btn);
}

function blinkRouteField(field) {
  if (!field) return;
  field.classList.remove('route-blink');
  void field.offsetWidth; // restart the animation if it's already running
  field.classList.add('route-blink');
}
for (const field of [topicChipEl, document.getElementById('search-bar-scope')]) {
  field?.addEventListener('animationend', e => {
    if (e.animationName === 'route-field-blink') field.classList.remove('route-blink');
  });
}

// Reply is one click: land on the message's route if we're elsewhere, or —
// if already on that route but the message belongs to an earlier session —
// pull it into context the same way the pin button does. Same route, same
// session: nothing to do, you're already there.
async function replyToMessage(bubbleEl, topic, agent, adhoc) {
  const msgTopic = topic || 'default';
  const msgAgent = agent || null;
  const msgAdhoc = !!adhoc;

  const active = await resolveEffectiveComposerRoute();
  const sameRoute = !active.route
    && (active.topic || 'default') === msgTopic
    && (active.agent || null) === msgAgent
    && !!active.adhoc === msgAdhoc;

  if (!sameRoute) {
    // Select the message's route and let any matching history scope follow.
    setTopicChip(msgTopic, msgAgent, msgAdhoc);
  }
  // Blink either way: on a route switch it confirms the new target, and on
  // an already-matching route it's the only feedback the click did anything
  // — otherwise a same-route reply looks like a no-op.
  blinkRouteField(topicChipEl);
  if (!sameRoute) return;

  const msgId = bubbleEl.dataset.msgId ? parseInt(bubbleEl.dataset.msgId, 10) : null;
  const sid = bubbleEl.dataset.sessionId || null;
  const currentSid = (!msgAdhoc && msgAgent) ? (_sessionIds[`${msgTopic}@${msgAgent}`] || null) : null;
  // No id or no session on the message — can't tell it apart from the active
  // one, so do nothing rather than guess. But a missing currentSid (e.g. the
  // route's session was just cleared) isn't "unknown" — it means there is no
  // active session, so a message that does have a sid is necessarily stale
  // and should be pinned, not skipped.
  if (msgId == null || !sid || sid === currentSid) return;

  const pinned = getPinnedItems();
  if (pinned.find(i => i.id === msgId)) {
    setPinSelected(msgId, msgTopic, true);
    return;
  }
  const text = _messageBodyText(bubbleEl).slice(0, 300);
  setPinnedItems([...pinned, { id: msgId, topic: msgTopic, agent: msgAgent, session_id: sid, content: text, selectedTrees: [_memoryRootTopic(msgTopic)] }]);
}

async function _navigateToDeepDive(topic, agent, adhoc, status = 'done') {
  const state = _deepDiveStatsState();
  if (topic) state.dimensions.topic = { mode: 'selected', values: [topic] };
  if (agent) state.dimensions.agent = { mode: 'selected', values: [agent] };
  state.dimensions.session_type = { mode: 'selected', values: [adhoc ? 'adhoc' : 'session'] };
  // Error/cancelled turns aren't completed, so the completed-only default
  // would filter the inspected turn out — widen to all statuses instead.
  if (status !== 'done') state.dimensions.status = { mode: 'all', values: [] };

  _activeStatsPresetId = null;
  _applyStatsState(state);

  if (!_statsPresetsLoaded) {
    _statsPresetsLoaded = true;
    await _loadStatsPresets({ applyDefault: false });
  }
  _renderStatsPresetControls();

  if (currentView !== 'stats') {
    navigateView('stats');
  } else {
    loadStats();
  }
}

async function _navigateToAnchoredStats(topic, agent, adhoc, msgId, timestamp, status = 'done') {
  const state = _deepDiveStatsState();
  if (topic) state.dimensions.topic = { mode: 'selected', values: [topic] };
  if (agent) state.dimensions.agent = { mode: 'selected', values: [agent] };
  state.dimensions.session_type = { mode: 'selected', values: [adhoc ? 'adhoc' : 'session'] };
  // Error/cancelled turns aren't completed, so the completed-only default
  // would filter the inspected turn out — widen to all statuses instead.
  if (status !== 'done') state.dimensions.status = { mode: 'all', values: [] };
  // Keep Deep Dive's normal range and anchor that window at this turn's end
  // time, then flag its row once the table renders.
  state.time = { ...state.time, anchor: timestamp || new Date().toISOString() };

  _activeStatsPresetId = null;
  _applyStatsState(state);
  _statsHighlightMsgId = msgId;

  if (!_statsPresetsLoaded) {
    _statsPresetsLoaded = true;
    await _loadStatsPresets({ applyDefault: false });
  }
  _renderStatsPresetControls();

  if (currentView !== 'stats') {
    navigateView('stats');
  } else {
    loadStats();
  }
}

function initPin() {
  pinBtn.addEventListener('click', () => {
    if (pinPanel.classList.contains('open')) closePinPanel();
    else openPinPanel();
  });
  document.getElementById('pin-panel-close').addEventListener('click', closePinPanel);
  document.getElementById('pin-panel-clear').addEventListener('click', clearPinnedItems);
  document.getElementById('pin-panel-clear-files').addEventListener('click', clearAttachedFiles);
  document.getElementById('pin-panel-upload').addEventListener('click', openFileUploadPicker);
  memoryCloseBtn.addEventListener('click', closeMemoryEditor);
  memorySaveBtn.addEventListener('click', saveMemoryEditor);
  memoryModal.addEventListener('mousedown', e => {
    if (e.target === memoryModal) closeMemoryEditor();
  });
  document.getElementById('msg-modal-close').addEventListener('click', () => {
    document.getElementById('msg-modal').classList.remove('open');
  });
  document.getElementById('msg-modal').addEventListener('mousedown', e => {
    if (e.target === document.getElementById('msg-modal')) document.getElementById('msg-modal').classList.remove('open');
  });
  document.getElementById('restart-modal-close').addEventListener('click', () => closeRestartModal(false));
  document.getElementById('restart-modal-cancel').addEventListener('click', () => closeRestartModal(false));
  document.getElementById('restart-modal-secondary').addEventListener('click', () => {
    closeRestartModal(document.getElementById('restart-modal')._secondaryRestartResult);
  });
  document.getElementById('restart-modal-confirm').addEventListener('click', () => {
    closeRestartModal(document.getElementById('restart-modal')._confirmRestartResult);
  });
  document.getElementById('restart-modal').addEventListener('mousedown', e => {
    if (e.target === document.getElementById('restart-modal')) closeRestartModal(false);
  });
  document.getElementById('pairing-request-close').addEventListener('click', dismissPairingPrompt);
  document.getElementById('pairing-request-later').addEventListener('click', dismissPairingPrompt);
  document.getElementById('pairing-request-reject').addEventListener('click', rejectPairingPrompt);
  document.getElementById('pairing-request-modal').addEventListener('keydown', e => {
    if (e.key === 'Escape') dismissPairingPrompt();
  });
  startPairingRequestWatcher();
  document.getElementById('agent-session-modal-close').addEventListener('click', () => closeAgentSessionModal(false));
  document.getElementById('agent-session-cancel').addEventListener('click', () => closeAgentSessionModal(false));
  document.getElementById('agent-session-confirm').addEventListener('click', () => closeAgentSessionModal(true));
  document.getElementById('agent-session-modal').addEventListener('mousedown', e => {
    if (e.target === document.getElementById('agent-session-modal')) closeAgentSessionModal(false);
  });
  document.getElementById('topic-delete-modal-close').addEventListener('click', closeTopicDeleteModal);
  document.getElementById('topic-delete-cancel').addEventListener('click', closeTopicDeleteModal);
  document.getElementById('topic-delete-confirm').addEventListener('click', confirmTopicDelete);
  document.getElementById('topic-delete-modal').addEventListener('mousedown', e => {
    if (e.target === document.getElementById('topic-delete-modal')) closeTopicDeleteModal();
  });
  document.getElementById('preset-name-modal-close').addEventListener('click', () => _closePresetNameModal(null));
  document.getElementById('preset-name-cancel').addEventListener('click', () => _closePresetNameModal(null));
  document.getElementById('preset-name-confirm').addEventListener('click', () => { _submitPresetName(); });
  document.getElementById('preset-name-overwrite').addEventListener('click', () => { _overwritePresetFromModal(); });
  document.getElementById('preset-name-input').addEventListener('input', e => {
    document.getElementById('preset-name-confirm').disabled = !e.target.value.trim();
    _setPresetNameModalError('');
  });
  document.getElementById('preset-name-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      _submitPresetName();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      _closePresetNameModal(null);
    }
  });
  document.getElementById('preset-name-modal').addEventListener('mousedown', e => {
    if (e.target === document.getElementById('preset-name-modal')) _closePresetNameModal(null);
  });
  updatePinCount();
}

// ── init ─────────────────────────────────────────────────────────────────────

initSettings();
initPin();
initBookmark();
_loadBadResponses();
const compactHistoryOperator = window.matchMedia('(max-width: 600px)');
function setSearchOperator(value) {
  const button = document.getElementById('search-bar-operator');
  button.value = value === 'or' ? 'or' : 'and';
  button.textContent = compactHistoryOperator.matches ? (button.value === 'or' ? '||' : '&&') : button.value.toUpperCase();
  for (const option of document.querySelectorAll('#search-operator-options [role="option"]')) {
    option.setAttribute('aria-selected', String(option.dataset.operator === button.value));
  }
}
function closeSearchOperators() {
  document.getElementById('search-operator-options').hidden = true;
  document.getElementById('search-bar-operator').setAttribute('aria-expanded', 'false');
}
compactHistoryOperator.addEventListener('change', () => setSearchOperator(document.getElementById('search-bar-operator').value));
setSearchOperator('and');
document.getElementById('search-bar-operator').addEventListener('click', () => {
  const list = document.getElementById('search-operator-options');
  if (!list.hidden) return closeSearchOperators();
  list.hidden = false;
  document.getElementById('search-bar-operator').setAttribute('aria-expanded', 'true');
  list.querySelector('[aria-selected="true"]')?.focus();
});
for (const option of document.querySelectorAll('#search-operator-options [role="option"]')) {
  option.addEventListener('click', () => {
    setSearchOperator(option.dataset.operator);
    closeSearchOperators();
    document.getElementById('search-bar-keywords').focus();
  });
}
document.getElementById('search-operator-picker').addEventListener('keydown', e => {
  const list = document.getElementById('search-operator-options');
  if (e.key === 'Escape' && !list.hidden) {
    e.preventDefault();
    e.stopPropagation();
    closeSearchOperators();
    document.getElementById('search-bar-operator').focus();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    list.hidden = false;
    document.getElementById('search-bar-operator').setAttribute('aria-expanded', 'true');
    const options = [...list.querySelectorAll('[role="option"]')];
    const index = options.indexOf(document.activeElement);
    options[(index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
  }
});
document.getElementById('search-operator-picker').addEventListener('focusout', e => {
  if (!e.currentTarget.contains(e.relatedTarget)) closeSearchOperators();
});
document.addEventListener('click', e => {
  if (!document.getElementById('search-operator-picker').contains(e.target)) closeSearchOperators();
});
document.getElementById('search-bar-bookmarks').addEventListener('click', toggleBookmarkOnlyHistory);
document.getElementById('search-bar-bad').addEventListener('click', toggleBadOnlyHistory);
document.getElementById('search-bar-clear').addEventListener('click', closeHistoryPanel);
document.getElementById('search-bar-reset').addEventListener('click', () => {
  bookmarkOnlyHistory = false;
  badOnlyHistory = false;
  historyFilter = {};
  clearSearch();
  reloadHistory({});
  updateBookmarkButton();
  closeHistoryPanel();
});
document.getElementById('chip-prompts-btn')?.addEventListener('click', togglePromptOnlyHistory);
updatePromptOnlyButton();
updateSearchButton();

function formatFilterCommand(state) {
  if (state.flow_route) return `/f ${state.flow_route}`;
  let scope = '';
  if (state.topic) scope = '#' + state.topic + (state.topicSubtree ? '*' : '');
  if (state.agent) {
    scope += '@' + state.agent;
    if (state.adhoc === true) scope += '!';
    else if (state.adhoc === null) scope += '*';
  }
  return scope ? `/f ${scope}` : '/f reset';
}

function hideAdvisory() {
  sessionAdvisoryEl.hidden = true;
  _advisoryDismissKey = null;
}

function evaluateAdvisory() {
  if (!stickyChip || stickyChip.adhoc || stickyChip.route) { hideAdvisory(); return; }
  const { topic, agent } = stickyChip;
  const sessionId = _sessionIds[`${topic}@${agent || '_'}`];
  if (!sessionId) { hideAdvisory(); return; }

  const domEls = messages.querySelectorAll(`[data-session-id="${CSS.escape(sessionId)}"][data-session-turn-count]`);
  const turnCount = Math.max(
    domEls.length ? parseInt(domEls[domEls.length - 1].dataset.sessionTurnCount || '0', 10) || 0 : 0,
    _advisoryTurnCount
  );

  const ltaStr = localStorage.getItem(`squid_adv_lta_${topic}_${agent||'_'}_${sessionId}`);
  const idleH = ltaStr ? (Date.now() - parseInt(ltaStr, 10)) / 3600000 : 0;
  const turnBucket = Math.floor(turnCount / 10);

  if (idleH >= 1) {
    const key = `squid_adv_dis_${topic}_${agent||'_'}_${sessionId}_idle`;
    if (!localStorage.getItem(key)) {
      const h = Math.floor(idleH);
      const ago = h < 2 ? 'an hour ago' : h < 24 ? `${h}h ago` : 'yesterday';
      sessionAdvisoryMsgEl.textContent = `Still need context from ${ago}?`;
      _advisoryDismissKey = key;
      sessionAdvisoryEl.hidden = false;
      return;
    }
  }
  if (turnBucket >= 1) {
    const key = `squid_adv_dis_${topic}_${agent||'_'}_${sessionId}_t${turnBucket}`;
    if (!localStorage.getItem(key)) {
      sessionAdvisoryMsgEl.textContent = `Need all ${turnBucket * 10}+ turns in context?`;
      _advisoryDismissKey = key;
      sessionAdvisoryEl.hidden = false;
      return;
    }
  }
  hideAdvisory();
}

window._squidEvalAdvisory = evaluateAdvisory;
document.getElementById('session-advisory-clear').addEventListener('click', () => stashComposerAndEdit('/clear'));
document.getElementById('session-advisory-dismiss').addEventListener('click', () => {
  if (_advisoryDismissKey) localStorage.setItem(_advisoryDismissKey, '1');
  hideAdvisory();
});

function restoreStashedInput() {
  if (commandEditRestore === null) return;
  input.value = commandEditRestore;
  commandEditRestore = null;
  input.setSelectionRange(input.value.length, input.value.length);
  resizeComposer();
}

async function stashComposerAndEdit(command) {
  const prev = input.value.trim();
  commandEditRestore = prev && prev !== command ? prev : null;
  if (prev && prev !== command && !prev.startsWith('/')) {
    const message = parseInput(prev).message.trim();
    const route = await resolveEffectiveComposerRoute();
    const entry = route.route ? `${route.route} ${message}` : formatPromptHistoryEntry(route.topic, route.agent, route.adhoc, route.lookback || 0, message);
    recordPrompt(entry);
    const hint = document.createElement('span');
    hint.className = 'restore-hint';
    if (isMobileViewport()) {
      hint.classList.add('restore-hint-tappable');
      const icon = document.createElement('span');
      icon.className = 'restore-hint-icon material-symbols-outlined';
      icon.textContent = 'archive';
      hint.append(icon, ' tap to restore');
      hint.addEventListener('click', () => { restoreStashedInput(); input.focus(); });
    } else {
      hint.textContent = '↑ to restore';
    }
    document.getElementById('tag-bar').appendChild(hint);
    setTimeout(() => {
      hint.classList.add('fade');
      // A hidden tag bar can prevent the fade transition from completing.
      setTimeout(() => hint.remove(), 600);
    }, 1800);
  }
  input.value = command;
  input.focus();
  input.setSelectionRange(command.length, command.length);
  resizeComposer();
}

function closeSearchScopes() { closeScopeOptions('search'); }

function closeScopeOptions(kind) {
  document.getElementById(`${kind}-scope-options`).hidden = true;
  for (const id of [`${kind}-bar-scope`, `${kind}-scope-toggle`]) {
    document.getElementById(id).setAttribute('aria-expanded', 'false');
  }
}

function routeSearchScopes(context = searchScopeContext || searchState || {}, kind = 'search') {
  const values = new Map([['#all', kind === 'filter' ? 'All history' : 'Search all']]);
  const add = (value, label) => { if (value && !values.has(value)) values.set(value, `${label} · ${value}`); };
  // Flow routes stay exact; do not generate combinations for each participant.
  if (context.flow_route) add(context.flow_route, 'Route');
  else if (context.agent) {
    const route = `${context.topic ? '#' + context.topic : ''}@${context.agent}`;
    add(route, 'Route');
    add(`${route}!`, 'Route ad hoc');
    add(`${route}*`, 'Route both lanes');
  }
  const topic = context.topic || context.flow_route?.match(/^#([^@>,]+)/)?.[1];
  if (topic) {
    add(`#${topic}`, 'This topic');
    add(`#${topic}*`, 'This topic + subtopics');
    if (topic.includes('.')) {
      const parent = topic.slice(0, topic.lastIndexOf('.'));
      add(`#${parent}*`, 'Parent + subtopics');
    }
  }
  if (context.agent && !context.flow_route) {
    for (const [suffix, lane] of [['', 'session'], ['!', 'ad hoc'], ['*', 'both']]) {
      add(`@${context.agent}${suffix}`, `Agent · ${lane}`);
    }
  }
  return values;
}

const scopeSuggestionSeq = { search: 0, filter: 0 };
function showSearchScopes(query = '') { return showScopeOptions('search', query); }
async function showScopeOptions(kind, query = '') {
  closeScopeOptions(kind === 'search' ? 'filter' : 'search');
  const seq = ++scopeSuggestionSeq[kind];
  const list = document.getElementById(`${kind}-scope-options`);
  const render = values => {
    const existing = new Map([...list.children].map(option => [option.dataset.scope, option]));
    const wanted = new Set(values.keys());
    // Keep existing nodes in place so a delayed response cannot remove keyboard focus.
    for (const [value, label] of values) {
      let option = existing.get(value);
      if (!option) {
        option = document.createElement('button');
        option.type = 'button';
        option.dataset.scope = value;
        option.setAttribute('role', 'option');
        option.addEventListener('mousedown', e => e.preventDefault());
        option.addEventListener('click', () => {
          const scopeInput = document.getElementById(`${kind}-bar-scope`);
          scopeInput.value = value;
          scopeInput.removeAttribute('aria-invalid');
          closeScopeOptions(kind);
          if (kind === 'filter') {
            submitFilterScope();
            if (document.getElementById('filter-scope-picker').hidden) input.focus();
            else { scopeInput.focus(); closeScopeOptions(kind); }
          } else {
            if (value === '#all') {
              const suggestedScope = searchScopeContext;
              applyHistoryFilter({ explicitAll: true });
              searchScopeContext = suggestedScope;
            }
            document.getElementById('search-bar-keywords').focus();
          }
        });
        list.appendChild(option);
      }
      option.textContent = label;
      option.setAttribute('aria-selected', String(document.getElementById(`${kind}-bar-scope`).value === value));
    }
    for (const [value, option] of existing) {
      if (!wanted.has(value)) {
        if (document.activeElement === option) list.firstElementChild?.focus();
        option.remove();
      }
    }
  };
  const related = routeSearchScopes(kind === 'filter' ? historyFilter : (searchScopeContext || searchState || {}), kind);
  const needle = query.trim().toLowerCase();
  const initial = new Map([...related].filter(([value, label]) => value === '#all' || !needle || `${value} ${label}`.toLowerCase().includes(needle)));
  render(initial);
  list.hidden = false;
  for (const id of [`${kind}-bar-scope`, `${kind}-scope-toggle`]) {
    document.getElementById(id).setAttribute('aria-expanded', 'true');
  }
  if (!needle) {
    // Suggestions can use the composer without restricting the applied history.
    if (kind === 'search' && related.size === 1) {
      const route = await resolveEffectiveComposerRoute();
      if (seq !== scopeSuggestionSeq[kind] || list.hidden) return;
      searchScopeContext = parseScopeInput(routeScopeText(route), { allowAll: true }) || {};
      render(routeSearchScopes(searchScopeContext, kind));
    }
    return;
  }
  const [topics, agents] = await Promise.all([_acTopics(), _acAgents()]);
  if (seq !== scopeSuggestionSeq[kind] || list.hidden) return;
  const values = new Set();
  for (const topic of (Array.isArray(topics) ? topics : [])) values.add(`#${topic.name}`);
  for (const agent of (Array.isArray(agents) ? agents : [])) {
    for (const suffix of ['', '!', '*']) values.add(`@${agent.name}${suffix}`);
  }
  for (const value of [...values].filter(value => value.toLowerCase().includes(needle)).slice(0, 12)) {
    if (!initial.has(value)) initial.set(value, value);
  }
  render(initial);
}

for (const kind of ['search', 'filter']) {
  document.getElementById(`${kind}-scope-toggle`).addEventListener('click', () => {
    if (document.getElementById(`${kind}-scope-options`).hidden) showScopeOptions(kind);
    else closeScopeOptions(kind);
  });
  document.getElementById(`${kind}-bar-scope`).addEventListener('focus', () => showScopeOptions(kind));
  document.getElementById(`${kind}-bar-scope`).addEventListener('click', () => showScopeOptions(kind));
  document.getElementById(`${kind}-bar-scope`).addEventListener('input', e => {
    e.target.removeAttribute('aria-invalid');
    showScopeOptions(kind, e.target.value);
  });
  document.getElementById(`${kind}-scope-picker`).addEventListener('keydown', e => {
    const list = document.getElementById(`${kind}-scope-options`);
    if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById(`${kind}-bar-scope`).focus();
      closeScopeOptions(kind);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) showScopeOptions(kind);
      const options = [...list.querySelectorAll('[role="option"]')];
      const index = options.indexOf(document.activeElement);
      const next = index < 0 ? (e.key === 'ArrowDown' ? 0 : options.length - 1) : (index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next]?.focus();
    }
  });
  document.addEventListener('click', e => {
    if (!document.getElementById(`${kind}-scope-picker`).contains(e.target)) closeScopeOptions(kind);
  });
  document.getElementById(`${kind}-scope-picker`).addEventListener('focusout', e => {
    if (!e.currentTarget.contains(e.relatedTarget)) closeScopeOptions(kind);
  });

}

function submitFilterScope() {
  const field = document.getElementById('filter-bar-scope');
  const parsed = parseScopeInput(field.value.trim(), { allowAll: true });
  if (parsed === null) {
    field.setAttribute('aria-invalid', 'true');
    showCmdFeedback('Filter scope: use #topic, @agent, a route, or #all.');
    return;
  }
  field.removeAttribute('aria-invalid');
  closeScopeOptions('filter');
  applyHistoryFilter(parsed?.explicitAll ? {} : (parsed || {}));
}
document.getElementById('filter-bar-scope').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  submitFilterScope();
});
document.getElementById('filter-bar-clear').addEventListener('click', () => {
  closeScopeOptions('filter');
  clearFilter();
});

function submitSearchPanel({ focusInvalid = true } = {}) {
  const scopeInput = document.getElementById('search-bar-scope');
  const parsedScope = parseScopeInput(scopeInput.value.trim() || '#all', { allowAll: true });
  if (parsedScope === null) {
    scopeInput.setAttribute('aria-invalid', 'true');
    showCmdFeedback('Search scope: use #topic, @agent, @agent! (ad hoc), @agent* (both), a route, or #all.');
    if (focusInvalid) scopeInput.focus();
    return;
  }
  scopeInput.removeAttribute('aria-invalid');
  const keywords = document.getElementById('search-bar-keywords');
  closeSearchScopes();
  if (!keywords.value.trim()) {
    historyFilter = parsedScope || {};
    clearSearch();
    reloadHistory(historyFilter);
    openHistoryPanel(true);
    return;
  }
  startSearch('', { ...parsedScope, explicitScope: !!parsedScope, keywords: keywords.value.trim(), operator: document.getElementById('search-bar-operator').value });
}


document.getElementById('search-bar').addEventListener('focusout', e => {
  const scopePicker = document.getElementById('search-scope-picker');
  const keywords = document.getElementById('search-bar-keywords');
  const leavingScope = scopePicker.contains(e.target) && !scopePicker.contains(e.relatedTarget);
  if (!searchPanelOpen || (!leavingScope && e.target !== keywords)) return;
  // Closing or resetting the panel can discard pending edits.
  if (e.relatedTarget?.closest('#search-bar-reset, #search-bar-clear, #chip-search-btn')) return;

  const scope = document.getElementById('search-bar-scope').value.trim() || '#all';
  const appliedScope = searchScopeText(searchActive ? searchState : historyFilter) || '#all';
  const appliedKeywords = searchActive ? searchState.keywords : '';
  if (scope !== appliedScope || keywords.value.trim() !== appliedKeywords) {
    submitSearchPanel({ focusInvalid: false });
  }
});

const searchSubmitButton = document.getElementById('search-bar-submit');
searchSubmitButton.addEventListener('mousedown', e => {
  // Keep the editor focused so a click submits only once.
  if (document.activeElement?.matches('#search-bar-scope, #search-bar-keywords')) e.preventDefault();
});
searchSubmitButton.addEventListener('click', () => submitSearchPanel());
for (const id of ['search-bar-scope', 'search-bar-keywords']) {
  document.getElementById(id).addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    submitSearchPanel();
  });
}
document.addEventListener('keydown', e => {
  if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.altKey
      && e.key.toLowerCase() === 'f'
      && document.getElementById('view-chat').classList.contains('active')
      && !document.querySelector('.modal.open')) {
    e.preventDefault();
    openHistoryPanel();
    return;
  }
  if (e.key === 'Escape' && !e.defaultPrevented && closeEscSurfaces()) {
    e.preventDefault();
  }
});
document.addEventListener('click', e => {
  if (!acEl.contains(e.target) && e.target !== input && !topicChipEl.contains(e.target)) {
    hideAutocomplete();
  }
  // Cart toggles can replace the clicked row before this listener runs.
  const clickPath = e.composedPath();
  if (!clickPath.includes(pinPanel) && !clickPath.includes(pinBtn)) closePinPanel();
  const ctxPopup = document.getElementById('ctx-popup');
  const statsTurnPopup = document.getElementById('stats-turn-popup');
  const inSecondary = e.target.closest('#msg-modal, #memory-modal, #topic-delete-modal, #agent-session-modal, #preset-name-modal');
  const inCtxPopup = ctxPopup?.contains(e.target);
  const secondaryOpen = document.getElementById('msg-modal')?.classList.contains('open')
    || document.getElementById('memory-modal')?.classList.contains('open')
    || document.getElementById('topic-delete-modal')?.classList.contains('open')
    || document.getElementById('agent-session-modal')?.classList.contains('open')
    || document.getElementById('preset-name-modal')?.classList.contains('open');
  if (ctxPopup && !inCtxPopup && !e.target.closest('.user-ctx') && !inSecondary && !secondaryOpen) {
    ctxPopup.classList.remove('open');
  }
  if (statsTurnPopup && !statsTurnPopup.contains(e.target) && !e.target.closest('.stats-turn-link') && !inCtxPopup && !inSecondary && !secondaryOpen) {
    statsTurnPopup.classList.remove('open');
    statsTurnPopup._forStatsTurnsEl = null;
  }
  if (
    !procStatusPopup.contains(e.target) && e.target !== procStatusBtn && !procStatusBtn.contains(e.target)
    && Date.now() - procPopupOpenedAt > 300
  ) {
    procStatusPopup.classList.remove('open');
  }
});
// ── file viewer ───────────────────────────────────────────────────────────────

const _TEXT_EXTS = new Set(['txt','md','py','js','mjs','cjs','ts','jsx','tsx','json','yaml','yml',
  'toml','ini','cfg','conf','sh','bash','zsh','fish','rb','go','rs','java','c','cpp',
  'h','hpp','cs','php','swift','kt','kts','lua','r','sql','html','css','xml','svg',
  'log','env','gitignore','dockerfile','makefile','lock','csv','tsv']);

const _WEB_PREVIEW_EXTS = new Set(['html','htm','svg','pdf','png','jpg','jpeg','gif','webp','avif','md','markdown']);

const _GENERIC_SUFFIXES = new Set(['example', 'sample', 'dist', 'template', 'orig', 'bak']);

function _isTextPath(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  if (_TEXT_EXTS.has(ext) || !path.includes('.')) return true;
  // strip generic trailing suffixes (config.yaml.example, settings.json.sample, …)
  // and re-check the real extension underneath instead of misreading it as binary
  if (_GENERIC_SUFFIXES.has(ext)) return _isTextPath(path.slice(0, -(ext.length + 1)));
  return false;
}

function _isHtmlPreviewPath(path) {
  return /\.html?$/i.test(path || '');
}

function _isWebPreviewPath(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return _WEB_PREVIEW_EXTS.has(ext);
}

function _isMarkdownPath(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return ext === 'md' || ext === 'markdown';
}

function _languageExtForPath(path) {
  const parts = (path || '').split('.').filter(Boolean);
  let ext = (parts.pop() || '').toLowerCase();
  while (_GENERIC_SUFFIXES.has(ext) && parts.length) ext = (parts.pop() || '').toLowerCase();
  return ext;
}

let _fvNavigate = null;
let _fvHandlePopState = null;

function _fmtSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function _fmtMtime(ts) {
  if (ts == null) return '';
  const diff = (Date.now() / 1000) - ts;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  if (diff < 604800) return Math.floor(diff / 86400) + 'd ago';
  return new Date(ts * 1000).toLocaleDateString();
}

function openFileRootBrowser() {
  openFileViewer(null);
}

let filesTabNavigation;

function openFilesTabView() {
  filesTabNavigation ??= {
    entries: [{ path: localStorage.getItem('squid_fv_last_path_browser') || null }],
    index: 0,
  };
  openFileViewer(null, null, null, document.getElementById('view-files'), null, null, {
    persistKey: 'browser', navigation: filesTabNavigation,
  });
}

const FV_MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const FV_MAX_DOCX_PREVIEW_BYTES = 16 * 1024 * 1024;
const fileViewerLoads = new WeakMap();

function openFileViewer(initialPath, initialLine, initialEndLine, inlineContainer = null, initialChangedLines = null, pickOpts = null, viewerOpts = null) {
  const previousModal = document.getElementById('file-modal');
  fileViewerLoads.get(previousModal?.querySelector('#file-modal-box'))?.abort();
  previousModal?.remove();
  fileViewerLoads.get(inlineContainer?.querySelector('#file-modal-box'))?.abort();
  _fvNavigate = null;
  _fvHandlePopState = null;

  const isInline = !!inlineContainer;
  const documentViewer = !isInline && !!viewerOpts?.documentViewer;
  function documentPreview(filePath, fileLine) {
    if (!documentViewer || fileLine || _isSquidWorktreePath(filePath || '')) return;
    if (_isHtmlPreviewPath(filePath)) return 'web';
    if (_isMarkdownPath(filePath || '')) return 'markdown';
  }

  const navigation = viewerOpts?.navigation || {
    entries: [{
      path: initialPath, line: initialLine, endLine: initialEndLine,
      preview: documentPreview(initialPath, initialLine), fragment: viewerOpts?.fragment,
    }],
    index: 0,
  };
  const navHistory = navigation.entries;
  let { path, line = null, endLine = null, preview, fragment = '' } = navHistory[navigation.index];
  let changedLines = initialChangedLines;
  let pathKind = path ? null : 'roots';
  let pathIsText = false;
  let fileText = '';
  let markdownPreview = preview === 'markdown';
  let webPreview = preview === 'web';
  let pushedFileViewerHistory = false;
  let pushedFilePreviewHistory = false;
  let setDirUploadStatus = null;
  const initialSearch = viewerOpts?.search || '';

  // ── DOM ──────────────────────────────────────────────────────────────────────
  let modal, box;
  if (isInline) {
    inlineContainer.innerHTML = '';
    box = document.createElement('div');
    box.id = 'file-modal-box';
    inlineContainer.appendChild(box);
    modal = inlineContainer;
  } else {
    modal = document.createElement('div');
    modal.id = 'file-modal';
    if (documentViewer) modal.dataset.documentViewer = '';
    box = document.createElement('div');
    box.id = 'file-modal-box';
  }

  const header = document.createElement('div');
  header.id = 'file-modal-header';

  const fvIcon = name => `<span class="material-symbols-outlined" aria-hidden="true">${name}</span>`;
  const FV_ICON_CHEVRON_LEFT = fvIcon('chevron_left');
  const FV_ICON_CHEVRON_RIGHT = fvIcon('chevron_right');
  const FV_ICON_HOME = fvIcon('home');
  const FV_ICON_EXTERNAL_LINK = fvIcon('open_in_new');
  const FV_ICON_SOURCE = fvIcon('code');
  const FV_ICON_PENCIL = fvIcon('edit');
  const FV_ICON_HISTORY = fvIcon('history');
  const FV_ICON_COPY = fvIcon('content_copy');
  const FV_ICON_CHECK = fvIcon('check');
  const FV_ICON_SAVE = fvIcon('save');
  const FV_ICON_DISCARD = fvIcon('undo');
  const FV_ICON_CLOSE = fvIcon('close');
  const FV_ICON_RENAME = fvIcon('drive_file_rename');
  const FV_ICON_UPLOAD = fvIcon('upload_file');
  const FV_ICON_FILE_PLUS = fvIcon('note_add');
  const FV_ICON_FOLDER_PLUS = fvIcon('create_new_folder');
  const FV_ICON_DELETE = fvIcon('delete');

  const navBtns = document.createElement('div');
  navBtns.className = 'fv-nav-btns';
  const backBtn = document.createElement('button');
  backBtn.className = 'fv-nav-btn';
  backBtn.setAttribute('aria-label', 'Back');
  backBtn.innerHTML = FV_ICON_CHEVRON_LEFT;
  const fwdBtn = document.createElement('button');
  fwdBtn.className = 'fv-nav-btn';
  fwdBtn.setAttribute('aria-label', 'Forward');
  fwdBtn.innerHTML = FV_ICON_CHEVRON_RIGHT;
  const homeBtn = document.createElement('button');
  homeBtn.className = 'fv-nav-btn';
  homeBtn.setAttribute('aria-label', 'File roots');
  homeBtn.title = 'File roots';
  homeBtn.innerHTML = FV_ICON_HOME;
  navBtns.append(backBtn, fwdBtn, homeBtn);

  const breadcrumb = document.createElement('div');
  breadcrumb.id = 'file-modal-breadcrumb';
  let breadcrumbPath;

  const actions = document.createElement('div');
  actions.className = 'fv-header-actions';
  const previewBtn = document.createElement('button');
  previewBtn.className = 'fv-action-btn';
  previewBtn.title = 'Preview';
  previewBtn.setAttribute('aria-label', 'Preview');
  previewBtn.innerHTML = FV_ICON_EXTERNAL_LINK;
  const editBtn = document.createElement('button');
  editBtn.className = 'fv-action-btn';
  editBtn.title = 'Edit file';
  editBtn.setAttribute('aria-label', 'Edit file');
  editBtn.innerHTML = FV_ICON_PENCIL;
  editBtn.hidden = true;
  const historyBtn = document.createElement('button');
  historyBtn.className = 'fv-action-btn';
  historyBtn.title = 'Edit history';
  historyBtn.setAttribute('aria-label', 'Edit history');
  historyBtn.innerHTML = FV_ICON_HISTORY;
  historyBtn.hidden = true;
  const renameBtn = document.createElement('button');
  renameBtn.className = 'fv-action-btn';
  renameBtn.title = 'Rename';
  renameBtn.setAttribute('aria-label', 'Rename');
  renameBtn.innerHTML = FV_ICON_RENAME;
  renameBtn.hidden = true;
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'fv-action-btn fv-danger-btn';
  deleteBtn.title = 'Delete file';
  deleteBtn.setAttribute('aria-label', 'Delete file');
  deleteBtn.innerHTML = FV_ICON_DELETE;
  deleteBtn.hidden = true;
  const newFileBtn = document.createElement('button');
  newFileBtn.className = 'fv-action-btn';
  newFileBtn.title = 'Create file';
  newFileBtn.setAttribute('aria-label', 'Create file');
  newFileBtn.innerHTML = FV_ICON_FILE_PLUS;
  newFileBtn.hidden = true;
  const newFolderBtn = document.createElement('button');
  newFolderBtn.className = 'fv-action-btn';
  newFolderBtn.title = 'Add folder';
  newFolderBtn.setAttribute('aria-label', 'Add folder');
  newFolderBtn.innerHTML = FV_ICON_FOLDER_PLUS;
  newFolderBtn.hidden = true;
  const uploadBtn = document.createElement('button');
  uploadBtn.className = 'fv-action-btn';
  uploadBtn.title = 'Upload file';
  uploadBtn.setAttribute('aria-label', 'Upload file');
  uploadBtn.innerHTML = FV_ICON_UPLOAD;
  uploadBtn.hidden = true;
  if (pickOpts) uploadBtn.classList.add('fv-action-btn-attention');
  const uploadInput = document.createElement('input');
  uploadInput.type = 'file';
  uploadInput.multiple = true;
  uploadInput.hidden = true;
  const saveBtn = document.createElement('button');
  saveBtn.className = 'fv-action-btn fv-edit-action-btn fv-save-btn';
  saveBtn.type = 'button';
  saveBtn.title = 'Save';
  saveBtn.setAttribute('aria-label', 'Save');
  saveBtn.innerHTML = FV_ICON_SAVE;
  saveBtn.hidden = true;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'fv-action-btn fv-edit-action-btn fv-cancel-btn';
  cancelBtn.type = 'button';
  cancelBtn.title = 'Discard changes';
  cancelBtn.setAttribute('aria-label', 'Discard changes');
  cancelBtn.innerHTML = FV_ICON_DISCARD;
  cancelBtn.hidden = true;
  const copyBtn = document.createElement('button');
  copyBtn.className = 'fv-action-btn';
  copyBtn.title = 'Copy path';
  copyBtn.setAttribute('aria-label', 'Copy path');
  copyBtn.innerHTML = FV_ICON_COPY;
  const closeBtn = document.createElement('button');
  closeBtn.id = 'file-modal-close';
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.innerHTML = FV_ICON_CLOSE;
  actions.append(newFolderBtn, newFileBtn, uploadBtn, previewBtn, historyBtn, editBtn, renameBtn, deleteBtn, cancelBtn, saveBtn, copyBtn, closeBtn);

  // edit toolbar (shown only in edit mode, directly below the file viewer header)
  const editToolbar = document.createElement('div');
  editToolbar.className = 'fv-edit-toolbar';
  editToolbar.hidden = true;
  const editStatus = document.createElement('span');
  editStatus.className = 'fv-edit-status';
  const editTools = document.createElement('div');
  editTools.className = 'fv-edit-tools';
  const { dom: sharedTools, findInput, lineInput } = createEditorSearchControls({
    initialSearch,
    find: direction => findInEditor(direction),
    reset: () => { _editFindPos = -1; },
    go: value => moveEditorToLine(value, true),
  });
  editTools.append(...sharedTools.childNodes);
  const findPopover = document.createElement('div');
  findPopover.className = 'fv-edit-find-popover';
  findPopover.hidden = true;
  editToolbar.append(editTools, editStatus);

  header.append(navBtns, breadcrumb, actions);

  const pickHint = document.createElement('p');
  pickHint.className = 'fv-roots-hint fv-roots-hint-pick';
  pickHint.textContent = 'Select a file to attach it as context, or upload a new one.';
  pickHint.hidden = !pickOpts;

  const pickTmpRow = document.createElement('p');
  pickTmpRow.className = 'fv-roots-hint fv-pick-tmp-row';
  pickTmpRow.hidden = true;
  const pickTmpLink = document.createElement('a');
  pickTmpLink.href = '#';
  pickTmpLink.textContent = 'Go to /tmp →';
  pickTmpLink.addEventListener('click', e => {
    e.preventDefault();
    navigate('/tmp');
  });
  pickTmpRow.appendChild(pickTmpLink);
  let tmpDirectoryPath = null;
  function updatePickTmpShortcut() {
    pickTmpRow.hidden = !tmpDirectoryPath || path === '/tmp' || path === tmpDirectoryPath;
  }
  if (pickOpts) {
    fetch('/localfile?' + new URLSearchParams({ path: '/tmp' }))
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data?.type !== 'directory') return;
        tmpDirectoryPath = data.path;
        updatePickTmpShortcut();
      })
      .catch(() => {});
  }

  const body = document.createElement('div');
  body.id = 'file-modal-body';
  body.textContent = 'Loading…';

  const pathModal = document.createElement('div');
  pathModal.className = 'fv-path-modal';
  pathModal.hidden = true;
  const pathModalBox = document.createElement('form');
  pathModalBox.className = 'fv-path-modal-box';
  const pathModalHeader = document.createElement('div');
  pathModalHeader.className = 'fv-path-modal-header';
  const pathModalTitle = document.createElement('span');
  pathModalTitle.className = 'settings-label';
  const pathModalClose = document.createElement('button');
  pathModalClose.type = 'button';
  pathModalClose.className = 'fv-path-modal-close';
  pathModalClose.textContent = '✕';
  pathModalHeader.append(pathModalTitle, pathModalClose);
  const pathModalBody = document.createElement('div');
  pathModalBody.className = 'fv-path-modal-body';
  const pathModalInput = document.createElement('input');
  pathModalInput.type = 'text';
  pathModalInput.spellcheck = false;
  pathModalInput.autocomplete = 'off';
  pathModalInput.setAttribute('aria-label', 'Destination path');
  const pathModalHint = document.createElement('div');
  pathModalHint.className = 'fv-path-modal-hint';
  pathModalHint.textContent = 'Edit the filename or destination path.';
  const pathModalError = document.createElement('div');
  pathModalError.className = 'fv-path-modal-error';
  pathModalBody.append(pathModalInput, pathModalHint, pathModalError);
  const pathModalFooter = document.createElement('div');
  pathModalFooter.className = 'fv-path-modal-footer';
  const pathModalCancel = document.createElement('button');
  pathModalCancel.type = 'button';
  pathModalCancel.textContent = 'Cancel';
  const pathModalConfirm = document.createElement('button');
  pathModalConfirm.type = 'submit';
  pathModalConfirm.textContent = 'Rename';
  pathModalFooter.append(pathModalCancel, pathModalConfirm);
  pathModalBox.append(pathModalHeader, pathModalBody, pathModalFooter);
  pathModal.appendChild(pathModalBox);

  box.append(header, pickHint, pickTmpRow, editToolbar, body, uploadInput, pathModal);
  if (!isInline) {
    modal.appendChild(box);
    document.body.appendChild(modal);
  }

  // ── Navigation ───────────────────────────────────────────────────────────────
  function navigate(newPath, newLine = null, newEndLine = null, newFragment = '') {
    exitEditMode();
    _historyOpen = false;
    historyBtn.style.opacity = '';
    editToolbar.hidden = true;
    navHistory.splice(navigation.index + 1);
    navHistory.push({
      path: newPath, line: newLine, endLine: newEndLine, fragment: newFragment,
      preview: documentPreview(newPath, newLine),
    });
    navigation.index = navHistory.length - 1;
    applyHistoryEntry(navHistory[navigation.index]);
    persistLocation();
  }

  function persistLocation() {
    if (!viewerOpts?.persistKey) return;
    const key = 'squid_fv_last_path_' + viewerOpts.persistKey;
    if (path) localStorage.setItem(key, path);
    else localStorage.removeItem(key);
  }

  function updatePreviewButtonLabel() {
    if (_isMarkdownPath(path || '')) {
      previewBtn.title = markdownPreview ? 'Show Markdown source' : 'Preview Markdown';
      previewBtn.setAttribute('aria-label', previewBtn.title);
      previewBtn.innerHTML = markdownPreview ? FV_ICON_SOURCE : FV_ICON_EXTERNAL_LINK;
      return;
    }
    previewBtn.title = webPreview ? 'Show source' : 'Preview';
    previewBtn.setAttribute('aria-label', previewBtn.title);
    previewBtn.innerHTML = webPreview ? FV_ICON_SOURCE : FV_ICON_EXTERNAL_LINK;
  }

  function updateNav() {
    updatePickTmpShortcut();
    const wasAtPathEnd = breadcrumb.scrollWidth - breadcrumb.clientWidth - breadcrumb.scrollLeft <= 1;
    backBtn.disabled = navigation.index === 0;
    fwdBtn.disabled = navigation.index === navHistory.length - 1;
    homeBtn.disabled = !path;
    if (!path) {
      pathKind = 'roots';
      pathIsText = false;
      fileText = '';
      markdownPreview = false;
      webPreview = false;
      previewBtn.hidden = true;
      editBtn.hidden = true;
      historyBtn.hidden = true;
      renameBtn.hidden = true;
      newFileBtn.hidden = true;
      newFolderBtn.hidden = true;
      uploadBtn.hidden = true;
      copyBtn.hidden = true;
      deleteBtn.hidden = true;
      breadcrumb.textContent = 'Files';
      breadcrumbPath = null;
      return;
    }
    copyBtn.hidden = false;
    const isFile = pathKind === 'file';
    const isDirectory = pathKind === 'directory';
    newFileBtn.hidden = !isDirectory;
    newFolderBtn.hidden = !isDirectory;
    uploadBtn.hidden = !isDirectory;
    renameBtn.hidden = false;
    deleteBtn.hidden = !isFile;
    previewBtn.hidden = !isFile || !_isWebPreviewPath(path);
    updatePreviewButtonLabel();
    const isText = isFile && (pathIsText || _isTextPath(path));
    editBtn.hidden = !isText;
    historyBtn.hidden = !isText;
    if (breadcrumbPath === path) {
      if (wasAtPathEnd) breadcrumb.scrollLeft = breadcrumb.scrollWidth;
      return;
    }
    breadcrumbPath = path;
    breadcrumb.innerHTML = '';
    const parts = path.split('/').filter(Boolean);
    const addSep = () => {
      const s = document.createElement('span');
      s.className = 'fv-crumb-sep';
      s.textContent = '/';
      breadcrumb.appendChild(s);
    };
    const addCrumb = (label, crumbPath) => {
      const isLast = crumbPath === null;
      const el = document.createElement(isLast ? 'span' : 'a');
      el.className = 'fv-crumb' + (isLast ? ' fv-crumb-current' : '');
      el.textContent = label;
      if (isLast) {
        el.setAttribute('aria-current', 'location');
      } else {
        el.href = '#';
        if (crumbPath === '/') el.setAttribute('aria-label', 'Root directory');
        el.addEventListener('click', e => { e.preventDefault(); navigate(crumbPath); });
      }
      breadcrumb.appendChild(el);
    };
    addCrumb('/', parts.length ? '/' : null);
    parts.forEach((part, i) => {
      if (i > 0) addSep();
      const isLast = i === parts.length - 1;
      addCrumb(part, isLast ? null : '/' + parts.slice(0, i + 1).join('/'));
    });
    breadcrumb.scrollLeft = breadcrumb.scrollWidth;
  }

  // ── Events ───────────────────────────────────────────────────────────────────
  function applyHistoryEntry(entry) {
    ({ path, line, endLine, fragment = '' } = entry);
    webPreview = entry.preview === 'web';
    markdownPreview = entry.preview === 'markdown';
    pathKind = path ? null : 'roots';
    pathIsText = false;
    fileText = '';
    updateNav();
    loadFile();
  }

  function pushFilePreviewHistory() {
    if (isMobileViewport() && history.pushState) {
      const state = (history.state && typeof history.state === 'object') ? history.state : {};
      history.pushState({ ...state, squidView: currentView, squidFilePreview: true }, '', location.href);
      pushedFilePreviewHistory = true;
    }
  }

  function goFileHistory(delta) {
    const nextIdx = navigation.index + delta;
    if (nextIdx < 0 || nextIdx >= navHistory.length) return false;
    exitEditMode();
    navigation.index = nextIdx;
    applyHistoryEntry(navHistory[navigation.index]);
    if (!documentViewer && delta > 0 && webPreview) pushFilePreviewHistory();
    if (viewerOpts?.navigation) persistLocation();
    return true;
  }

  backBtn.addEventListener('click', () => {
    if (navigation.index > 0) {
      if (!documentViewer && webPreview && isMobileViewport() && history.state?.squidFilePreview) {
        history.back();
        return;
      }
      goFileHistory(-1);
    }
  });
  fwdBtn.addEventListener('click', () => {
    if (navigation.index < navHistory.length - 1) {
      goFileHistory(1);
    }
  });
  homeBtn.addEventListener('click', () => {
    if (path) navigate(null);
  });
  previewBtn.addEventListener('click', () => {
    if (documentViewer) {
      const entry = navHistory[navigation.index];
      entry.preview = webPreview || markdownPreview ? undefined : _isMarkdownPath(path) ? 'markdown' : 'web';
      applyHistoryEntry(entry);
      return;
    }
    if (_isMarkdownPath(path || '')) {
      markdownPreview = !markdownPreview;
      if (markdownPreview) {
        editToolbar.hidden = true;
        _renderMarkdownFilePreview(body, fileText);
      } else {
        _renderFileViewer(body, fileText, line, endLine, path, changedLines);
        showFileViewToolbar();
      }
      updatePreviewButtonLabel();
      return;
    }
    if (webPreview) {
      if (isMobileViewport() && history.state?.squidFilePreview) history.back();
      else goFileHistory(-1);
      return;
    }
    navHistory.splice(navigation.index + 1);
    navHistory.push({ path, line, endLine, preview: 'web' });
    navigation.index = navHistory.length - 1;
    webPreview = true;
    updateNav();
    editToolbar.hidden = true;
    _renderWebFilePreview(body, path);
    pushFilePreviewHistory();
  });
  copyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(path).then(() => {
      copyBtn.innerHTML = FV_ICON_CHECK;
      setTimeout(() => { copyBtn.innerHTML = FV_ICON_COPY; }, 1500);
    });
  });

  let _pathModalResolve = null;
  function closePathModal(value = null) {
    pathModal.hidden = true;
    pathModalError.textContent = '';
    const resolve = _pathModalResolve;
    _pathModalResolve = null;
    if (resolve) resolve(value);
  }

  function openPathModal({ title, value, confirmLabel, hint, mode = 'input', danger = false }) {
    const isInput = mode === 'input';
    pathModalTitle.textContent = title;
    pathModalInput.hidden = !isInput;
    pathModalInput.value = isInput ? (value || '') : '';
    pathModalCancel.hidden = mode === 'alert';
    pathModalConfirm.textContent = confirmLabel || (mode === 'alert' ? 'OK' : mode === 'confirm' ? 'Confirm' : 'Save');
    pathModalConfirm.classList.toggle('fv-path-modal-confirm-danger', !!danger);
    pathModalHint.textContent = hint || (isInput ? 'Edit the filename or destination path.' : '');
    pathModalError.textContent = '';
    pathModal.hidden = false;
    requestAnimationFrame(() => {
      if (isInput) { pathModalInput.focus(); pathModalInput.select(); }
      else pathModalConfirm.focus();
    });
    return new Promise(resolve => { _pathModalResolve = resolve; });
  }

  pathModal.addEventListener('mousedown', e => {
    if (e.target === pathModal) closePathModal(null);
  });
  pathModalBox.addEventListener('mousedown', e => e.stopPropagation());
  pathModalClose.addEventListener('click', () => closePathModal(null));
  pathModalCancel.addEventListener('click', () => closePathModal(null));
  pathModalBox.addEventListener('submit', e => {
    e.preventDefault();
    if (pathModalInput.hidden) { closePathModal(true); return; }
    const value = pathModalInput.value.trim();
    if (!value) {
      pathModalError.textContent = 'Destination is required.';
      return;
    }
    closePathModal(value);
  });
  pathModalInput.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePathModal(null);
    }
  });

  async function createLocalChild(kind) {
    if (pathKind !== 'directory') return;
    const name = await openPathModal({
      title: kind === 'folder' ? 'New folder' : 'New file',
      value: '',
      confirmLabel: 'Create',
      hint: `Enter a name for the new ${kind === 'folder' ? 'folder' : 'file'}.`,
    });
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const endpoint = kind === 'folder' ? '/localfile/create-folder' : '/localfile/create-file';
    const btn = kind === 'folder' ? newFolderBtn : newFileBtn;
    btn.disabled = true;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: path, name: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Create failed');
      navigate(data.path);
    } catch (err) {
      await openPathModal({ title: 'Create failed', mode: 'alert', hint: err.message || 'Create failed' });
    } finally {
      btn.disabled = false;
    }
  }
  async function renameLocalPath(targetPath, currentName, afterRename = null) {
    const dest = await openPathModal({
      title: 'Rename or move',
      value: targetPath,
      confirmLabel: 'Rename',
    });
    if (dest == null) return;
    const trimmed = dest.trim();
    if (!trimmed || trimmed === targetPath || trimmed === currentName) return;
    const body = trimmed.includes('/') || trimmed.startsWith('~')
      ? { path: targetPath, to_path: trimmed }
      : { path: targetPath, name: trimmed };
    try {
      const res = await fetch('/localfile/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Rename failed');
      if (afterRename) afterRename(data.path);
      else navigate(data.path);
    } catch (err) {
      await openPathModal({ title: 'Rename failed', mode: 'alert', hint: err.message || 'Rename failed' });
    }
  }
  async function deleteLocalFile(targetPath, name, afterDelete = null) {
    const confirmed = await openPathModal({
      title: 'Delete',
      mode: 'confirm',
      confirmLabel: 'Delete',
      hint: `Delete ${name}? This can't be undone.`,
      danger: true,
    });
    if (!confirmed) return;
    try {
      const res = await fetch('/localfile/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Delete failed');
      removeAttachedFilePath(data.path || targetPath);
      if (afterDelete) afterDelete();
      else navigate(targetPath.split('/').slice(0, -1).join('/') || null);
    } catch (err) {
      await openPathModal({ title: 'Delete failed', mode: 'alert', hint: err.message || 'Delete failed' });
    }
  }
  async function uploadLocalFiles(parentPath, files, setStatus) {
    const uploadFiles = Array.from(files || []).filter(file => file?.name);
    if (!uploadFiles.length) return [];
    if (uploadBtn.disabled) throw new Error('An upload is already in progress');
    uploadBtn.disabled = true;
    uploadBtn.classList.add('fv-uploading');
    uploadBtn.setAttribute('aria-label', 'Uploading files');
    uploadBtn.title = 'Uploading files…';
    uploadBtn.innerHTML = fvIcon('progress_activity');
    try {
      const uploadedPaths = [];
      for (let i = 0; i < uploadFiles.length; i++) {
        const file = uploadFiles[i];
        setStatus?.(`Uploading ${i + 1}/${uploadFiles.length}: ${file.name}`);
        const res = await fetch('/localfile/upload?' + new URLSearchParams({ parent: parentPath, name: file.name }), {
          method: 'POST',
          body: file,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Upload failed: ${file.name}`);
        uploadedPaths.push(data.path);
      }
      setStatus?.('Upload complete');
      loadFile();
      return uploadedPaths;
    } catch (err) {
      setStatus?.(err.message || 'Upload failed');
      throw err;
    } finally {
      uploadBtn.disabled = false;
      uploadBtn.classList.remove('fv-uploading');
      uploadBtn.setAttribute('aria-label', 'Upload file');
      uploadBtn.title = 'Upload file';
      uploadBtn.innerHTML = FV_ICON_UPLOAD;
    }
  }
  async function uploadAndMaybePick(parentPath, files, setStatus) {
    const uploadedPaths = await uploadLocalFiles(parentPath, files, setStatus);
    if (pickOpts && uploadedPaths.length) {
      uploadedPaths.forEach(p => pickOpts.onPick(p));
      // uploadLocalFiles() reloads the listing above, which replaces the status
      // node — read setDirUploadStatus fresh instead of the (now stale) setStatus.
      setDirUploadStatus?.(`Added ${uploadedPaths.length} file${uploadedPaths.length === 1 ? '' : 's'} to context`);
      setTimeout(closeModal, 900);
    }
  }
  newFolderBtn.addEventListener('click', () => createLocalChild('folder'));
  newFileBtn.addEventListener('click', () => createLocalChild('file'));
  uploadBtn.addEventListener('click', () => uploadInput.click());
  uploadInput.addEventListener('change', async () => {
    if (pathKind !== 'directory' || !uploadInput.files?.length) return;
    try {
      await uploadAndMaybePick(path, uploadInput.files, setDirUploadStatus);
    } catch (err) {
      await openPathModal({ title: 'Upload failed', mode: 'alert', hint: err.message || 'Upload failed' });
    } finally {
      uploadInput.value = '';
      uploadBtn.disabled = false;
    }
  });
  renameBtn.addEventListener('click', () => {
    if (!path) return;
    renameLocalPath(path, path.split('/').filter(Boolean).pop() || path);
  });
  deleteBtn.addEventListener('click', () => {
    if (!path || pathKind !== 'file') return;
    deleteLocalFile(path, path.split('/').filter(Boolean).pop() || path);
  });
  let escHandler;
  const closeModal = ({ fromHistory = false } = {}) => {
    const restoreHistory = !fromHistory && pushedFileViewerHistory && history.state?.squidFileViewer
      && (documentViewer || isMobileViewport());
    if (restoreHistory && !documentViewer) {
      history.back();
      return;
    }
    fileViewerLoads.get(box)?.abort();
    if (!isInline) modal.remove();
    viewerOpts?.trigger?.focus({ preventScroll: true });
    if (escHandler) document.removeEventListener('keydown', escHandler);
    if (restoreHistory) {
      _closingDocumentViewerHistory = true;
      history.back();
    }
    _fvNavigate = null;
    _fvHandlePopState = null;
  };
  closeBtn.hidden = isInline;
  closeBtn.addEventListener('click', closeModal);
  if (!isInline) {
    modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
    escHandler = e => {
      if (!modal.isConnected) {
        document.removeEventListener('keydown', escHandler);
        return;
      }
      if (e.key === 'Escape' && !pathModal.hidden) {
        closePathModal(null);
        return;
      }
      if (e.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', escHandler);
  }

  // ── Edit mode ────────────────────────────────────────────────────────────────
  let _editOriginal = null;
  let _editFindPos = -1;
  let _editFindCleanup = null;
  let _editFindAnchor = null;

  function updateEditDirtyState() {
    const view = body._cmView;
    const dirty = !!view && view.state.doc.toString() !== _editOriginal;
    saveBtn.disabled = !dirty;
    editStatus.textContent = dirty ? 'Unsaved changes' : 'No changes';
  }

  function positionFindPopover(clientX = null, clientY = null) {
    if (!body._cmView || findPopover.hidden) return;
    const bodyRect = body.getBoundingClientRect();
    const popRect = findPopover.getBoundingClientRect();
    const gap = 10;
    const fallbackX = bodyRect.width - popRect.width - gap;
    const fallbackY = gap;
    let x = clientX == null ? fallbackX : clientX - bodyRect.left + gap;
    let y = clientY == null ? fallbackY : clientY - bodyRect.top + gap;
    x = Math.max(gap, Math.min(x, bodyRect.width - popRect.width - gap));
    y = Math.max(gap, Math.min(y, bodyRect.height - popRect.height - gap));
    findPopover.style.transform = `translate(${x}px, ${y}px)`;
  }

  function showFindPopover(clientX = null, clientY = null) {
    _editFindAnchor = clientX == null || clientY == null ? null : { clientX, clientY };
    if (!findPopover.contains(editTools)) findPopover.appendChild(editTools);
    if (!findPopover.isConnected) body.appendChild(findPopover);
    findPopover.hidden = false;
    requestAnimationFrame(() => positionFindPopover(clientX, clientY));
  }

  function shouldFloatEditTools() {
    return false;
  }

  function showFindPopoverAtPos(pos) {
    if (!shouldFloatEditTools()) {
      dockFindTools();
      return;
    }
    const view = body._cmView;
    const coords = typeof view?.coordsAtPos === 'function' ? view.coordsAtPos(pos) : null;
    if (coords) showFindPopover(coords.right || coords.left, coords.bottom || coords.top);
    else showFindPopover();
  }

  function dockFindTools() {
    if (!editToolbar.contains(editTools)) editToolbar.insertBefore(editTools, editStatus);
    findPopover.hidden = true;
  }

  function teardownFindPopover() {
    if (_editFindCleanup) _editFindCleanup();
    _editFindCleanup = null;
    _editFindAnchor = null;
    dockFindTools();
  }

  function _fvHighlightViewLine(lineNo) {
    const rows = body.querySelectorAll('.fv-line');
    rows.forEach(r => r.classList.remove('fv-target'));
    const row = rows[lineNo - 1];
    if (row) {
      row.classList.add('fv-target');
      row.scrollIntoView({ block: 'center' });
    }
    return row;
  }

  function moveEditorToLine(lineNo, floatTools = false) {
    const view = body._cmView;
    if (!view) {
      const rows = body.querySelectorAll('.fv-line');
      if (!rows.length) return;
      const target = Math.min(Math.max(parseInt(lineNo, 10) || 1, 1), rows.length);
      _fvHighlightViewLine(target);
      lineInput.value = String(target);
      editStatus.textContent = `Line ${target}`;
      return;
    }
    const doc = view.state.doc;
    const total = doc.lines || String(doc).split('\n').length;
    const target = Math.min(Math.max(parseInt(lineNo, 10) || 1, 1), total);
    const info = doc.line(target);
    view.dispatch({ selection: { anchor: info.from }, scrollIntoView: true });
    lineInput.value = String(target);
    editStatus.textContent = `Line ${target}`;
    if (floatTools) showFindPopoverAtPos(info.from);
    view.focus();
  }

  function findInEditor(dir = 1) {
    const view = body._cmView;
    const query = findInput.value;
    if (!query) return;
    if (!view) {
      const rows = Array.from(body.querySelectorAll('.fv-line'));
      const total = rows.length;
      if (!total) return;
      const needle = query.toLowerCase();
      const start = _editFindPos >= 0 && _editFindPos < total ? _editFindPos : (dir < 0 ? 0 : total - 1);
      for (let step = 1; step <= total; step++) {
        const idx = ((start + dir * step) % total + total) % total;
        const text = rows[idx].querySelector('.fv-code')?.textContent || '';
        if (text.toLowerCase().includes(needle)) {
          _editFindPos = idx;
          _fvHighlightViewLine(idx + 1);
          lineInput.value = String(idx + 1);
          editStatus.textContent = `Match on line ${idx + 1}`;
          return;
        }
      }
      editStatus.textContent = 'No matches';
      return;
    }
    const text = view.state.doc.toString();
    const haystack = text.toLowerCase();
    const needle = query.toLowerCase();
    const current = view.state.selection?.main?.to ?? _editFindPos;
    let pos = dir < 0
      ? haystack.lastIndexOf(needle, Math.max(0, current - needle.length - 1))
      : haystack.indexOf(needle, Math.max(0, current));
    if (pos < 0) pos = dir < 0 ? haystack.lastIndexOf(needle) : haystack.indexOf(needle);
    if (pos < 0) {
      editStatus.textContent = 'No matches';
      return;
    }
    _editFindPos = pos;
    view.dispatch({ selection: { anchor: pos, head: pos + query.length }, scrollIntoView: true });
    const foundLine = view.state.doc.lineAt(pos).number;
    lineInput.value = String(foundLine);
    editStatus.textContent = `Match on line ${foundLine}`;
    showFindPopoverAtPos(pos);
    view.focus();
  }

  function showFileViewToolbar() {
    findInput.value = initialSearch;
    _editFindPos = initialSearch && line ? Math.max(0, (parseInt(line, 10) || 1) - 1) : -1;
    lineInput.value = line ? String(line) : '';
    editStatus.textContent = initialSearch ? `Find: ${initialSearch}` : '';
    editToolbar.hidden = false;
  }

  async function enterEditMode(text, signal) {
    if (!window._cm) {
      editBtn.textContent = '…';
      const ok = await (window.loadCodeMirror?.() || Promise.resolve(false));
      editBtn.innerHTML = FV_ICON_PENCIL;
      if (signal.aborted) return;
      if (!ok) {
        body.innerHTML = '';
        body.style.padding = '1rem';
        body.textContent = 'Editor unavailable — esm.sh could not be reached. Check your internet connection.';
        return;
      }
    }
    const { EditorView, EditorState, basicSetup, oneDark, atomOneDarkHighlight, LANGS } = window._cm;

    _editOriginal = text;
    body.innerHTML = '';
    body.style.display = 'flex';
    body.style.flexDirection = 'column';
    body.style.padding = '0';
    body.style.overflow = 'hidden';

    const ext = _languageExtForPath(path);
    const lang = LANGS[ext]?.();
    const extensions = [basicSetup, oneDark, EditorView.updateListener.of(update => {
      if (update.docChanged) updateEditDirtyState();
    })];
    if (atomOneDarkHighlight) extensions.push(atomOneDarkHighlight);
    if (lang) extensions.push(lang);

    const state = EditorState.create({ doc: text, extensions });
    const view = new EditorView({ state, parent: body });
    body._cmView = view;

    box.classList.add('fv-editing');
    previewBtn.hidden = true;
    editToolbar.hidden = false;
    editBtn.hidden = true;
    historyBtn.hidden = true;
    renameBtn.hidden = true;
    cancelBtn.hidden = false;
    saveBtn.hidden = false;
    editStatus.textContent = 'No changes';
    findInput.value = initialSearch;
    _editFindPos = -1;
    lineInput.value = line ? String(line) : '';
    saveBtn.disabled = true;
    const reposition = () => {
      if (_editFindAnchor) positionFindPopover(_editFindAnchor.clientX, _editFindAnchor.clientY);
      else positionFindPopover();
    };
    window.addEventListener('resize', reposition);
    _editFindCleanup = () => {
      window.removeEventListener('resize', reposition);
    };
    view.focus();
    if (line) moveEditorToLine(line);
  }

  function exitEditMode() {
    teardownFindPopover();
    if (body._cmView) { body._cmView.destroy(); body._cmView = null; }
    _editOriginal = null;
    box.classList.remove('fv-editing');
    _editFindPos = -1;
    body.style.display = '';
    body.style.flexDirection = '';
    body.style.padding = '';
    body.style.overflow = '';
    editToolbar.hidden = true;
    cancelBtn.hidden = true;
    saveBtn.hidden = true;
    const isText = pathKind === 'file' && path ? (pathIsText || _isTextPath(path)) : false;
    editBtn.hidden = !isText;
    historyBtn.hidden = !isText;
    renameBtn.hidden = !path;
    deleteBtn.hidden = pathKind !== 'file';
    newFileBtn.hidden = pathKind !== 'directory';
    newFolderBtn.hidden = pathKind !== 'directory';
    uploadBtn.hidden = pathKind !== 'directory';
  }

  editBtn.addEventListener('click', async () => {
    const signal = fileViewerLoads.get(box)?.signal;
    if (!signal || signal.aborted) return;
    editBtn.disabled = true;
    try {
      const res = await fetch('/localfile?' + new URLSearchParams({ path, _t: Date.now() }), { signal });
      if (!res.ok) return;
      const text = await res.text();
      if (!signal.aborted) await enterEditMode(text, signal);
    } catch (error) {
      if (!signal.aborted) console.error('Unable to load file for editing', error);
    } finally {
      editBtn.disabled = false;
    }
  });

  cancelBtn.addEventListener('click', () => {
    exitEditMode();
    loadFile();
  });


  saveBtn.addEventListener('click', async () => {
    const view = body._cmView;
    if (!view) return;
    saveBtn.disabled = true;
    editStatus.textContent = 'Saving…';
    try {
      const res = await fetch('/localfile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content: view.state.doc.toString() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      if (!box.isConnected || body._cmView !== view) return;
      exitEditMode();
      loadFile();
    } catch (err) {
      if (!box.isConnected || body._cmView !== view) return;
      editStatus.textContent = err.message || 'Save failed';
      saveBtn.disabled = false;
    }
  });

  // ── History panel ────────────────────────────────────────────────────────────
  let _historyOpen = false;

  function renderTextDiff(container, before, after) {
    const beforeLines = String(before ?? '').split('\n');
    const afterLines = String(after ?? '').split('\n');
    const m = beforeLines.length;
    const n = afterLines.length;
    const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = beforeLines[i] === afterLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      const el = document.createElement('div');
      if (i < m && j < n && beforeLines[i] === afterLines[j]) {
        el.className = 'diff-line';
        el.textContent = '  ' + beforeLines[i++];
        j++;
      } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1]?.[j])) {
        el.className = 'diff-line diff-add';
        el.textContent = '+ ' + afterLines[j++];
      } else {
        el.className = 'diff-line diff-remove';
        el.textContent = '- ' + beforeLines[i++];
      }
      container.appendChild(el);
    }
  }

  async function openHistoryPanel() {
    fileViewerLoads.get(box)?.abort();
    const controller = new AbortController();
    fileViewerLoads.set(box, controller);
    const { signal } = controller;
    _historyOpen = true;
    historyBtn.style.opacity = '1';
    body.textContent = 'Loading…';
    let data;
    try {
      const res = await fetch('/localfile/history?' + new URLSearchParams({ path }), { signal });
      if (!res.ok) throw new Error('Could not load edit history.');
      data = await res.json();
    } catch (err) {
      if (!signal.aborted) showLoadError(body, 'edit history', openHistoryPanel, err.message, { local: true });
      return;
    }
    if (signal.aborted) return;
    body.innerHTML = '';
    const panel = document.createElement('div');
    panel.className = 'fv-history-panel';
    const list = document.createElement('div');
    list.className = 'fv-history-list';
    if (!data.history?.length) {
      const empty = document.createElement('div');
      empty.className = 'fv-history-empty';
      empty.textContent = 'No edit history for this file.';
      list.appendChild(empty);
    } else {
      data.history.forEach(item => {
        const row = document.createElement('div');
        row.className = 'fv-history-item';
        const meta = document.createElement('div');
        meta.className = 'fv-history-meta';
        const time = document.createElement('span');
        time.className = 'fv-history-time';
        time.textContent = item.edited_at.replace('T', ' ').replace('Z', ' UTC');
        const rowActions = document.createElement('div');
        rowActions.className = 'fv-history-actions';
        const diffBtn = document.createElement('button');
        diffBtn.className = 'fv-history-diff-btn';
        diffBtn.textContent = 'Show diff';
        const btn = document.createElement('button');
        btn.className = 'fv-history-revert-btn';
        btn.textContent = 'Revert to this';
        const diffWrap = document.createElement('div');
        diffWrap.className = 'fv-history-diff';
        diffWrap.hidden = true;
        const diffScroll = document.createElement('div');
        diffScroll.className = 'diff-scroll';
        renderTextDiff(diffScroll, item.before, item.after);
        diffWrap.appendChild(diffScroll);
        diffBtn.addEventListener('click', () => {
          diffWrap.hidden = !diffWrap.hidden;
          diffBtn.textContent = diffWrap.hidden ? 'Show diff' : 'Hide diff';
        });
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Reverting…';
          try {
            const r = await fetch('/localfile/revert-edit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ edit_id: item.id }),
            });
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || 'Revert failed');
            if (!signal.aborted) closeHistoryPanel();
          } catch (err) {
            btn.textContent = err.message || 'Failed';
          }
        });
        meta.appendChild(time);
        rowActions.append(diffBtn, btn);
        meta.appendChild(rowActions);
        row.append(meta, diffWrap);
        list.appendChild(row);
      });
    }
    panel.appendChild(list);
    body.appendChild(panel);
  }

  function closeHistoryPanel() {
    _historyOpen = false;
    historyBtn.style.opacity = '';
    loadFile();
  }

  historyBtn.addEventListener('click', () => {
    if (_historyOpen) { closeHistoryPanel(); } else { openHistoryPanel(); }
  });

  _fvNavigate = navigate;
  _fvHandlePopState = () => {
    if (!documentViewer && webPreview && (!isInline || pushedFilePreviewHistory)) {
      pushedFilePreviewHistory = false;
      return goFileHistory(-1);
    }
    if (!isInline && document.getElementById('file-modal')) {
      closeModal({ fromHistory: true });
      return true;
    }
    return false;
  };
  if (!isInline && isMobileViewport() && history.pushState) {
    const state = (history.state && typeof history.state === 'object') ? history.state : {};
    history.pushState({ ...state, squidView: currentView, squidFileViewer: true }, '', location.href);
    pushedFileViewerHistory = true;
  }

  // ── Content ──────────────────────────────────────────────────────────────────
  function renderFileRoots(data) {
    body.classList.remove('fv-web-preview-body');
    body.innerHTML = '';
    const hint = document.createElement('p');
    hint.className = 'fv-roots-hint';
    hint.appendChild(document.createTextNode('Frequently visited directories from the YAML config. The file browser can reach any path you have OS access to, same as the agent. '));
    const configLink = document.createElement('a');
    configLink.href = '#';
    configLink.textContent = 'Edit YAML config →';
    configLink.addEventListener('click', e => {
      e.preventDefault();
      if (!isInline) modal.remove();
      _fvNavigate = null;
      _fvHandlePopState = null;
      navigateView('settings');
    });
    hint.appendChild(configLink);
    body.appendChild(hint);
    const roots = data.roots || [];
    if (!roots.length) {
      const empty = document.createElement('div');
      empty.className = 'fv-dir-empty';
      empty.textContent = 'No frequently visited directories configured';
      body.appendChild(empty);
      return;
    }
    const list = document.createElement('div');
    list.className = 'fv-dir-listing fv-root-listing';
    roots.forEach(root => {
      const a = document.createElement('a');
      a.className = 'fv-dir-entry fv-dir-entry--dir';
      a.href = '/localfile?' + new URLSearchParams({ path: root });
      a.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        navigate(root);
      });
      const nameSpan = document.createElement('span');
      nameSpan.className = 'fv-dir-name';
      nameSpan.textContent = root;
      a.appendChild(nameSpan);
      list.appendChild(a);
    });
    body.appendChild(list);
  }

  async function loadFileRoots(signal) {
    const rootsRes = await fetch('/config/localfile-roots', { signal });
    if (rootsRes.ok) return rootsRes.json();
    if (rootsRes.status !== 404) throw new Error('roots');
    const healthRes = await fetch('/health', { signal }).catch(() => null);
    if (healthRes?.ok) {
      const health = await healthRes.json();
      if (health.squid_home) _squidHome = health.squid_home;
      return { roots: _squidHome ? [_squidHome] : [] };
    }
    const error = new Error('Squid server API not available. Open the Squid server URL, not the static UI preview.');
    error.name = 'SquidApiUnavailable';
    throw error;
  }

  async function loadFile() {
    fileViewerLoads.get(box)?.abort();
    const controller = new AbortController();
    fileViewerLoads.set(box, controller);
    const { signal } = controller;
    if (isInline) clearLoadError('files');
    body.textContent = 'Loading…';
    try {
      if (!path) {
        pathKind = 'roots';
        pathIsText = false;
        webPreview = false;
        updateNav();
        const roots = await loadFileRoots(signal);
        if (!signal.aborted) renderFileRoots(roots);
        return;
      }
      const res = await fetch('/localfile?' + new URLSearchParams({ path, _t: Date.now() }), { signal });
      if (signal.aborted) return;
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (signal.aborted) return;
        showLoadError(body, 'files', () => loadFile(), errData.error || `Server returned ${res.status}. Try again.`);
        return;
      }
      const ct = res.headers.get('content-type') || '';
      const isImage = ct.startsWith('image/');
      const isVideo = ct.startsWith('video/');
      const isDocx = /\.docx$/i.test(path) && !ct.includes('application/json');
      if (isImage || isVideo || isDocx || (!ct.includes('text/') && !ct.includes('application/json') && !_isTextPath(path))) {
        if (!isDocx || isImage || isVideo) void res.body?.cancel().catch(() => {});
        pathKind = 'file';
        pathIsText = false;
        fileText = '';
        markdownPreview = false;
        updateNav();
        editToolbar.hidden = true;
        if (documentViewer && webPreview) _renderWebFilePreview(body, path, true, fragment);
        else if (isImage) _renderImageFilePreview(body, path);
        else if (isVideo) _renderVideoFilePreview(body, path);
        else if (isDocx) void _renderDocxFilePreview(body, path, res, signal);
        else _renderFilePreviewFallback(body, path);
        return;
      }
      const contentLength = Number(res.headers.get('content-length'));
      if (contentLength && contentLength > FV_MAX_PREVIEW_BYTES) {
        void res.body?.cancel().catch(() => {});
        pathKind = 'file';
        pathIsText = ct.includes('text/') || ct.includes('application/json');
        fileText = '';
        markdownPreview = false;
        updateNav();
        editToolbar.hidden = true;
        _renderFilePreviewFallback(body, path, contentLength);
        return;
      }
      const text = await res.text();
      if (signal.aborted) return;
      if (ct.includes('application/json')) {
        try {
          const data = JSON.parse(text);
          if (data.type === 'directory') {
            pathKind = 'directory';
            pathIsText = false;
            webPreview = false;
            if (data.path !== path) path = data.path;
            updateNav();
            setDirUploadStatus = _renderDirListing(body, data, {
              renameIcon: FV_ICON_RENAME,
              deleteIcon: FV_ICON_DELETE,
              onRename: entry => renameLocalPath(entry.path, entry.name, () => loadFile()),
              onDelete: entry => deleteLocalFile(entry.path, entry.name, () => loadFile()),
              onUploadFiles: (files, setStatus) => uploadAndMaybePick(data.path, files, setStatus),
              showContextAction: !pickOpts,
              onPick: pickOpts ? entry => { pickOpts.onPick(entry.path); closeModal(); } : undefined,
            });
            return;
          }
        } catch {}
      }
      pathKind = 'file';
      pathIsText = ct.includes('text/') || ct.includes('application/json');
      fileText = text;
      updateNav();
      if (markdownPreview) {
        editToolbar.hidden = true;
        _renderMarkdownFilePreview(body, text, documentViewer ? path : null, fragment);
      } else if (webPreview) {
        editToolbar.hidden = true;
        _renderWebFilePreview(body, path, documentViewer, fragment);
      } else {
        _renderFileViewer(body, text, line, endLine, path, changedLines);
        showFileViewToolbar();
      }
    } catch (err) {
      if (signal.aborted) return;
      showLoadError(body, 'files', () => loadFile(), err instanceof TypeError ? undefined : err.message, {
        local: err.name === 'SquidApiUnavailable',
      });
    }
  }

  updateNav();
  loadFile();
}

const _EXT_LANG = {
  py:'python', js:'javascript', ts:'typescript', jsx:'javascript', tsx:'typescript',
  json:'json', yaml:'yaml', yml:'yaml', toml:'toml', sh:'bash', bash:'bash',
  zsh:'bash', fish:'bash', rb:'ruby', go:'go', rs:'rust', java:'java',
  c:'c', cpp:'cpp', h:'c', hpp:'cpp', cs:'csharp', php:'php', swift:'swift',
  kt:'kotlin', lua:'lua', r:'r', sql:'sql', html:'html', css:'css',
  xml:'xml', svg:'xml', md:'markdown',
};

function _splitHighlightedLines(html) {
  const lines = [];
  let line = '';
  let open = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] === '\n') {
      lines.push(line + '</span>'.repeat(open.length));
      line = open.join('');
      i++;
    } else if (html[i] === '<') {
      if (html.startsWith('</span>', i)) {
        open.pop();
        line += '</span>';
        i += 7;
      } else if (html.startsWith('<span', i)) {
        const end = html.indexOf('>', i);
        const tag = html.slice(i, end + 1);
        open.push(tag);
        line += tag;
        i = end + 1;
      } else {
        line += html[i++];
      }
    } else {
      line += html[i++];
    }
  }
  if (line || open.length) lines.push(line + '</span>'.repeat(open.length));
  return lines;
}

function _renderDirListing(container, data, opts = {}) {
  container.classList.remove('fv-web-preview-body');
  container.innerHTML = '';

  const filterWrap = document.createElement('div');
  filterWrap.className = 'fv-filter-wrap';
  const filterInput = document.createElement('input');
  filterInput.className = 'fv-filter';
  filterInput.type = 'text';
  filterInput.placeholder = 'Filter…';
  filterInput.setAttribute('aria-label', 'Filter files');
  filterWrap.appendChild(filterInput);
  const uploadStatus = document.createElement('div');
  uploadStatus.className = 'fv-upload-status';
  uploadStatus.hidden = true;
  uploadStatus.setAttribute('role', 'status');
  filterWrap.appendChild(uploadStatus);
  container.appendChild(filterWrap);

  const list = document.createElement('div');
  list.className = 'fv-dir-listing';
  container.appendChild(list);

  const hasMeta = data.entries.some(e => e.size != null || e.mtime != null);
  const setUploadStatus = text => {
    uploadStatus.classList.toggle('fv-uploading', !!text?.startsWith('Uploading '));
    uploadStatus.textContent = text || '';
    uploadStatus.hidden = !text;
  };

  if (opts.onUploadFiles) {
    container.ondragover = e => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      container.classList.add('fv-drop-active');
    };
    container.ondragleave = e => {
      if (!container.contains(e.relatedTarget)) container.classList.remove('fv-drop-active');
    };
    container.ondrop = async e => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      container.classList.remove('fv-drop-active');
      try {
        await opts.onUploadFiles(e.dataTransfer.files, setUploadStatus);
        setTimeout(() => setUploadStatus(''), 1200);
      } catch (err) {
        setUploadStatus(err.message || 'Upload failed');
      }
    };
  } else {
    container.ondragover = null;
    container.ondragleave = null;
    container.ondrop = null;
  }

  function renderEntries(entries) {
    list.innerHTML = '';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'fv-dir-empty';
      empty.textContent = filterInput.value ? 'No matches' : '(empty)';
      list.appendChild(empty);
      return;
    }
    entries.forEach(entry => {
      const row = document.createElement('div');
      row.className = 'fv-dir-entry' + (entry.is_dir ? ' fv-dir-entry--dir' : '');
      const a = document.createElement('a');
      a.className = 'fv-dir-entry-link';
      a.href = '/localfile?' + new URLSearchParams({ path: entry.path });
      a.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!entry.is_dir && opts.onPick) { opts.onPick(entry); return; }
        if (_fvNavigate) _fvNavigate(entry.path);
        else openFileViewer(entry.path);
      });

      const nameSpan = document.createElement('span');
      nameSpan.className = 'fv-dir-name';
      nameSpan.textContent = entry.is_dir ? entry.name + '/' : entry.name;
      a.title = nameSpan.textContent;
      a.appendChild(nameSpan);
      row.appendChild(a);

      if (hasMeta) {
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'fv-dir-meta fv-dir-size';
        sizeSpan.textContent = entry.is_dir ? '' : _fmtSize(entry.size);
        row.appendChild(sizeSpan);

        const mtimeSpan = document.createElement('span');
        mtimeSpan.className = 'fv-dir-meta fv-dir-mtime';
        mtimeSpan.textContent = _fmtMtime(entry.mtime);
        row.appendChild(mtimeSpan);
      }

      if (opts.onRename) {
        const renameBtn = document.createElement('button');
        renameBtn.className = 'fv-dir-action';
        renameBtn.type = 'button';
        renameBtn.title = 'Rename';
        renameBtn.setAttribute('aria-label', `Rename ${entry.name}`);
        renameBtn.innerHTML = opts.renameIcon || '';
        renameBtn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          opts.onRename(entry);
        });
        row.appendChild(renameBtn);
      }

      if (opts.onDelete && !entry.is_dir) {
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'fv-dir-action fv-dir-danger-action';
        deleteBtn.type = 'button';
        deleteBtn.title = 'Delete';
        deleteBtn.setAttribute('aria-label', `Delete ${entry.name}`);
        deleteBtn.innerHTML = opts.deleteIcon || '';
        deleteBtn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          opts.onDelete(entry);
        });
        row.appendChild(deleteBtn);
      }

      const actions = row.querySelectorAll('.fv-dir-action');
      if (actions.length) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'fv-dir-action fv-dir-more';
        more.setAttribute('aria-label', `Actions for ${entry.name}`);
        more.textContent = '⋯';
        const menu = document.createElement('div');
        menu.className = 'fv-dir-action-menu';
        menu.popover = 'auto';
        more.popoverTargetElement = menu;
        const fullName = document.createElement('div');
        fullName.className = 'fv-dir-action-name';
        fullName.textContent = nameSpan.textContent;
        menu.appendChild(fullName);
        if (!entry.is_dir && opts.showContextAction) {
          const contextButton = document.createElement('button');
          contextButton.type = 'button';
          contextButton.className = 'fv-dir-context-action';
          contextButton.innerHTML = CONTEXT_PIN_ICON + '<span></span>';
          const label = contextButton.querySelector('span');
          const isAttached = () => getAttachedFiles().some(file => file.path === entry.path);
          const updateContextButton = () => {
            const attached = isAttached();
            contextButton.classList.toggle('fv-dir-context-attached', attached);
            label.textContent = attached ? 'Remove from context' : 'Add to context';
          };
          contextButton.addEventListener('click', () => {
            if (isAttached()) removeAttachedFilePath(entry.path);
            else addAttachedFile(entry.path);
            updateContextButton();
          });
          menu.addEventListener('beforetoggle', event => {
            if (event.newState === 'open') updateContextButton();
          });
          menu.appendChild(contextButton);
        }
        const copyPath = document.createElement('button');
        copyPath.type = 'button';
        copyPath.textContent = 'Copy path';
        copyPath.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(entry.path);
            copyPath.textContent = 'Path copied';
          } catch {
            copyPath.textContent = 'Copy failed. Retry';
          }
        });
        menu.appendChild(copyPath);
        for (const action of actions) {
          const item = document.createElement('button');
          item.type = 'button';
          item.textContent = action.title;
          item.addEventListener('click', () => {
            menu.hidePopover();
            action.click();
          });
          menu.appendChild(item);
        }
        menu.addEventListener('beforetoggle', event => {
          if (event.newState !== 'open') return;
          copyPath.textContent = 'Copy path';
          const anchor = more.getBoundingClientRect();
          menu.style.right = `${window.innerWidth - anchor.right}px`;
          const spaceBelow = window.innerHeight - anchor.bottom;
          const openAbove = spaceBelow < 240 && anchor.top > spaceBelow;
          menu.style.maxHeight = `${Math.max(0, (openAbove ? anchor.top : spaceBelow) - 8)}px`;
          menu.style.top = openAbove ? 'auto' : `${anchor.bottom}px`;
          menu.style.bottom = openAbove ? `${window.innerHeight - anchor.top}px` : 'auto';
        });
        row.append(more, menu);
      }

      list.appendChild(row);
    });
  }

  filterInput.addEventListener('input', () => {
    const q = filterInput.value.trim().toLowerCase();
    renderEntries(q ? data.entries.filter(e => e.name.toLowerCase().includes(q)) : data.entries);
  });

  renderEntries(data.entries);
  if (!isMobileViewport()) requestAnimationFrame(() => filterInput.focus());
  return setUploadStatus;
}

function _renderFileViewer(container, text, targetLine, endLine, path, changedLines = null) {
  container.classList.remove('fv-web-preview-body');
  const rawLines = text.split('\n');
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const numWidth = String(rawLines.length).length;

  let hlLines = null;
  if (typeof hljs !== 'undefined') {
    try {
      const ext = _languageExtForPath(path);
      const lang = _EXT_LANG[ext];
      const result = lang && hljs.getLanguage(lang)
        ? hljs.highlight(text, { language: lang })
        : hljs.highlightAuto(text);
      hlLines = _splitHighlightedLines(result.value);
    } catch {}
  }

  const wrap = document.createElement('div');
  wrap.className = 'fv-lines';

  rawLines.forEach((content, i) => {
    const n = i + 1;
    const isChanged = changedLines?.has(n);
    const inRange = !changedLines && targetLine && n >= targetLine && n <= (endLine || targetLine);
    const row = document.createElement('div');
    row.className = 'fv-line' + (isChanged ? ' fv-changed' : inRange ? ' fv-target' : '');
    if (n === targetLine) row.id = 'fv-target';

    const num = document.createElement('span');
    num.className = 'fv-num';
    num.textContent = String(n).padStart(numWidth, ' ');

    const code = document.createElement('span');
    code.className = 'fv-code';
    if (hlLines?.[i] != null) {
      code.innerHTML = hlLines[i] || '​';
    } else {
      code.textContent = content;
    }

    row.appendChild(num);
    row.appendChild(code);
    wrap.appendChild(row);
  });

  container.innerHTML = '';
  container.appendChild(wrap);

  if (targetLine) requestAnimationFrame(() => {
    document.getElementById('fv-target')?.scrollIntoView({ block: 'center' });
  });
}

// Load the bundled renderer only when a Markdown preview contains diagrams.
let _mermaidLoader;
let _mermaidDiagramId = 0;
function _loadMermaid() {
  if (!_mermaidLoader) {
    _mermaidLoader = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/mermaid.min.js';
      script.onload = () => {
        window.mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
        });
        resolve(window.mermaid);
      };
      script.onerror = () => {
        script.remove();
        _mermaidLoader = null;
        reject(new Error('Unable to load Mermaid'));
      };
      document.head.appendChild(script);
    });
  }
  return _mermaidLoader;
}

function _replaceMarkdownDiagram(code, diagram) {
  const block = code.parentElement;
  if (!messages.contains(block)) {
    block.replaceWith(diagram);
    return;
  }
  // Read the current viewport after Mermaid's async work: the user may have
  // scrolled while rendering. Keep a bottom-pinned view pinned, or compensate
  // for resized blocks entirely above the viewport without moving visible ones.
  const pinned = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 2;
  const aboveViewport = block.getBoundingClientRect().bottom <= messages.getBoundingClientRect().top;
  const previousHeight = messages.scrollHeight;
  const previousTop = messages.scrollTop;
  block.replaceWith(diagram);
  if (pinned) messages.scrollTop = messages.scrollHeight - messages.clientHeight;
  else if (aboveViewport) messages.scrollTop = previousTop + messages.scrollHeight - previousHeight;
}

function _enableResponseImageViewer(container) {
  for (const image of container.querySelectorAll('img')) {
    if (image.closest('a, button')) continue;
    const media = image.closest('picture') || image;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'response-image-button';
    button.setAttribute('aria-label', image.alt ? `Open image: ${image.alt}` : 'Open image');
    button.setAttribute('aria-haspopup', 'dialog');
    const expand = () => _openResponseImageViewer(image);
    button.addEventListener('click', expand);
    image.draggable = false;
    const frame = document.createElement('span');
    frame.className = 'response-image';
    media.replaceWith(frame);
    button.append(media);
    frame.append(button);
    _addZoomControls(frame, 'Image', 'image', expand);
  }
}

function _openResponseImageViewer(source) {
  const image = document.createElement('img');
  image.alt = source.alt;
  image.draggable = false;
  image.referrerPolicy = source.referrerPolicy;
  image.src = source.currentSrc || source.src;
  _openMediaViewer(image, 'Image', 'image');
}

function _expandMermaidDiagram(diagram) {
  const svg = diagram.querySelector('.media-zoom-viewport > div > svg');
  if (!svg) return;
  // Move the original SVG so its IDs stay unique and keep the inline height.
  const placeholder = document.createElement('div');
  placeholder.style.height = getComputedStyle(svg).height;
  svg.replaceWith(placeholder);
  _openMediaViewer(svg, 'Mermaid diagram', 'diagram', () => placeholder.replaceWith(svg));
}

function _openMediaViewer(media, label, subject, restoreMedia) {
  const dialog = document.createElement('dialog');
  dialog.className = 'media-viewer';
  dialog.setAttribute('aria-label', `${label} viewer`);
  dialog.append(media);
  const setZoom = _addZoomControls(dialog, label, subject);
  let pinch = null;
  function pinchDistance(touches) {
    return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  }
  dialog.addEventListener('touchstart', event => {
    if (event.touches.length === 2) {
      pinch = { distance: pinchDistance(event.touches), zoom: setZoom() };
    }
  }, { passive: true });
  dialog.addEventListener('touchmove', event => {
    if (event.touches.length < 2) return;
    event.preventDefault();
    if (event.touches.length === 2 && pinch?.distance) {
      setZoom(pinch.zoom * pinchDistance(event.touches) / pinch.distance);
    }
  }, { passive: false });
  for (const type of ['touchend', 'touchcancel']) {
    dialog.addEventListener(type, () => { pinch = null; }, { passive: true });
  }
  // Safari also exposes its native pinch as a gesture event.
  let gestureZoom = 100;
  dialog.addEventListener('gesturestart', event => {
    event.preventDefault();
    gestureZoom = setZoom();
  });
  dialog.addEventListener('gesturechange', event => {
    event.preventDefault();
    if (!pinch && Number.isFinite(event.scale)) setZoom(gestureZoom * event.scale);
  });
  dialog.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setZoom(setZoom() * Math.exp(-event.deltaY / 150));
  }, { passive: false });

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'media-viewer-close';
  close.textContent = '×';
  close.setAttribute('aria-label', `Close ${subject} viewer`);
  close.autofocus = true;
  close.addEventListener('click', () => dialog.close());
  dialog.append(close);
  dialog.addEventListener('keydown', event => event.stopPropagation());
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    _activeMediaViewer = null;
    if (history.state?.squidMediaViewer) {
      _closingMediaViewerHistory = true;
      history.back();
    }
    restoreMedia?.();
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  _activeMediaViewer = dialog;
  if (!history.state?.squidMediaViewer) {
    history.pushState({ ...history.state, squidMediaViewer: true }, '', location.href);
  }
}

function _addZoomControls(container, label, subject, expand) {
  const controls = document.createElement('div');
  controls.className = 'media-zoom-controls';
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', `${label} controls`);

  const viewport = document.createElement('div');
  viewport.className = 'media-zoom-viewport';
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'group');
  viewport.setAttribute('aria-label', `${label}. Use arrow keys to pan.`);
  const canvas = document.createElement('div');
  canvas.append(...container.childNodes);
  viewport.append(canvas);
  container.append(controls, viewport);

  let zoom = 100;
  let x = 0;
  let y = 0;
  let panEnabled = false;
  let drag = null;

  function addButton(path, label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', action);
    controls.append(button);
    return button;
  }

  function updateView() {
    canvas.style.transform = `translate(${x}px, ${y}px) scale(${zoom / 100})`;
    zoomOut.disabled = zoom <= 50;
    zoomIn.disabled = zoom >= 400;
    if (expand) container.classList.toggle('has-adjusted-view', zoom !== 100 || x !== 0 || y !== 0);
  }

  function setZoom(value = zoom) {
    const next = Math.min(400, Math.max(50, value));
    if (zoom === next) return zoom;
    x *= next / zoom;
    y *= next / zoom;
    zoom = next;
    updateView();
    return zoom;
  }

  const zoomOut = addButton('M5 12h14', 'Zoom out', () => setZoom(zoom - 25));
  const zoomIn = addButton('M5 12h14m-7-7v14', 'Zoom in', () => setZoom(zoom + 25));
  const panButton = addButton(
    'M12 3v18M3 12h18M9 6l3-3 3 3m-6 12 3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3',
    `Pan ${subject}`,
    () => {
      panEnabled = !panEnabled;
      panButton.setAttribute('aria-pressed', String(panEnabled));
      viewport.classList.toggle('is-pannable', panEnabled);
    },
  );
  panButton.setAttribute('aria-pressed', 'false');
  addButton('M4 11a8 8 0 1 1 2 6m-2-6V5m0 6h6', `Reset ${subject} view`, () => {
    zoom = 100;
    x = y = 0;
    updateView();
  });
  if (expand) {
    container.classList.add('inline-zoom');
    addButton('M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5', `Expand ${subject}`, expand)
      .setAttribute('aria-haspopup', 'dialog');
  }

  viewport.addEventListener('pointerdown', event => {
    if (!panEnabled || drag || event.button !== 0) return;
    viewport.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, startX: event.clientX - x, startY: event.clientY - y };
    viewport.classList.add('is-panning');
  });
  viewport.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    x = event.clientX - drag.startX;
    y = event.clientY - drag.startY;
    updateView();
  });
  viewport.addEventListener('lostpointercapture', event => {
    if (event.pointerId !== drag?.id) return;
    drag = null;
    viewport.classList.remove('is-panning');
  });

  const arrows = new Map([
    ['ArrowLeft', [-32, 0]], ['ArrowRight', [32, 0]],
    ['ArrowUp', [0, -32]], ['ArrowDown', [0, 32]],
  ]);
  viewport.addEventListener('keydown', event => {
    const offset = arrows.get(event.key);
    if (!offset || event.target !== viewport) return;
    event.preventDefault();
    x += offset[0];
    y += offset[1];
    updateView();
  });
  return setZoom;
}

async function _renderMarkdownDiagrams(preview) {
  const blocks = preview.querySelectorAll('pre > code.language-mermaid');
  if (!blocks.length) return;
  try {
    const mermaid = await _loadMermaid();
    for (const code of blocks) {
      if (!preview.isConnected) return;
      if (!preview.contains(code)) continue;
      try {
        const { svg } = await mermaid.render(`fv-mermaid-${++_mermaidDiagramId}`, code.textContent);
        if (!preview.isConnected) return;
        if (!preview.contains(code)) continue;
        const diagram = document.createElement('div');
        diagram.className = 'fv-mermaid';
        diagram.innerHTML = svg;
        _addZoomControls(diagram, 'Mermaid diagram', 'diagram', () => _expandMermaidDiagram(diagram));
        _replaceMarkdownDiagram(code, diagram);
      } catch (error) {
        // Keep invalid diagrams readable and continue rendering the other blocks.
        if (preview.contains(code)) code.parentElement.title = `Mermaid: ${error.message || error}`;
      }
    }
  } catch (error) {
    for (const code of blocks) {
      if (preview.contains(code)) code.parentElement.title = error.message;
    }
  }
}

function _renderMarkdownFilePreview(container, text, documentPath = null, initialFragment = '') {
  container.classList.remove('fv-web-preview-body');
  container.innerHTML = '';
  const preview = document.createElement('div');
  preview.className = 'fv-md-preview';
  if (documentPath) {
    const renderer = new marked.Renderer();
    renderer.html = ({ text }) => escapeHtml(text);
    const safeUrl = (href, protocols) => {
      try { return protocols.includes(new URL(href, location.origin).protocol); }
      catch { return false; }
    };
    const titleAttribute = title => title ? ` title="${escapeHtml(title)}"` : '';
    renderer.link = function ({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!safeUrl(href, ['http:', 'https:', 'mailto:', 'tel:', 'file:'])) return label;
      return `<a href="${escapeHtml(href)}"${titleAttribute(title)}>${label}</a>`;
    };
    renderer.image = ({ href, title, text }) => {
      const alt = escapeHtml(text);
      const local = _resolveDocumentLink(href, documentPath);
      const src = local ? '/localfile?' + new URLSearchParams({ path: local.path }) + local.hash : href;
      if (!safeUrl(src, ['http:', 'https:'])) return alt;
      return `<img src="${escapeHtml(src)}" alt="${alt}"${titleAttribute(title)}>`;
    };
    const parser = new marked.Marked({ renderer, gfm: true, breaks: true });
    preview.innerHTML = parser.parse(escapeMarkdownTildes(text || ''));
    for (const heading of preview.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      heading.id = heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ +/g, '-');
    }
    preview.addEventListener('click', event => {
      const link = event.target.closest('a[href]');
      if (!link) return;
      const href = link.getAttribute('href');
      if (href.startsWith('#')) {
        event.preventDefault();
        if (href === '#') container.scrollTop = 0;
        else _scrollToMarkdownFragment(preview, href);
      } else if (_navigateDocumentLink(href, documentPath)) {
        event.preventDefault();
      }
    });
    for (const link of preview.querySelectorAll('a[href]')) {
      if (/^(https?:|\/\/)/i.test(link.getAttribute('href'))) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
    }
  } else {
    preview.innerHTML = renderAssistantMarkdown(text || '');
  }
  container.appendChild(preview);
  if (initialFragment) _scrollToMarkdownFragment(preview, initialFragment);
  void _renderMarkdownDiagrams(preview);
}

function _renderFilePreviewFallback(container, path, size, message) {
  container.classList.remove('fv-web-preview-body');
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'fv-too-large';
  const msg = document.createElement('div');
  msg.textContent = size
    ? `File is ${_fmtSize(size)} — too large to preview inline (limit ${_fmtSize(FV_MAX_PREVIEW_BYTES)}).`
    : message || 'Preview unavailable for this file type.';
  const link = _filePreviewDownloadLink(path);
  if (size) {
    link.removeAttribute('download');
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Open in new tab';
  }
  wrap.append(msg, link);
  container.appendChild(wrap);
}

function _filePreviewDownloadLink(path) {
  const link = document.createElement('a');
  link.href = '/localfile?' + new URLSearchParams({ path, _t: Date.now() });
  link.download = path.split('/').pop();
  link.textContent = 'Download';
  return link;
}

async function _extractDocxText(arrayBuffer, signal) {
  signal.throwIfAborted();
  const worker = new Worker('/docx-text-worker.js?v=2');
  let timeout;
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = event => resolve(event.data);
      worker.onerror = reject;
      worker.onmessageerror = reject;
      timeout = setTimeout(() => reject(new Error('DOCX preview timed out')), 10000);
      worker.postMessage(arrayBuffer, [arrayBuffer]);
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}

async function _readDocxPreviewBytes(response) {
  if (!response.body) return new ArrayBuffer(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > FV_MAX_DOCX_PREVIEW_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks).arrayBuffer();
}

async function _renderDocxFilePreview(container, path, response, signal) {
  const tooLarge = 'This document is too large to preview.';
  if (Number(response.headers.get('content-length')) > FV_MAX_DOCX_PREVIEW_BYTES) {
    void response.body?.cancel().catch(() => {});
    _renderFilePreviewFallback(container, path, null, tooLarge);
    return;
  }

  const preview = document.createElement('div');
  const toolbar = document.createElement('div');
  toolbar.className = 'fv-docx-toolbar';
  toolbar.appendChild(_filePreviewDownloadLink(path));
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.textContent = 'Loading DOCX preview…';
  toolbar.appendChild(status);
  preview.appendChild(toolbar);
  container.classList.remove('fv-web-preview-body');
  container.replaceChildren(preview);

  try {
    const arrayBuffer = await _readDocxPreviewBytes(response);
    if (signal.aborted || !preview.isConnected) return;
    if (!arrayBuffer) {
      _renderFilePreviewFallback(container, path, null, tooLarge);
      return;
    }
    const { value, tooLarge: expandedTooLarge } = await _extractDocxText(arrayBuffer, signal);
    if (signal.aborted || !preview.isConnected) return;
    if (expandedTooLarge) {
      _renderFilePreviewFallback(container, path, null, tooLarge);
      return;
    }
    if (typeof value !== 'string') throw new Error('DOCX extraction failed');
    const content = document.createElement('div');
    content.className = 'fv-docx-text';
    content.textContent = value.trim() || 'No text found in this document.';
    preview.appendChild(content);
    status.remove();
  } catch {
    if (!signal.aborted && preview.isConnected) {
      _renderFilePreviewFallback(container, path, null, 'This DOCX document could not be previewed.');
    }
  }
}

function _renderImageFilePreview(container, path) {
  container.classList.remove('fv-web-preview-body');
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'fv-image-preview';
  const img = document.createElement('img');
  img.alt = path.split('/').pop() || path;
  img.src = '/localfile?' + new URLSearchParams({ path, _t: Date.now() });
  wrap.appendChild(img);
  container.appendChild(wrap);
}

function _renderVideoFilePreview(container, path) {
  container.classList.remove('fv-web-preview-body');
  container.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'fv-video-preview';
  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.setAttribute('aria-label', path.split('/').pop() || path);
  video.addEventListener('error', () => {
    if (container.contains(video)) {
      _renderFilePreviewFallback(container, path, null, 'This video can’t be played in your browser.');
    }
  }, { once: true });
  wrap.appendChild(video);
  container.appendChild(wrap);
  video.src = '/localfile?' + new URLSearchParams({ path, _t: Date.now() });
}

function _renderWebFilePreview(container, path, documentViewer = false, fragment = '') {
  container.classList.add('fv-web-preview-body');
  container.innerHTML = '';
  const frame = document.createElement('iframe');
  frame.className = 'fv-web-preview';
  frame.title = 'File preview';
  const params = new URLSearchParams({ path });
  if (_isHtmlPreviewPath(path)) {
    frame.setAttribute('sandbox', documentViewer ? 'allow-scripts allow-popups' : 'allow-scripts');
    if (documentViewer) params.set('document_preview', 'true');
  }
  frame.src = '/localfile?' + params + fragment;
  container.appendChild(frame);
}

function _scrollToMarkdownFragment(preview, hash) {
  const fragment = _decodeFileLink(hash.slice(1));
  [...preview.querySelectorAll('[id]')].find(el => el.id === fragment)?.scrollIntoView();
}

function _decodeFileLink(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function _resolveDocumentLink(href, currentPath) {
  if (typeof href !== 'string' || !href || href.startsWith('#')) return null;
  let path, hash;
  try {
    const localUrl = new URL(href, location.origin);
    if (localUrl.origin === location.origin && localUrl.pathname === '/localfile') {
      path = localUrl.searchParams.get('path');
      hash = localUrl.hash;
    } else {
      if (/^(?!file:)[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return null;
      const base = currentPath.startsWith('~/') ? '/' + currentPath : currentPath;
      const baseUrl = 'file://' + base.split('/').map(encodeURIComponent).join('/');
      const url = new URL(href.startsWith('~/') ? '/' + href : href, baseUrl);
      if (url.protocol !== 'file:' || url.hostname) return null;
      path = _decodeFileLink(url.pathname).replace(/^\/~\//, '~/');
      hash = url.hash;
    }
  } catch { return null; }
  if (!path || _isSquidWorktreePath(path)) return null;
  return { path, hash };
}

function _navigateDocumentLink(href, currentPath) {
  const target = _resolveDocumentLink(href, currentPath);
  if (!target) return false;
  const { path, hash } = target;
  const lines = hash.match(/^#L(\d+)(?:-L(\d+))?$/);
  _fvNavigate?.(path, lines ? Number(lines[1]) : null, lines?.[2] ? Number(lines[2]) : null, lines ? '' : hash);
  return true;
}

window.addEventListener('message', event => {
  if (event.origin !== 'null' || event.data?.type !== 'squid-document-link') return;
  const modal = document.querySelector('#file-modal[data-document-viewer]');
  const frame = modal?.querySelector('#file-modal-body > iframe.fv-web-preview');
  if (!frame || frame.contentWindow !== event.source || navigator.userActivation?.isActive === false) return;
  const params = new URL(frame.src).searchParams;
  if (params.get('document_preview') !== 'true') return;
  _navigateDocumentLink(event.data.href, params.get('path'));
});

document.addEventListener('click', e => {
  const a = e.target.closest('a');
  if (e.defaultPrevented || !a || a.hasAttribute('download') || a.target === '_blank') return;
  const href = a.getAttribute('href') || '';
  if (!href.startsWith('/localfile')) return;
  const url = new URL(a.href);
  if (url.origin !== location.origin || url.pathname !== '/localfile') return;
  const pathVal = url.searchParams.get('path') || '';
  e.preventDefault();
  const hm = url.hash.match(/^#L(\d+)(?:-L(\d+))?$/);
  const lineVal = hm ? parseInt(hm[1], 10) : null;
  const endLineVal = hm?.[2] ? parseInt(hm[2], 10) : null;
  const fragment = hm ? '' : url.hash;
  if (_fvNavigate && document.getElementById('file-modal')) {
    _fvNavigate(pathVal, lineVal, endLineVal, fragment);
  } else {
    const documentViewer = (_isHtmlPreviewPath(pathVal) || _isMarkdownPath(pathVal))
      && (!!a.closest('#messages') || a.hasAttribute('data-document-preview'));
    openFileViewer(pathVal, lineVal, endLineVal, null, null, null, { documentViewer, fragment, trigger: a });
  }
});

const storedDraft = readStoredComposerDraft();
storedComposerDraftRevision = storedDraft.revision;
let composerDraft = storedDraft.draft;
if (!storedDraft.revision) {
  legacyComposerDraftRecord = localStorage.getItem(LEGACY_COMPOSER_DRAFT_KEY);
  legacyComposerDraft = localStorage.getItem(LEGACY_DRAFT_TEXT_KEY);
  try { composerDraft = JSON.parse(legacyComposerDraftRecord); } catch { /* ignore */ }
}
initHistoryScroll();
initPromptHistory(composerDraft?.text ?? legacyComposerDraft);
initStats();
initTopicsView();
initAliases();
initQuota();
initBalanceQuota('deepseek');
initBalanceQuota('kimi');
initBalanceMaxPopup();
initCreds();
initCodexQuota();
initCodexCreds();
initCursorQuota();
initAntigravityQuota();
updateComposerActionTitles();
updateActiveQuotaGauge();
initMobileViewNavigation();
initPullToRefresh();
Promise.all([realtimeTransportMode, initialHistoryReady]).then(() => {
  realtimeV1?.enableGlobal(discoverRealtimeTurn);
}).catch(() => {});
// Discover processes that survived a refresh; polling stops again when idle.
startProcPoll();
const bootBannerSettled = showBootBanner();
// Final defense-in-depth bottom realignment, once per page load. Neither
// history pagination's own scrollTop compensation nor the boot banner's own
// settle logic (appendBootBannerAtBottom) are strictly serialized against
// content the realtime WebSocket layer inserts during this same window, and
// this can't rule out interference from the browser's own scroll handling
// on some mobile browsers either — so re-assert bottom once everything
// Squid controls has settled, winning whichever race actually happened,
// unless the user already started scrolling the transcript themselves.
Promise.all([historyBootstrapSettled, bootBannerSettled]).then(() => {
  if (!_transcriptTouchedDuringBoot) messages.scrollTop = messages.scrollHeight;
}).catch(() => {});
try {
  const saved = composerDraft ? composerDraft.chip : readHistoryStorage('squid_sticky_chip', null);
  if (saved?.topic) {
    setTopicChip(saved.topic, saved.agent || null, saved.adhoc || false, saved.lookback || 0, {
      loopRoute: saved.loopRoute,
      route: saved.route,
      chainTarget: saved.chainTarget,
      chainTargetFresh: saved.chainTargetFresh,
      chainOperator: saved.chainOperator,
      chainRounds: saved.chainRounds,
      chainTargetTopic: saved.chainTargetTopic,
      broadcastAgents: saved.broadcastAgents || null,
      flowOrigins: saved.flowOrigins || null,
      persist: false,
    });
  } else if (!composerDraft) {
    _acAgents().then(agents => {
      if (stickyChip || !agents.length) return;
      const unchanged = composerDraftSnapshot() === lastSavedComposerDraft;
      setTopicChip('default', agents[0].name, true, 0, { persist: false });
      if (unchanged) lastSavedComposerDraft = composerDraftSnapshot();
    }).catch(() => {});
  }
} catch { /* ignore */ }
lastSavedComposerDraft = composerDraftSnapshot();

// Patch bookmarklet hrefs with the actual origin (avoids hardcoding the port).
document.querySelectorAll('.creds-bookmarklet').forEach(a => {
  a.href = a.href.replace('SQUID_ORIGIN', location.origin);
});

// ── tab visibility recovery ───────────────────────────────────────────────────
// When the user switches away and back, keep following the current streaming
// state only if the user was already reading at the bottom.
let _messagesAtBottomBeforeHide = true;
function recoverForegroundState() {
  if (!document.hidden) {
    void checkInstanceAccess();
    scheduleComposerHistoryRefresh();
  }
  void checkForSquidUpdate(_squidVersion);
  updateActiveQuotaGauge().then(() => {
    if (activeQuotaBackend) fetchQuotaForBackend(activeQuotaBackend);
  }).catch(() => {});
  if (_activePollImmediate) _activePollImmediate();
  realtimeV1?.resume();
  void checkConnectionHealth();
  recoverPendingBubbles();
  startProcPoll();
  if (stickyChip?.route && !stickyChip.broadcastAgents) {
    refreshRouteTurnCounts(stickyChip.route, { force: true });
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    _messagesAtBottomBeforeHide = isAtBottom();
  } else {
    if (_messagesAtBottomBeforeHide) {
      messages.scrollTop = messages.scrollHeight;
    }
    recoverForegroundState();
  }
});
window.addEventListener('pageshow', recoverForegroundState);

// ── bookmarklet credential import ─────────────────────────────────────────────
(function () {
  const hash = location.hash;
  if (!hash.startsWith('#squid-import/')) return;
  history.replaceState(null, '', location.pathname);
  const parts = hash.slice('#squid-import/'.length).split('/');
  const type = parts[0];

  function _showImportResult(popupId, statusId, ok) {
    const popup = document.getElementById(popupId);
    const status = document.getElementById(statusId);
    if (popup) popup.classList.add('open');
    if (status) {
      status.textContent = ok ? 'Imported!' : 'Import failed';
      status.style.color = ok ? '#69a875' : '#a06655';
    }
  }

  if (type === 'claude' && parts.length >= 3) {
    const claude_org_id = decodeURIComponent(parts[1]);
    const claude_session_key = decodeURIComponent(parts[2]);
    document.getElementById('creds-org').value = claude_org_id;
    document.getElementById('creds-key').value = claude_session_key;
    showClaudeWebMeterSetup();
    document.getElementById('quota-creds-popup').classList.add('open');
    document.getElementById('creds-save').click();
  } else if (type === 'claude-org' && parts.length >= 2) {
    const claude_org_id = decodeURIComponent(parts[1]);
    const orgInput = document.getElementById('creds-org');
    const popup = document.getElementById('quota-creds-popup');
    const status = document.getElementById('creds-status');
    if (orgInput) orgInput.value = claude_org_id;
    showClaudeWebMeterSetup();
    if (popup) popup.classList.add('open');
    if (status) { status.textContent = 'Org ID filled — paste session key below'; status.style.color = '#888'; }
    document.getElementById('creds-key')?.focus();
  } else if (type === 'codex' && parts.length >= 2) {
    const token = decodeURIComponent(parts[1]);
    fetch('/config/creds/codex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
      .then(r => r.json())
      .then(d => _showImportResult('codex-creds-popup', 'codex-creds-status', !!d.ok))
      .catch(() => _showImportResult('codex-creds-popup', 'codex-creds-status', false));
  }
})();

// Reachability is distinct from a successful history sync. Never infer either
// from navigator.onLine or a WebSocket opening alone.
let connectionSyncBusy = false;
let connectionLastSync = null;
let connectionStartupSlow = false;
let connectionStartupTimer = null;
// Track page membership as well as row content: an empty or shorter page
// contains no changed row to trigger reconciliation after a deletion.
let connectionHistoryPage = null;
const connectionStatus = document.getElementById('connection-status');
const connectionBanner = document.getElementById('connection-banner');
const connectionLatest = document.getElementById('connection-latest');
let connectionHadLoss = false;
let connectionSnackbarTimer = null;
const connectionSnackbar = document.getElementById('connection-snackbar');
// The mobile topbar is fixed and can grow with font scaling or safe-area insets.
const topbar = document.getElementById('topbar');
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--topbar-height', `${topbar.getBoundingClientRect().height}px`);
}).observe(topbar);
function connectionMessage(state, text) {
  if (state === 'reachable' && renderedHistoryCheckFailed) {
    state = 'waiting';
    text = 'History recovery unavailable · jump to latest to refresh';
  }
  const position = captureTranscriptPosition();
  // Stop startup feedback before a terminal result is mapped to a view error.
  if (['ok', 'reachable', 'lost', 'load-error'].includes(state)) clearTimeout(connectionStartupTimer);
  if (state === 'ok' || state === 'reachable') {
    const error = document.querySelector(`#load-errors > [data-view="${currentView}"]`);
    if (error) { state = 'load-error'; text = error.textContent.replace(/Retry$/, '').trim(); }
  }
  connectionBanner.dataset.state = state;
  connectionStatus.textContent = text + (connectionLastSync && currentView === 'chat' ? ` · last synced ${new Date(connectionLastSync).toLocaleTimeString()}` : '');
  if (state === 'lost') {
    if (!document.hidden) void checkInstanceAccess();
    connectionHadLoss = true;
    clearTimeout(connectionSnackbarTimer);
    connectionSnackbar.hidden = true;
  }
  const needsAction = state === 'lost' || state === 'load-error' || (state === 'waiting' && (connectionHadLoss || renderedHistoryCheckFailed));
  connectionBanner.hidden = !(needsAction || (state === 'sync' && (connectionHadLoss || (connectionStartupSlow && !connectionLastSync))));
  document.getElementById('connection-retry').hidden = state !== 'lost' && state !== 'load-error';
  if (state === 'ok' || state === 'reachable') {
    closeConnectionGuide();
    if (connectionHadLoss) {
      connectionSnackbar.textContent = state === 'ok' ? 'Back online · history updated' : 'Back online';
      connectionSnackbar.hidden = false;
      clearTimeout(connectionSnackbarTimer);
      connectionSnackbarTimer = setTimeout(() => { connectionSnackbar.hidden = true; }, 4000);
    }
    connectionHadLoss = false;
  }
  restoreTranscriptPosition(position);
}
// Connection probing uses the shared WS query channel. HTTP health metadata
// callers elsewhere remain separate migration work; no HTTP fallback here.
let connectionHealthPending = null;
async function checkConnectionHealth() {
  if (document.hidden) return;
  const generation = realtimeV1?.generation();
  if (connectionHealthPending?.generation === generation) return connectionHealthPending.promise;
  const request = { generation, promise: null };
  connectionHealthPending = request;
  request.promise = (async () => {
    try {
      if (!realtimeV1) throw new Error('WebSocket is unavailable');
      const pending = realtimeV1.health();
      request.generation = realtimeV1.generation();
      const result = await pending;
      if (connectionHealthPending !== request || document.hidden) return;
      if (!result.ok || result.status !== 'ok') throw new Error(result.error || 'Invalid health reply');
      if (!promptHistoryLoaded || Object.keys(readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {})).length) void loadPromptHistory();
      if (currentView !== 'chat' || !resolveInitialHistoryReady) connectionMessage('reachable', 'Squid reachable');
    } catch {
      if (connectionHealthPending !== request || document.hidden) return;
      connectionMessage('lost', realtimeV1?.isActive()
        ? 'Health check unavailable · reconnect or update Squid'
        : 'Connection lost · reconnecting to Squid');
    } finally {
      if (connectionHealthPending === request) connectionHealthPending = null;
    }
  })();
  return request.promise;
}
async function syncConnectionHistory(forceLatest = false, showRefreshBanner = false) {
  if (connectionSyncBusy || document.hidden) return;
  connectionSyncBusy = true;
  const generation = historyGeneration;
  try {
    // Keep the current warning and layout stable while probing in background.
    const health = await realtimeV1?.health();
    if (!health?.ok || health.status !== 'ok') throw new Error('Host unavailable');
    if (!promptHistoryLoaded || Object.keys(readHistoryStorage(COMPOSER_HISTORY_OUTBOX_KEY, {})).length) void loadPromptHistory();
    if (currentView !== 'chat') {
      connectionLatest.hidden = true;
      connectionMessage('reachable', 'Squid reachable');
      return;
    }
    if (searchActive) {
      connectionLatest.hidden = true;
      connectionMessage('waiting', 'Squid reachable · clear search to sync history');
      return;
    }
    if (historyLoading || generation !== historyGeneration) return;
    const params = historyUrlParams();
    params.set('offset', 0);
    // Reconcile the loaded window, including removals outside its newest page.
    params.set('limit', Math.max(5, historyOffset));
    const response = await fetch(`/history?${params}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('History unavailable');
    const latest = await response.json();
    if (!Array.isArray(latest.items)) throw new Error('Invalid history');
    if (currentView !== 'chat') {
      connectionLatest.hidden = true;
      connectionMessage('reachable', 'Squid reachable');
      return;
    }
    if (searchActive) {
      connectionLatest.hidden = true;
      connectionMessage('waiting', 'Squid reachable · clear search to sync history');
      return;
    }
    if (generation !== historyGeneration) return;
    if (historyLoading) return;
    const latestRows = historyItemsWithPending(latest);
    const pageMembership = JSON.stringify([
      params.toString(), promptOnlyHistory, latestRows.map(item => Number(item.id)),
    ]);
    const latestIds = new Set(latest.items.map(item => Number(item.id)));
    const removed = [...messages.querySelectorAll(':scope > .assistant.history-item[data-msg-id]:not(.msg-thinking)')]
      .some(row => row._historySnapshot !== undefined && !latestIds.has(Number(row.dataset.msgId)));
    const changed = removed || (connectionHistoryPage !== null && connectionHistoryPage !== pageMembership) || latestRows.some(item => {
      // A turn's prompt and response share an ID. Compare the rendered snapshot,
      // rather than the first matching node (usually the prompt).
      const existing = Array.from(messages.querySelectorAll(`[data-msg-id="${Number(item.id)}"]`))
        .find(el => el._historySnapshot !== undefined || el.classList.contains('msg-thinking'));
      if (!existing) return true;
      // Streaming bubbles reconcile through the realtime transport. Completed
      // rows must match the snapshot, including edits under an unchanged ID.
      if (existing.classList.contains('msg-thinking')) return item.status !== 'pending';
      return existing._historySnapshot !== historySnapshot(item);
    });
    // Already-rendered history is synced even when a keyboard or scroll position
    // means the reader isn't at the bottom. No jump or DOM replacement is needed.
    if (!forceLatest && !changed && !historyWindowMode) {
      connectionHistoryPage = pageMembership;
      connectionLastSync = Date.now();
      connectionLatest.hidden = true;
      connectionMessage('ok', 'Up to date');
      return;
    }
    // The reader may have scrolled or switched views while requests were in flight.
    if (!forceLatest && (document.hidden || currentView !== 'chat' || historyWindowMode || !isAtBottom())) {
      connectionLatest.hidden = !(changed || connectionHadLoss);
      connectionMessage('waiting', 'Squid reachable · jump to latest to sync history');
      return;
    }
    // Avoid rebuilding the transcript on each healthy heartbeat.
    if ((forceLatest || changed || !connectionLastSync) && !await resetHistoryToLatest({ data: latest, followLatest: forceLatest })) {
      throw new Error('History sync failed');
    }
    connectionHistoryPage = pageMembership;
    connectionLastSync = Date.now();
    renderedHistoryCheckFailed = false;
    connectionLatest.hidden = true;
    connectionMessage('ok', 'Up to date');
    recoverPendingBubbles();
    if (showRefreshBanner) {
      await bootBannerSettled;
      const bubbleText = await currentBootMessage();
      messages.querySelectorAll(':scope > .boot-banner').forEach(el => el.remove());
      const el = document.createElement('div');
      el.className = 'boot-banner history-refresh-marker';
      el.setAttribute('role', 'status');
      el.innerHTML = bootLogoHtml(bubbleText);
      const refreshedAt = new Date().toISOString();
      const label = document.createElement('div');
      label.className = 'boot-meta';
      label.appendChild(document.createTextNode('History refreshed · '));
      const time = document.createElement('time');
      time.dateTime = refreshedAt;
      time.textContent = fmtTime(refreshedAt);
      label.appendChild(time);
      el.appendChild(label);
      // Follow the latest refresh marker even if sync changed the layout.
      await appendBootBannerAtBottom(el, { followBottom: true });
    } else if (forceLatest) {
      scrollToBottom(true);
    }
  } catch {
    connectionLatest.hidden = true;
    connectionMessage('lost', currentView !== 'chat' ? 'Squid unreachable · showing previously loaded content' : connectionLastSync ? 'Connection lost · showing previously loaded history' : 'Squid unreachable · connect to load history');
  } finally {
    connectionSyncBusy = false;
  }
}
document.getElementById('connection-retry').onclick = () => {
  document.querySelector(`#load-errors > [data-view="${currentView}"]`)?._retry?.();
  realtimeV1?.resume();
  void checkConnectionHealth();
};
connectionLatest.onclick = () => syncConnectionHistory(true);
const connectionGuide = document.getElementById('connection-guide');
const connectionHelp = document.getElementById('connection-help');
function closeConnectionGuide() {
  const hadFocus = connectionGuide.contains(document.activeElement);
  connectionGuide.hidden = true;
  connectionHelp.setAttribute('aria-expanded', 'false');
  if (hadFocus) (connectionBanner.hidden ? input : connectionHelp).focus({ preventScroll: true });
}
connectionHelp.onclick = () => {
  connectionGuide.hidden = false;
  connectionHelp.setAttribute('aria-expanded', 'true');
  document.getElementById('connection-method').focus({ preventScroll: true });
};
document.getElementById('connection-guide-close').onclick = closeConnectionGuide;
connectionGuide.addEventListener('click', event => { if (event.target === connectionGuide) closeConnectionGuide(); });
connectionGuide.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeConnectionGuide();
  } else if (event.key === 'Tab') {
    const first = document.getElementById('connection-guide-close');
    const last = document.getElementById('connection-method');
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus({ preventScroll: true });
    }
  }
});
const connectionMethod = document.getElementById('connection-method');
const connectionAdvice = {
  unknown: 'Check your network, that the host is awake, and that Squid is running.',
  tailscale: 'Check Tailscale is connected on both devices and the host is awake. Confirm Squid is running on the host, then retry.',
  ssh: 'Check the SSH session is still connected. Reopen your SSH port-forwarding tunnel using the same local port, host, and Squid port, then retry this address.',
  local: 'Check Squid is running on this computer at the expected address and port, then retry.',
};
try { connectionMethod.value = localStorage.getItem('squid_connection_method') || (location.hostname.endsWith('.ts.net') ? 'tailscale' : 'unknown'); } catch {}
function updateConnectionAdvice() {
  document.getElementById('connection-advice').textContent = connectionAdvice[connectionMethod.value] || connectionAdvice.unknown;
}
connectionMethod.onchange = () => {
  try { localStorage.setItem('squid_connection_method', connectionMethod.value); } catch {}
  updateConnectionAdvice();
};
updateConnectionAdvice();
window.addEventListener('online', () => checkConnectionHealth());
window.addEventListener('offline', () => {
  connectionLatest.hidden = true;
  connectionMessage('lost', currentView !== 'chat' ? 'Network unavailable · showing previously loaded content' : connectionLastSync ? 'Network unavailable · showing previously loaded history' : 'Network unavailable · connect to load history');
  // Local servers and tunnels may still be reachable despite this browser hint.
  void checkConnectionHealth();
});
restorePendingCartTurns();
initialHistoryReady.then(() => checkConnectionHealth());

// Keep fast refreshes silent, including while initial history is loading.
connectionStartupTimer = setTimeout(() => {
  if (connectionLastSync || connectionHadLoss) return;
  connectionStartupSlow = true;
  connectionMessage('sync', 'Connecting to Squid…');
}, 3000);
