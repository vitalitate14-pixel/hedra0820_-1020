/* eslint-disable no-undef */
(() => {
  const DEFAULT_COLORS = ['blue', 'turquoise', 'green', 'yellow', 'orange', 'red', 'pink', 'purple'];
  const DEFAULT_ICONS = ['circle', 'briefcase', 'dollar', 'cart', 'vacation', 'gift', 'food', 'fruit'];

  let wsPort = 18298;
  let ws = null;
  let reconnectTimer = null;
  let statePushTimer = null;
  let epIdx = 0;
  let outReqSeq = 1;

  const containerByStoreId = new Map();
  const containerByName = new Map();
  /** storeId -> { accountId, email, password, hasTotp, containerName, targetFlowUrl, autoRedirectFlow, expiresAt } */
  const pendingLoginByStoreId = new Map();
  /** reqId -> { resolve, timer } */
  const pendingServerCalls = new Map();
  /** requestId -> { tabId, rpc, postData, statusCode } */
  const rpcMetaByReqId = new Map();

  const ERROR_PAGE_TITLE_RE =
    /页面载入出错|頁面載入錯誤|无法连接|無法連線|找不到服务器|找不到伺服器|连接超时|連線逾時|Problem loading page|Server Not Found|Unable to connect|Secure Connection Failed|The connection has timed out/i;

  function isErrorTab(tab) {
    if (!tab) return false;
    const url = String(tab.url || '');
    if (/^about:(?:neterror|certerror|blocked)/i.test(url)) return true;
    const title = String(tab.title || '');
    return Boolean(title && ERROR_PAGE_TITLE_RE.test(title));
  }

  async function setTabAutoDiscardable(tabId, allowDiscard) {
    if (!Number.isFinite(Number(tabId)) || Number(tabId) <= 0) return;
    try {
      await browser.tabs.update(Number(tabId), { autoDiscardable: Boolean(allowDiscard) });
    } catch (_) {}
  }

  async function loadMeta() {
    try {
      const resp = await fetch(browser.runtime.getURL('ff-meta.json'));
      if (resp.ok) {
        const meta = await resp.json();
        if (meta && Number(meta.wsPort) > 0) wsPort = Number(meta.wsPort);
      }
    } catch (_) {}
  }

  async function refreshContainers() {
    try {
      const list = await browser.contextualIdentities.query({});
      containerByStoreId.clear();
      containerByName.clear();
      for (const c of list) {
        containerByStoreId.set(c.cookieStoreId, c);
        if (c.name) containerByName.set(c.name, c);
      }
      return list;
    } catch (_) {
      return [];
    }
  }

  async function ensureContainer(name, colorHint, iconHint) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Container name cannot be empty');
    await refreshContainers();
    const existing = containerByName.get(cleanName);
    if (existing) return existing;
    const idx = containerByStoreId.size;
    const color = DEFAULT_COLORS.includes(colorHint) ? colorHint : DEFAULT_COLORS[idx % DEFAULT_COLORS.length];
    const icon = DEFAULT_ICONS.includes(iconHint) ? iconHint : DEFAULT_ICONS[idx % DEFAULT_ICONS.length];
    const created = await browser.contextualIdentities.create({ name: cleanName, color, icon });
    containerByStoreId.set(created.cookieStoreId, created);
    containerByName.set(created.name, created);
    return created;
  }

  async function ensureNormalWindow(focusWindow = false) {
    const wins = await browser.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
    const normal = wins.find((w) => !w.incognito);
    if (normal) return normal;
    return browser.windows.create({ url: 'about:blank', focused: Boolean(focusWindow) });
  }

  async function collectState() {
    const containers = await refreshContainers();
    const tabs = await browser.tabs.query({});
    return {
      containers: containers.map((c) => ({
        cookieStoreId: c.cookieStoreId,
        name: c.name,
        color: c.color,
        icon: c.icon,
      })),
      tabs: tabs.map((t) => {
        const c = containerByStoreId.get(t.cookieStoreId);
        return {
          tabId: t.id,
          windowId: t.windowId,
          cookieStoreId: t.cookieStoreId,
          containerName: c ? c.name : '',
          url: t.url || '',
          title: t.title || '',
          active: Boolean(t.active),
          discarded: Boolean(t.discarded),
        };
      }),
    };
  }

  function sendWs(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  function callServer(type, payload = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve({ ok: false, error: 'WebSocket 未连接' });
        return;
      }
      const reqId = `ffflow_${Date.now().toString(36)}_${outReqSeq++}`;
      const timer = setTimeout(() => {
        pendingServerCalls.delete(reqId);
        resolve({ ok: false, error: '请求主进程超时' });
      }, timeoutMs);
      pendingServerCalls.set(reqId, { resolve, timer });
      const ok = sendWs({ type, ff_req_id: reqId, ...payload });
      if (!ok) {
        clearTimeout(timer);
        pendingServerCalls.delete(reqId);
        resolve({ ok: false, error: '发送失败' });
      }
    });
  }

  function scheduleStatePush(delayMs = 250) {
    if (statePushTimer) clearTimeout(statePushTimer);
    statePushTimer = setTimeout(async () => {
      statePushTimer = null;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const state = await collectState();
      sendWs({ type: 'ff_flow_state', data: state });
    }, delayMs);
  }

  // ── 核心 1：零页面注入的 webRequest.filterResponseData（直接从浏览器底层截获 ogiZ0b / as29s / SPrCad 的请求体与响应体）──
  function decodeRequestBody(requestBody) {
    if (!requestBody) return '';
    if (requestBody.formData && requestBody.formData['f.req']) {
      const v = requestBody.formData['f.req'];
      return Array.isArray(v) ? String(v[0] || '') : String(v || '');
    }
    if (Array.isArray(requestBody.raw) && requestBody.raw.length > 0) {
      try {
        const decoder = new TextDecoder('utf-8');
        let rawText = '';
        for (const part of requestBody.raw) {
          if (part && part.bytes) rawText += decoder.decode(part.bytes, { stream: true });
        }
        rawText += decoder.decode();
        return rawText;
      } catch (_) {}
    }
    return '';
  }

  try {
    browser.webRequest.onBeforeRequest.addListener(
      (details) => {
        try {
          if (!details || details.tabId < 0) return;
          const url = String(details.url || '');
          const m = url.match(/[?&]rpcids=([^&]+)/);
          if (!m) return;
          const rpcRaw = decodeURIComponent(m[1] || '');
          const rpcs = rpcRaw.split(',').map((x) => x.trim()).filter(Boolean);
          const matchedRpc = rpcs.includes('ogiZ0b')
            ? 'ogiZ0b'
            : rpcs.includes('as29s')
              ? 'as29s'
              : rpcs.includes('SPrCad')
                ? 'SPrCad'
                : null;
          if (!matchedRpc) return;

          const postData = decodeRequestBody(details.requestBody);
          rpcMetaByReqId.set(details.requestId, {
            tabId: details.tabId,
            rpc: matchedRpc,
            postData,
            statusCode: 200,
          });
          sendWs({
            type: 'flow_rpc_start',
            tabId: details.tabId,
            requestId: details.requestId,
            rpc: matchedRpc,
            rpcRaw,
            postData,
          });

          if (typeof browser.webRequest.filterResponseData === 'function') {
            const filter = browser.webRequest.filterResponseData(details.requestId);
            const chunks = [];
            filter.ondata = (event) => {
              chunks.push(event.data);
              filter.write(event.data);
            };
            filter.onstop = () => {
              try {
                filter.disconnect();
              } catch (_) {}
              const meta = rpcMetaByReqId.get(details.requestId);
              rpcMetaByReqId.delete(details.requestId);
              try {
                const totalLen = chunks.reduce((acc, ab) => acc + ab.byteLength, 0);
                const merged = new Uint8Array(totalLen);
                let offset = 0;
                for (const ab of chunks) {
                  merged.set(new Uint8Array(ab), offset);
                  offset += ab.byteLength;
                }
                const body = new TextDecoder('utf-8').decode(merged);
                sendWs({
                  type: 'flow_rpc_done',
                  tabId: details.tabId,
                  requestId: details.requestId,
                  rpc: matchedRpc,
                  statusCode: meta ? meta.statusCode : 200,
                  body,
                });
              } catch (decErr) {
                sendWs({
                  type: 'flow_rpc_error',
                  tabId: details.tabId,
                  requestId: details.requestId,
                  rpc: matchedRpc,
                  error: String(decErr && decErr.message ? decErr.message : decErr),
                });
              }
            };
            filter.onerror = () => {
              rpcMetaByReqId.delete(details.requestId);
              sendWs({
                type: 'flow_rpc_error',
                tabId: details.tabId,
                requestId: details.requestId,
                rpc: matchedRpc,
                error: String(filter.error || 'stream_error'),
              });
            };
          }
        } catch (_) {}
      },
      { urls: ['https://flow.google.com/*/batchexecute*', 'https://flow.google.com/batchexecute*'] },
      ['blocking', 'requestBody'],
    );

    browser.webRequest.onHeadersReceived.addListener(
      (details) => {
        const meta = rpcMetaByReqId.get(details.requestId);
        if (meta && details.statusCode) {
          meta.statusCode = details.statusCode;
        }
      },
      { urls: ['https://flow.google.com/*/batchexecute*', 'https://flow.google.com/batchexecute*'] },
    );

    browser.webRequest.onErrorOccurred.addListener(
      (details) => {
        const meta = rpcMetaByReqId.get(details.requestId);
        if (meta) {
          rpcMetaByReqId.delete(details.requestId);
          sendWs({
            type: 'flow_rpc_error',
            tabId: details.tabId,
            requestId: details.requestId,
            rpc: meta.rpc,
            error: String(details.error || 'network_error'),
          });
        }
      },
      { urls: ['https://flow.google.com/*/batchexecute*', 'https://flow.google.com/batchexecute*'] },
    );
  } catch (e) {
    console.warn('[FlowFF] webRequest hook init error', e);
  }

  // ── 核心 2：原生 browser.downloads 实时追踪 2K/4K 落盘路径 ──
  const downloadInfoById = new Map();
  try {
    browser.downloads.onCreated.addListener((item) => {
      if (!item) return;
      downloadInfoById.set(item.id, {
        id: item.id,
        filename: item.filename || '',
        url: item.url || '',
        mime: item.mime || '',
      });
    });
    browser.downloads.onChanged.addListener(async (delta) => {
      if (!delta || !delta.id) return;
      const prev = downloadInfoById.get(delta.id) || { id: delta.id, filename: '', url: '', mime: '' };
      if (delta.filename && delta.filename.current) prev.filename = delta.filename.current;
      downloadInfoById.set(delta.id, prev);
      if (delta.state && delta.state.current === 'complete') {
        const [full] = await browser.downloads.search({ id: delta.id }).catch(() => []);
        const filename = (full && full.filename) || prev.filename || '';
        const fileSize = (full && full.fileSize) || 0;
        const url = (full && full.url) || prev.url || '';
        const mime = (full && full.mime) || prev.mime || '';
        downloadInfoById.delete(delta.id);
        sendWs({
          type: 'flow_download_done',
          downloadId: delta.id,
          filename,
          fileSize,
          url,
          mime,
        });
      } else if (delta.state && delta.state.current === 'interrupted') {
        downloadInfoById.delete(delta.id);
      }
    });
  } catch (_) {}

  async function openContainerTab(params) {
    const containerName = String(params?.containerName || '').trim();
    const url = String(params?.url || 'https://flow.google.com/?hl=zh-CN').trim();
    const active = params?.active === true;
    const focusWindow = params?.focusWindow === true;

    let storeId = String(params?.cookieStoreId || '').trim();
    let finalContainerName = containerName;
    if (!storeId) {
      const c = await ensureContainer(containerName, params?.color, params?.icon);
      storeId = c.cookieStoreId;
      finalContainerName = c.name;
    } else {
      await refreshContainers();
      const c = containerByStoreId.get(storeId);
      if (!c) {
        const created = await ensureContainer(containerName || storeId, params?.color, params?.icon);
        storeId = created.cookieStoreId;
        finalContainerName = created.name;
      } else if (!finalContainerName) {
        finalContainerName = c.name;
      }
    }

    const win = await ensureNormalWindow(focusWindow);
    const allTabs = await browser.tabs.query({ windowId: win.id });
    const existing = allTabs.find((t) => t.cookieStoreId === storeId && !isErrorTab(t));
    if (existing && params?.reuseExisting !== false) {
      await browser.tabs.update(existing.id, {
        ...(params?.forceNavigate ? { url } : {}),
        active,
        autoDiscardable: false,
      });
      if (focusWindow) await browser.windows.update(win.id, { focused: true }).catch(() => {});
      scheduleStatePush(200);
      return {
        ok: true,
        tabId: existing.id,
        windowId: win.id,
        cookieStoreId: storeId,
        containerName: finalContainerName,
        url: params?.forceNavigate ? url : existing.url || url,
      };
    }

    // 清理初始空白页（只剩空白页时切到新建的 Flow 标签页，防止火狐停留在 about:newtab / about:home 空白画面）
    const blankTabs = allTabs.filter(
      (t) =>
        (t.url === 'about:blank' || t.url === 'about:newtab' || t.url === 'about:home') &&
        t.cookieStoreId === 'firefox-default',
    );
    const shouldActivate = active || (blankTabs.length > 0 && allTabs.length === blankTabs.length);
    const created = await browser.tabs.create({
      windowId: win.id,
      cookieStoreId: storeId,
      url,
      active: shouldActivate,
    });
    await setTabAutoDiscardable(created.id, false);
    if (blankTabs.length > 0 && allTabs.length === blankTabs.length) {
      await browser.tabs.remove(blankTabs.map((t) => t.id)).catch(() => {});
    }
    if (focusWindow) await browser.windows.update(win.id, { focused: true }).catch(() => {});
    scheduleStatePush(200);
    return {
      ok: true,
      tabId: created.id,
      windowId: win.id,
      cookieStoreId: storeId,
      containerName: finalContainerName,
      url: created.url || url,
    };
  }

  async function handleCommand(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.ff_resp_id && pendingServerCalls.has(msg.ff_resp_id)) {
      const entry = pendingServerCalls.get(msg.ff_resp_id);
      pendingServerCalls.delete(msg.ff_resp_id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }

    const reqId = msg.request_id;
    const action = msg.action;
    const params = msg.params || {};

    try {
      if (action === 'ff_list_state') {
        const state = await collectState();
        if (reqId) sendWs({ request_id: reqId, ok: true, data: state });
        return;
      }

      if (action === 'ff_open_flow_tab') {
        const res = await openContainerTab(params);
        if (reqId) sendWs({ request_id: reqId, ...res });
        return;
      }

      if (action === 'ff_arm_login_helper') {
        const storeId = String(params?.cookieStoreId || '').trim();
        if (storeId) {
          pendingLoginByStoreId.set(storeId, {
            accountId: Number(params?.accountId) || 0,
            email: String(params?.email || ''),
            password: String(params?.password || ''),
            hasTotp: Boolean(params?.hasTotp),
            containerName: String(params?.containerName || ''),
            targetFlowUrl: String(params?.targetFlowUrl || 'https://flow.google.com/?hl=zh-CN'),
            autoRedirectFlow: params?.autoRedirectFlow !== false,
            expiresAt: Date.now() + 20 * 60 * 1000,
          });
        }
        if (reqId) sendWs({ request_id: reqId, ok: Boolean(storeId) });
        return;
      }

      if (action === 'ff_navigate_tab') {
        const tabId = Number(params?.tabId);
        const url = String(params?.url || '');
        if (!Number.isFinite(tabId) || tabId <= 0 || !url) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 tabId 或 url' });
          return;
        }
        const tab = await browser.tabs.update(tabId, {
          url,
          autoDiscardable: false,
          ...(typeof params?.active === 'boolean' ? { active: params.active } : {}),
        });
        scheduleStatePush(250);
        if (reqId) sendWs({ request_id: reqId, ok: true, tabId: tab.id, url: tab.url || url });
        return;
      }

      if (action === 'ff_close_tab_id') {
        const tabId = Number(params?.tabId);
        if (!Number.isFinite(tabId) || tabId <= 0) {
          if (reqId) sendWs({ request_id: reqId, ok: true, closed: 0 });
          return;
        }
        const tInfo = await browser.tabs.get(tabId).catch(() => null);
        if (!tInfo) {
          if (reqId) sendWs({ request_id: reqId, ok: true, closed: 0 });
          return;
        }
        const winTabs = await browser.tabs.query({ windowId: tInfo.windowId });
        if (winTabs.length <= 1) {
          await browser.tabs.create({ windowId: tInfo.windowId, url: 'about:blank', active: false }).catch(() => {});
        }
        await browser.tabs.remove(tabId).catch(() => {});
        scheduleStatePush(200);
        if (reqId) sendWs({ request_id: reqId, ok: true, closed: 1 });
        return;
      }

      if (action === 'ff_focus_tab') {
        const tabId = Number(params?.tabId);
        const tab = Number.isFinite(tabId) && tabId > 0 ? await browser.tabs.get(tabId).catch(() => null) : null;
        if (tab) {
          await browser.tabs.update(tab.id, { active: true, autoDiscardable: false }).catch(() => {});
          await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
          if (reqId) sendWs({ request_id: reqId, ok: true, tabId: tab.id });
          return;
        }
        const win = await ensureNormalWindow(true);
        await browser.windows.update(win.id, { focused: true }).catch(() => {});
        if (reqId) sendWs({ request_id: reqId, ok: true });
        return;
      }

      if (action === 'ff_get_cookies') {
        const storeId = String(params?.cookieStoreId || 'firefox-default');
        const urls = Array.isArray(params?.urls) ? params.urls : ['https://flow.google.com/', 'https://lh3.googleusercontent.com/'];
        const seen = new Set();
        const cookies = [];
        for (const u of urls) {
          const list = await browser.cookies.getAll({ storeId, url: u }).catch(() => []);
          for (const c of list || []) {
            if (!c?.name || seen.has(c.name)) continue;
            seen.add(c.name);
            cookies.push({ name: c.name, value: c.value, domain: c.domain });
          }
        }
        if (reqId) sendWs({ request_id: reqId, ok: true, cookies });
        return;
      }

      if (action === 'ff_exec_in_tab') {
        const tabId = Number(params?.tabId);
        const code = String(params?.code || '');
        if (!Number.isFinite(tabId) || tabId <= 0 || !code) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 tabId 或脚本' });
          return;
        }
        await setTabAutoDiscardable(tabId, false);
        const tabInfo = await browser.tabs.get(tabId).catch(() => null);
        if (!tabInfo) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '标签页已关闭' });
          return;
        }
        const results = await browser.tabs.executeScript(tabId, { code, runAt: 'document_idle' });
        if (reqId) sendWs({ request_id: reqId, ok: true, result: results ? results[0] : null });
        return;
      }

      if (reqId) sendWs({ request_id: reqId, ok: false, error: `未知动作: ${action}` });
    } catch (err) {
      if (reqId) sendWs({ request_id: reqId, ok: false, error: String(err && err.message ? err.message : err) });
    }
  }

  function scheduleReconnect(delayMs = 2000) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, delayMs);
  }

  function connectWs() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const hosts = ['127.0.0.1', 'localhost'];
    const host = hosts[epIdx % hosts.length];
    epIdx = (epIdx + 1) % hosts.length;
    try {
      const sock = new WebSocket(`ws://${host}:${wsPort}`);
      ws = sock;
      sock.addEventListener('open', async () => {
        if (ws !== sock) return;
        const state = await collectState();
        sendWs({ type: 'ff_flow_online', data: state });
      });
      sock.addEventListener('message', (ev) => {
        if (ws !== sock) return;
        try {
          handleCommand(JSON.parse(String(ev.data || '{}')));
        } catch (_) {}
      });
      sock.addEventListener('close', () => {
        if (ws !== sock) return;
        ws = null;
        scheduleReconnect(2000);
      });
      sock.addEventListener('error', () => {
        try { sock.close(); } catch (_) {}
      });
    } catch (_) {
      scheduleReconnect(2500);
    }
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    const tab = sender && sender.tab;
    const storeId = (tab && tab.cookieStoreId) || 'firefox-default';
    if (msg && msg.type === 'get_login_helper_context') {
      const entry = pendingLoginByStoreId.get(storeId);
      if (!entry || Date.now() > entry.expiresAt) {
        if (entry) pendingLoginByStoreId.delete(storeId);
        return Promise.resolve({ active: false });
      }
      return Promise.resolve({ active: true, ...entry });
    }
    if (msg && msg.type === 'dismiss_login_helper') {
      pendingLoginByStoreId.delete(storeId);
      return Promise.resolve({ ok: true });
    }
    if (msg && msg.type === 'request_live_totp') {
      return callServer('ff_request_totp', { accountId: Number(msg.accountId) || 0 });
    }
    return undefined;
  });

  browser.tabs.onCreated.addListener(() => scheduleStatePush(200));
  browser.tabs.onRemoved.addListener(() => scheduleStatePush(200));
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete' || 'discarded' in changeInfo) {
      scheduleStatePush(300);
    }
  });
  browser.contextualIdentities.onCreated.addListener(() => scheduleStatePush(200));
  browser.contextualIdentities.onRemoved.addListener(() => scheduleStatePush(200));

  (async () => {
    await loadMeta();
    await refreshContainers();
    connectWs();
    setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        scheduleStatePush(100);
      } else {
        connectWs();
      }
    }, 10000);
  })();
})();
