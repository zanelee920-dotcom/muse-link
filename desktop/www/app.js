(() => {
  'use strict';

  const DEFAULT_REMOTE_URL = 'http://relay-host:8787';
  const STORAGE_KEY = 'muse_link_settings_v1';

  // Detect runtime environment (web / desktop Electron / android Capacitor)
  function detectClientTag() {
    if (window.museDesktop) return 'desktop';
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
      return 'android';
    }
    const ua = navigator.userAgent || '';
    if (/Electron/i.test(ua)) return 'desktop';
    if (/Android/i.test(ua)) return 'android-web';
    return 'web';
  }

  function getDefaultServerUrl() {
    if (window.museDesktop) return DEFAULT_REMOTE_URL;
    if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
      return DEFAULT_REMOTE_URL;
    }
    const { protocol, origin, hostname } = window.location;
    if ((protocol === 'http:' || protocol === 'https:') && hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
      return origin;
    }
    if ((protocol === 'http:' || protocol === 'https:') && (hostname === 'localhost' || hostname === '127.0.0.1')) {
      return origin;
    }
    return DEFAULT_REMOTE_URL;
  }

  function normalizeServerUrl(url) {
    let raw = String(url || '').trim();
    if (!raw) return getDefaultServerUrl();
    if (!/^https?:\/\//i.test(raw)) {
      raw = 'http://' + raw;
    }
    return raw.replace(/\/+$/, '');
  }

  const state = {
    serverUrl: getDefaultServerUrl(),
    token: '',
    clientTag: detectClientTag(),
    messages: new Map(),
    relayOnline: false,
    authFailed: false,
    wsConnected: false,
    ws: null,
    wsRetryTimer: null,
    wsRetryAttempt: 0,
    pollTimer: null,
    latencyMs: null,
    muse: {
      online: false,
      lastSeen: null,
      idleSec: null,
      lastEndpoint: null,
      lastIp: null,
      pollCount: 0,
      replyCount: 0,
      pendingInbox: 0,
    },
    clientsList: [],
    totalMessages: 0,
    lastDateKey: null,
    stickyBottom: true,
    sending: false,
  };

  // DOM References
  const el = {
    appShell: document.getElementById('appShell'),
    drawerBackdrop: document.getElementById('drawerBackdrop'),
    toggleLeftBtn: document.getElementById('toggleLeftBtn'),
    toggleRightBtn: document.getElementById('toggleRightBtn'),
    closeLeftBtn: document.getElementById('closeLeftBtn'),
    closeRightBtn: document.getElementById('closeRightBtn'),
    refreshHistoryBtn: document.getElementById('refreshHistoryBtn'),
    sidebarMsgCount: document.getElementById('sidebarMsgCount'),
    sidebarLastPreview: document.getElementById('sidebarLastPreview'),
    devRelayDot: document.getElementById('devRelayDot'),
    devRelayAddr: document.getElementById('devRelayAddr'),
    devMuseDot: document.getElementById('devMuseDot'),
    devMuseSub: document.getElementById('devMuseSub'),
    wsClientsCount: document.getElementById('wsClientsCount'),
    wsClientsList: document.getElementById('wsClientsList'),
    relayStatusDot: document.getElementById('relayStatusDot'),
    relayStatusText: document.getElementById('relayStatusText'),
    museStatusDot: document.getElementById('museStatusDot'),
    museStatusText: document.getElementById('museStatusText'),
    authBanner: document.getElementById('authBanner'),
    authBannerText: document.getElementById('authBannerText'),
    bannerSettingsBtn: document.getElementById('bannerSettingsBtn'),
    messagesViewport: document.getElementById('messagesViewport'),
    emptyState: document.getElementById('emptyState'),
    messageList: document.getElementById('messageList'),
    scrollBottomBtn: document.getElementById('scrollBottomBtn'),
    composerForm: document.getElementById('composerForm'),
    messageInput: document.getElementById('messageInput'),
    composerClientTag: document.getElementById('composerClientTag'),
    composerHint: document.getElementById('composerHint'),
    charCount: document.getElementById('charCount'),
    sendBtn: document.getElementById('sendBtn'),
    agentPulseDot: document.getElementById('agentPulseDot'),
    panelMuseBadge: document.getElementById('panelMuseBadge'),
    panelMuseLastSeen: document.getElementById('panelMuseLastSeen'),
    panelMuseEndpoint: document.getElementById('panelMuseEndpoint'),
    panelMuseStats: document.getElementById('panelMuseStats'),
    panelMuseIp: document.getElementById('panelMuseIp'),
    panelRelayBadge: document.getElementById('panelRelayBadge'),
    panelRelayUrl: document.getElementById('panelRelayUrl'),
    panelWsState: document.getElementById('panelWsState'),
    panelLatency: document.getElementById('panelLatency'),
    panelPendingCount: document.getElementById('panelPendingCount'),
    panelTotalMessages: document.getElementById('panelTotalMessages'),
    panelAuthState: document.getElementById('panelAuthState'),
    apiSnippetBox: document.getElementById('apiSnippetBox'),
    copyInboxCurlBtn: document.getElementById('copyInboxCurlBtn'),
    eventLog: document.getElementById('eventLog'),
    clearLogBtn: document.getElementById('clearLogBtn'),
    openSettingsSidebarBtn: document.getElementById('openSettingsSidebarBtn'),
    openSettingsTopBtn: document.getElementById('openSettingsTopBtn'),
    settingsModal: document.getElementById('settingsModal'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    settingsForm: document.getElementById('settingsForm'),
    inputServerUrl: document.getElementById('inputServerUrl'),
    inputToken: document.getElementById('inputToken'),
    inputClientTag: document.getElementById('inputClientTag'),
    toggleTokenVisBtn: document.getElementById('toggleTokenVisBtn'),
    testConnBtn: document.getElementById('testConnBtn'),
    testResultBox: document.getElementById('testResultBox'),
    toast: document.getElementById('toast'),
  };

  // --- Helpers ---
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function formatDateKey(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return '今天';
    const yest = new Date(today.getTime() - 86400000);
    if (d.toDateString() === yest.toDateString()) return '昨天';
    return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
  }

  function formatRelativeTime(iso) {
    if (!iso) return '尚未连接';
    const ts = new Date(iso).getTime();
    if (Number.isNaN(ts)) return '—';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return '刚刚';
    if (sec < 60) return `${sec} 秒前`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.floor(min / 60);
    return `${hr} 小时前`;
  }

  function shortHost(url) {
    try {
      const u = new URL(url);
      return u.host;
    } catch {
      return url.replace(/^https?:\/\//i, '');
    }
  }

  let toastTimer = null;
  function showToast(text) {
    el.toast.textContent = text;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2400);
  }

  function addLog(text, level = 'normal') {
    const row = document.createElement('div');
    row.className = 'log-entry';
    const t = document.createElement('span');
    t.className = 'log-time';
    t.textContent = formatTime();
    const m = document.createElement('span');
    m.className = `log-msg ${level}`;
    m.textContent = text;
    row.appendChild(t);
    row.appendChild(m);
    el.eventLog.prepend(row);
    while (el.eventLog.children.length > 40) {
      el.eventLog.removeChild(el.eventLog.lastChild);
    }
  }

  // Lightweight safe Markdown renderer for message bubbles
  function renderMarkdown(rawText) {
    const text = String(rawText || '');
    const codeBlocks = [];
    let working = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    working = escapeHtml(working);

    // Inline code
    working = working.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    // Bold
    working = working.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    // Safe http(s) links
    working = working.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');

    const parts = working.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`);
    let html = parts.join('');

    html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idxStr) => {
      const block = codeBlocks[Number(idxStr)];
      if (!block) return '';
      const escapedCode = escapeHtml(block.code);
      return (
        `<div class="code-block">` +
        `<div class="code-block-header"><span class="mono">${escapeHtml(block.lang)}</span>` +
        `<button type="button" class="code-copy-btn mono" data-copy="${encodeURIComponent(block.code)}">复制</button></div>` +
        `<pre>${escapedCode}</pre></div>`
      );
    });

    return html;
  }

  // --- Settings Persistence ---
  async function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.serverUrl) state.serverUrl = normalizeServerUrl(parsed.serverUrl);
        if (typeof parsed.token === 'string') state.token = parsed.token;
        if (parsed.clientTag) state.clientTag = parsed.clientTag;
      }
    } catch {
      // ignore storage errors
    }

    if (window.museDesktop && typeof window.museDesktop.getConfig === 'function') {
      try {
        const cfg = await window.museDesktop.getConfig();
        if (cfg && cfg.serverUrl) state.serverUrl = normalizeServerUrl(cfg.serverUrl);
        if (cfg && typeof cfg.token === 'string' && cfg.token) state.token = cfg.token;
        if (cfg && cfg.clientTag) state.clientTag = cfg.clientTag;
      } catch {
        // ignore IPC error
      }
    }

    // Allow optional URL query token (?token=...) for convenient one-time bootstrap
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('token') && params.get('token').trim()) {
        state.token = params.get('token').trim();
        await saveSettings();
        params.delete('token');
        const cleanUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '') + window.location.hash;
        window.history.replaceState({}, '', cleanUrl);
      }
    } catch {
      // ignore
    }
  }

  async function saveSettings() {
    const payload = {
      serverUrl: state.serverUrl,
      token: state.token,
      clientTag: state.clientTag,
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore
    }
    if (window.museDesktop && typeof window.museDesktop.saveConfig === 'function') {
      try {
        await window.museDesktop.saveConfig(payload);
      } catch {
        // ignore
      }
    }
  }

  // --- API Helpers ---
  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) {
      h['Authorization'] = `Bearer ${state.token}`;
    }
    return h;
  }

  async function apiFetch(path, options = {}) {
    const url = state.serverUrl + path;
    const t0 = performance.now();
    const res = await fetch(url, {
      ...options,
      headers: authHeaders(options.headers || {}),
    });
    state.latencyMs = Math.max(1, Math.round(performance.now() - t0));
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { res, data };
  }

  // --- UI Renderers ---
  function updateApiSnippet() {
    const url = state.serverUrl;
    el.apiSnippetBox.textContent =
      `# 拉取新消息\n` +
      `curl -H "Authorization: Bearer <TOKEN>" \\\n` +
      `  "${url}/api/inbox?since=0"\n\n` +
      `# 回复消息\n` +
      `curl -X POST "${url}/api/reply" \\\n` +
      `  -H "Authorization: Bearer <TOKEN>" \\\n` +
      `  -H "Content-Type: application/json" \\\n` +
      `  -d '{"text":"收到！","reply_to":1}'`;
  }

  function renderStatus() {
    const host = shortHost(state.serverUrl);
    el.devRelayAddr.textContent = host;
    el.panelRelayUrl.textContent = state.serverUrl;
    el.panelRelayUrl.title = state.serverUrl;
    el.composerClientTag.textContent = state.clientTag;

    // Relay status
    if (state.relayOnline && state.wsConnected) {
      el.relayStatusDot.className = 'status-dot online';
      el.devRelayDot.className = 'status-dot online';
      el.relayStatusText.textContent = '中继在线';
      el.panelRelayBadge.className = 'state-badge online';
      el.panelRelayBadge.textContent = '实时在线';
      el.composerHint.textContent = 'WebSocket 实时通道已连接';
    } else if (state.authFailed) {
      el.relayStatusDot.className = 'status-dot warn';
      el.devRelayDot.className = 'status-dot warn';
      el.relayStatusText.textContent = 'Token 无效';
      el.panelRelayBadge.className = 'state-badge warn';
      el.panelRelayBadge.textContent = '需鉴权';
      el.composerHint.textContent = '请在设置中填写正确的 Token';
    } else if (state.relayOnline) {
      el.relayStatusDot.className = 'status-dot warn';
      el.devRelayDot.className = 'status-dot online';
      el.relayStatusText.textContent = 'HTTP 在线';
      el.panelRelayBadge.className = 'state-badge warn';
      el.panelRelayBadge.textContent = '重连 WS 中';
      el.composerHint.textContent = '正在建立实时通道...';
    } else {
      el.relayStatusDot.className = 'status-dot offline';
      el.devRelayDot.className = 'status-dot offline';
      el.relayStatusText.textContent = '未连接';
      el.panelRelayBadge.className = 'state-badge error';
      el.panelRelayBadge.textContent = '离线';
      el.composerHint.textContent = '请确认中继服务与 Tailscale 已启动';
    }

    el.panelWsState.textContent = state.wsConnected ? '已连接' : '断开';
    el.panelLatency.textContent = state.latencyMs !== null ? `${state.latencyMs} ms` : '—';
    el.panelAuthState.textContent = state.token ? (state.authFailed ? '校验失败' : '已配置') : '未配置';

    // Auth banner
    if (state.authFailed) {
      el.authBannerText.textContent = '中继服务返回 401：Token 缺失或不正确，请点击右侧按钮填写 server/config.json 中的 token。';
      el.authBanner.classList.remove('hidden');
    } else if (!state.token) {
      el.authBannerText.textContent = '尚未配置 Bearer Token，请先在设置中填写 server/config.json 中的 token。';
      el.authBanner.classList.remove('hidden');
    } else {
      el.authBanner.classList.add('hidden');
    }

    // Muse Cloud PC status
    const muse = state.muse || {};
    if (muse.online) {
      el.museStatusDot.className = 'status-dot online';
      el.devMuseDot.className = 'status-dot online';
      el.agentPulseDot.className = 'pulse-ring online';
      el.museStatusText.textContent = 'Muse 在线';
      el.panelMuseBadge.className = 'state-badge online';
      el.panelMuseBadge.textContent = '在线';
      el.devMuseSub.textContent = `心跳 ${formatRelativeTime(muse.lastSeen)}`;
    } else if (muse.lastSeen) {
      el.museStatusDot.className = 'status-dot warn';
      el.devMuseDot.className = 'status-dot warn';
      el.agentPulseDot.className = 'pulse-ring';
      el.museStatusText.textContent = `Muse 离线 (${formatRelativeTime(muse.lastSeen)})`;
      el.panelMuseBadge.className = 'state-badge warn';
      el.panelMuseBadge.textContent = '空闲/离线';
      el.devMuseSub.textContent = `上次 ${formatRelativeTime(muse.lastSeen)}`;
    } else {
      el.museStatusDot.className = 'status-dot';
      el.devMuseDot.className = 'status-dot';
      el.agentPulseDot.className = 'pulse-ring';
      el.museStatusText.textContent = 'Muse 等待心跳';
      el.panelMuseBadge.className = 'state-badge offline';
      el.panelMuseBadge.textContent = '等待心跳';
      el.devMuseSub.textContent = '等待主动连入';
    }

    el.panelMuseLastSeen.textContent = muse.lastSeen ? formatRelativeTime(muse.lastSeen) : '—';
    el.panelMuseEndpoint.textContent = muse.lastEndpoint || '—';
    el.panelMuseStats.textContent = `${muse.pollCount || 0} / ${muse.replyCount || 0}`;
    el.panelMuseIp.textContent = muse.lastIp || '—';
    el.panelPendingCount.textContent = String(muse.pendingInbox || 0);
    el.panelTotalMessages.textContent = String(state.totalMessages || state.messages.size);
    el.sidebarMsgCount.textContent = String(state.messages.size);

    // Clients list
    el.wsClientsCount.textContent = String(state.clientsList.length);
    if (state.clientsList.length === 0) {
      el.wsClientsList.innerHTML = '<div class="empty-mini">暂无已连接客户端</div>';
    } else {
      el.wsClientsList.innerHTML = state.clientsList
        .map(
          (c) => `
          <div class="device-item">
            <span class="status-dot online"></span>
            <div class="device-info">
              <div class="device-name mono">${escapeHtml(c.client || 'client')}</div>
              <div class="device-sub mono">${escapeHtml(c.id)} · ${escapeHtml(c.ip || '')}</div>
            </div>
          </div>`
        )
        .join('');
    }

    updateApiSnippet();
  }

  function createMessageElement(msg) {
    const isMuse = msg.role === 'muse' || msg.sender === 'muse';
    const row = document.createElement('div');
    row.className = `msg-row ${isMuse ? 'muse' : 'user'}`;
    row.dataset.msgId = String(msg.id);

    if (isMuse) {
      const av = document.createElement('div');
      av.className = 'msg-avatar';
      av.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 2L14.7 9.3L22 12L14.7 14.7L12 22L9.3 14.7L2 12L9.3 9.3L12 2Z" fill="url(#brandGrad)"/></svg>`;
      row.appendChild(av);
    }

    const wrap = document.createElement('div');
    wrap.className = 'msg-content-wrap';

    const meta = document.createElement('div');
    meta.className = 'msg-meta mono';
    const name = document.createElement('span');
    name.className = 'msg-sender-name';
    name.textContent = isMuse ? 'Muse' : '我';
    meta.appendChild(name);

    const idSpan = document.createElement('span');
    idSpan.textContent = `#${msg.id}`;
    meta.appendChild(idSpan);

    if (msg.client) {
      const cl = document.createElement('span');
      cl.textContent = msg.client;
      meta.appendChild(cl);
    }

    if (isMuse && msg.reply_to) {
      const rc = document.createElement('span');
      rc.className = 'reply-chip';
      rc.textContent = `↩ #${msg.reply_to}`;
      meta.appendChild(rc);
    }

    if (isMuse && msg.model) {
      const md = document.createElement('span');
      md.className = 'reply-chip';
      md.textContent = msg.model;
      meta.appendChild(md);
    }

    const tm = document.createElement('span');
    tm.textContent = formatTime(msg.ts);
    meta.appendChild(tm);

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.innerHTML = renderMarkdown(msg.text);

    wrap.appendChild(meta);
    wrap.appendChild(bubble);
    row.appendChild(wrap);
    return row;
  }

  function renderAllMessages() {
    const sorted = Array.from(state.messages.values()).sort((a, b) => a.id - b.id);
    el.messageList.innerHTML = '';
    state.lastDateKey = null;

    if (sorted.length === 0) {
      el.emptyState.classList.remove('hidden');
      el.sidebarLastPreview.textContent = state.relayOnline ? '尚无消息，发一条开始对话' : '等待连接中继服务...';
      renderStatus();
      return;
    }

    el.emptyState.classList.add('hidden');
    const frag = document.createDocumentFragment();
    for (const msg of sorted) {
      const dk = formatDateKey(msg.ts);
      if (dk && dk !== state.lastDateKey) {
        state.lastDateKey = dk;
        const div = document.createElement('div');
        div.className = 'date-divider mono';
        div.textContent = dk;
        frag.appendChild(div);
      }
      frag.appendChild(createMessageElement(msg));
    }
    el.messageList.appendChild(frag);
    const last = sorted[sorted.length - 1];
    el.sidebarLastPreview.textContent = `${last.role === 'muse' ? 'Muse' : '我'}: ${last.text.replace(/\s+/g, ' ').slice(0, 32)}`;
    renderStatus();
    if (state.stickyBottom) scrollToBottom(false);
  }

  function upsertMessage(msg, shouldScroll = true) {
    if (!msg || typeof msg.id !== 'number') return false;
    if (state.messages.has(msg.id)) return false;
    state.messages.set(msg.id, msg);
    state.totalMessages = Math.max(state.totalMessages, state.messages.size);

    el.emptyState.classList.add('hidden');
    const dk = formatDateKey(msg.ts);
    if (dk && dk !== state.lastDateKey) {
      state.lastDateKey = dk;
      const div = document.createElement('div');
      div.className = 'date-divider mono';
      div.textContent = dk;
      el.messageList.appendChild(div);
    }
    el.messageList.appendChild(createMessageElement(msg));
    el.sidebarLastPreview.textContent = `${msg.role === 'muse' ? 'Muse' : '我'}: ${msg.text.replace(/\s+/g, ' ').slice(0, 32)}`;
    renderStatus();

    if (shouldScroll && (state.stickyBottom || msg.role === 'user')) {
      scrollToBottom(true);
    }
    return true;
  }

  function scrollToBottom(smooth = true) {
    el.messagesViewport.scrollTo({
      top: el.messagesViewport.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  // --- Network & WebSocket ---
  async function checkHealth() {
    try {
      const { res, data } = await apiFetch('/api/health', { cache: 'no-store' });
      if (res.ok && data && data.ok) {
        state.relayOnline = true;
        if (data.muse) {
          state.muse = { ...state.muse, ...data.muse };
        }
        state.totalMessages = data.messagesCount ?? state.totalMessages;
      } else {
        state.relayOnline = false;
      }
    } catch {
      state.relayOnline = false;
    }
    renderStatus();
  }

  async function loadHistory(silent = false) {
    if (!state.token) {
      state.authFailed = false;
      renderStatus();
      return;
    }
    try {
      const { res, data } = await apiFetch('/api/history?limit=150', { cache: 'no-store' });
      if (res.status === 401) {
        state.authFailed = true;
        state.relayOnline = true;
        if (!silent) addLog('Token 校验失败 (401)', 'warn');
        renderStatus();
        return;
      }
      if (res.status === 403) {
        addLog('访问被拒绝 (403)：仅限 Tailscale 与本机', 'err');
        return;
      }
      if (!res.ok || !data || !data.ok) {
        if (!silent) addLog(`拉取历史失败 (${res.status})`, 'err');
        return;
      }
      state.authFailed = false;
      state.relayOnline = true;
      state.totalMessages = data.total ?? data.messages.length;
      state.messages.clear();
      for (const m of data.messages || []) {
        state.messages.set(m.id, m);
      }
      renderAllMessages();
      if (!silent) addLog(`已同步历史消息 ${state.messages.size} 条`, 'ok');
    } catch (err) {
      state.relayOnline = false;
      if (!silent) addLog(`无法连接中继: ${err.message}`, 'err');
      renderStatus();
    }
  }

  async function refreshStatus() {
    if (!state.token || state.authFailed) {
      return checkHealth();
    }
    try {
      const { res, data } = await apiFetch('/api/status', { cache: 'no-store' });
      if (res.status === 401) {
        state.authFailed = true;
        renderStatus();
        return;
      }
      if (res.ok && data && data.ok) {
        state.relayOnline = true;
        state.authFailed = false;
        state.muse = data.muse || state.muse;
        state.totalMessages = data.messagesCount ?? state.totalMessages;
        state.clientsList = (data.clients && data.clients.list) || [];
        renderStatus();
      }
    } catch {
      state.relayOnline = false;
      renderStatus();
    }
  }

  function closeWebSocket() {
    clearTimeout(state.wsRetryTimer);
    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.close();
      } catch {
        // ignore
      }
      state.ws = null;
    }
    state.wsConnected = false;
  }

  function connectWebSocket() {
    closeWebSocket();
    if (!state.token) {
      renderStatus();
      return;
    }

    let wsUrl;
    try {
      const u = new URL(state.serverUrl);
      const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${wsProto}//${u.host}/ws?token=${encodeURIComponent(state.token)}&client=${encodeURIComponent(state.clientTag)}`;
    } catch {
      return;
    }

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleWsReconnect();
      return;
    }
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      state.relayOnline = true;
      state.authFailed = false;
      state.wsRetryAttempt = 0;
      addLog('WebSocket 实时通道已连接', 'ok');
      renderStatus();
    };

    ws.onmessage = (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome' && msg.status) {
        state.muse = msg.status.muse || state.muse;
        state.totalMessages = msg.status.messagesCount ?? state.totalMessages;
        state.clientsList = (msg.status.clients && msg.status.clients.list) || [];
        renderStatus();
      } else if (msg.type === 'message' && msg.message) {
        const added = upsertMessage(msg.message, true);
        if (added) {
          addLog(
            msg.message.role === 'muse' ? `收到 Muse 回复 #${msg.message.id}` : `已广播消息 #${msg.message.id}`,
            msg.message.role === 'muse' ? 'info' : 'normal'
          );
        }
      } else if (msg.type === 'presence' && msg.muse) {
        const wasOnline = state.muse.online;
        state.muse = msg.muse;
        if (!wasOnline && msg.muse.online) {
          addLog('Muse 云电脑已上线', 'ok');
        } else if (wasOnline && !msg.muse.online) {
          addLog('Muse 云电脑心跳超时', 'warn');
        }
        renderStatus();
      } else if (msg.type === 'clients') {
        state.clientsList = msg.list || [];
        renderStatus();
      }
    };

    ws.onclose = () => {
      state.wsConnected = false;
      if (state.ws === ws) state.ws = null;
      renderStatus();
      scheduleWsReconnect();
    };

    ws.onerror = () => {
      state.wsConnected = false;
      renderStatus();
    };
  }

  function scheduleWsReconnect() {
    clearTimeout(state.wsRetryTimer);
    if (!state.token || state.authFailed) return;
    state.wsRetryAttempt = Math.min(state.wsRetryAttempt + 1, 6);
    const delay = Math.min(10000, 1200 * Math.pow(1.4, state.wsRetryAttempt - 1));
    state.wsRetryTimer = setTimeout(() => {
      connectWebSocket();
    }, delay);
  }

  async function reconnectAll() {
    closeWebSocket();
    await checkHealth();
    if (state.token) {
      await loadHistory(false);
      await refreshStatus();
      if (!state.authFailed) {
        connectWebSocket();
      }
    } else {
      renderAllMessages();
    }
  }

  // --- Send Message ---
  async function sendMessage(text) {
    const clean = String(text || '').trim();
    if (!clean || state.sending) return;

    if (!state.token) {
      openSettingsModal();
      showToast('请先填写 Bearer Token');
      return;
    }

    state.sending = true;
    el.sendBtn.disabled = true;

    try {
      const { res, data } = await apiFetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean, client: state.clientTag }),
      });

      if (res.status === 401) {
        state.authFailed = true;
        renderStatus();
        showToast('Token 无效，请检查设置');
        openSettingsModal();
        return;
      }

      if (!res.ok || !data || !data.ok) {
        showToast(`发送失败: ${(data && data.error) || res.status}`);
        addLog(`发送失败 (${res.status})`, 'err');
        return;
      }

      el.messageInput.value = '';
      autoResizeInput();
      el.charCount.textContent = '0';
      upsertMessage(data.message, true);
      addLog(`已发送消息 #${data.message.id}`, 'ok');
      refreshStatus();
    } catch (err) {
      state.relayOnline = false;
      renderStatus();
      showToast('无法连接中继服务');
      addLog(`发送异常: ${err.message}`, 'err');
    } finally {
      state.sending = false;
      updateSendButtonState();
    }
  }

  function autoResizeInput() {
    el.messageInput.style.height = 'auto';
    el.messageInput.style.height = Math.min(180, el.messageInput.scrollHeight) + 'px';
  }

  function updateSendButtonState() {
    el.sendBtn.disabled = state.sending || !el.messageInput.value.trim();
  }

  // --- Drawers & Modals ---
  function isNarrow() {
    return window.innerWidth <= 1120;
  }
  function isMobile() {
    return window.innerWidth <= 780;
  }

  function closeDrawers() {
    el.appShell.classList.remove('left-open', 'right-open');
  }

  function openSettingsModal() {
    el.inputServerUrl.value = state.serverUrl;
    el.inputToken.value = state.token;
    el.inputClientTag.value = state.clientTag;
    el.testResultBox.classList.add('hidden');
    el.inputToken.type = 'password';
    el.toggleTokenVisBtn.textContent = '显示';
    el.settingsModal.classList.remove('hidden');
    closeDrawers();
  }

  function closeSettingsModal() {
    el.settingsModal.classList.add('hidden');
  }

  // --- Event Listeners ---
  el.toggleLeftBtn.addEventListener('click', () => {
    if (isMobile()) {
      el.appShell.classList.toggle('left-open');
      el.appShell.classList.remove('right-open');
    } else {
      el.appShell.classList.toggle('left-collapsed');
    }
  });

  el.toggleRightBtn.addEventListener('click', () => {
    if (isNarrow()) {
      el.appShell.classList.toggle('right-open');
      el.appShell.classList.remove('left-open');
    } else {
      el.appShell.classList.toggle('right-collapsed');
    }
  });

  el.closeLeftBtn.addEventListener('click', closeDrawers);
  el.closeRightBtn.addEventListener('click', closeDrawers);
  el.drawerBackdrop.addEventListener('click', closeDrawers);

  el.openSettingsSidebarBtn.addEventListener('click', openSettingsModal);
  el.openSettingsTopBtn.addEventListener('click', openSettingsModal);
  el.bannerSettingsBtn.addEventListener('click', openSettingsModal);
  el.closeSettingsBtn.addEventListener('click', closeSettingsModal);
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });

  el.refreshHistoryBtn.addEventListener('click', async () => {
    await loadHistory(false);
    await refreshStatus();
    showToast('已刷新历史记录');
  });

  el.toggleTokenVisBtn.addEventListener('click', () => {
    const isPwd = el.inputToken.type === 'password';
    el.inputToken.type = isPwd ? 'text' : 'password';
    el.toggleTokenVisBtn.textContent = isPwd ? '隐藏' : '显示';
  });

  el.testConnBtn.addEventListener('click', async () => {
    const testUrl = normalizeServerUrl(el.inputServerUrl.value);
    const testToken = el.inputToken.value.trim();
    el.testResultBox.classList.remove('hidden', 'ok', 'err');
    el.testResultBox.textContent = '正在测试连接...';

    try {
      const t0 = performance.now();
      const hRes = await fetch(testUrl + '/api/health', { cache: 'no-store' });
      const latency = Math.max(1, Math.round(performance.now() - t0));
      if (!hRes.ok) throw new Error(`健康检查 HTTP ${hRes.status}`);
      if (testToken) {
        const sRes = await fetch(testUrl + '/api/status', {
          headers: { Authorization: `Bearer ${testToken}` },
          cache: 'no-store',
        });
        if (sRes.status === 401) {
          el.testResultBox.classList.add('err');
          el.testResultBox.textContent = `中继可达 (${latency}ms)，但 Bearer Token 校验失败 (401)`;
          return;
        }
        if (!sRes.ok) throw new Error(`状态接口 HTTP ${sRes.status}`);
        const sData = await sRes.json();
        el.testResultBox.classList.add('ok');
        el.testResultBox.textContent = `连接成功！延迟 ${latency}ms，历史消息 ${sData.messagesCount} 条，Muse ${sData.muse.online ? '在线' : '等待心跳'}`;
      } else {
        el.testResultBox.classList.add('ok');
        el.testResultBox.textContent = `中继可达 (${latency}ms)。请填写 Token 以收发消息。`;
      }
    } catch (err) {
      el.testResultBox.classList.add('err');
      el.testResultBox.textContent = `连接失败：${err.message}`;
    }
  });

  el.settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.serverUrl = normalizeServerUrl(el.inputServerUrl.value);
    state.token = el.inputToken.value.trim();
    state.clientTag = el.inputClientTag.value.trim() || detectClientTag();
    state.authFailed = false;
    await saveSettings();
    closeSettingsModal();
    addLog(`已保存设置: ${state.serverUrl}`, 'info');
    await reconnectAll();
    showToast('设置已保存并重连');
  });

  el.composerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    sendMessage(el.messageInput.value);
  });

  el.messageInput.addEventListener('input', () => {
    autoResizeInput();
    el.charCount.textContent = String(el.messageInput.value.length);
    updateSendButtonState();
  });

  el.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage(el.messageInput.value);
    }
  });

  el.messagesViewport.addEventListener('scroll', () => {
    const vp = el.messagesViewport;
    const dist = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
    state.stickyBottom = dist < 100;
    el.scrollBottomBtn.classList.toggle('hidden', state.stickyBottom);
  });

  el.scrollBottomBtn.addEventListener('click', () => scrollToBottom(true));

  // Quick prompt chips
  document.querySelectorAll('.quick-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prompt = btn.dataset.prompt || '';
      el.messageInput.value = prompt;
      autoResizeInput();
      el.charCount.textContent = String(prompt.length);
      updateSendButtonState();
      el.messageInput.focus();
    });
  });

  // Delegate code block copy buttons
  el.messageList.addEventListener('click', async (e) => {
    const btn = e.target.closest('.code-copy-btn');
    if (!btn) return;
    const text = decodeURIComponent(btn.dataset.copy || '');
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => (btn.textContent = old), 1200);
    } catch {
      showToast('复制失败');
    }
  });

  el.copyInboxCurlBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.apiSnippetBox.textContent);
      showToast('已复制 Muse 对接命令');
    } catch {
      showToast('复制失败');
    }
  });

  el.clearLogBtn.addEventListener('click', () => {
    el.eventLog.innerHTML = '';
  });

  // --- Boot ---
  async function init() {
    addLog(`Muse Tailchat 客户端启动 (${state.clientTag})`, 'info');
    await loadSettings();
    updateSendButtonState();
    renderStatus();
    await reconnectAll();

    // Periodic status refresh (keeps heartbeat relative timer accurate)
    state.pollTimer = setInterval(() => {
      if (state.token && !state.authFailed) {
        refreshStatus();
      } else {
        checkHealth();
      }
    }, 8000);
  }

  init();
})();
