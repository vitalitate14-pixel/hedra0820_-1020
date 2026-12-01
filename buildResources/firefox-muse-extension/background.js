/* eslint-disable no-undef */
(() => {
  const DEFAULT_COLORS = ['blue', 'turquoise', 'green', 'yellow', 'orange', 'red', 'pink', 'purple'];
  const DEFAULT_ICONS = ['circle', 'briefcase', 'dollar', 'cart', 'vacation', 'gift', 'food', 'fruit'];

  let ffInstanceId = 'ff-1';
  let wsPort = 18198;
  let ws = null;
  let reconnectTimer = null;
  let statePushTimer = null;
  let epIdx = 0;
  let outReqSeq = 1;

  const containerByStoreId = new Map();
  const containerByName = new Map();
  /** storeId -> { accountId, email, containerName, autoSubmitUntil } */
  const accountByStoreId = new Map();
  /** storeId -> { accountId, email, password, hasTotp, containerName, autoRedirectMuse, expiresAt } */
  const pendingLoginByStoreId = new Map();
  /** reqId -> { resolve, timer } 用于向主进程发起反向查询（如实时计算 2FA TOTP） */
  const pendingServerCalls = new Map();

  const ERROR_PAGE_TITLE_RE = /页面载入出错|頁面載入錯誤|无法连接|無法連線|找不到服务器|找不到伺服器|连接超时|連線逾時|Problem loading page|Server Not Found|Unable to connect|Secure Connection Failed|The connection has timed out/i;

  function isErrorTab(tab) {
    if (!tab) return false;
    const url = String(tab.url || '');
    if (/^about:(?:neterror|certerror|blocked)/i.test(url)) return true;
    const title = String(tab.title || '');
    if (title && ERROR_PAGE_TITLE_RE.test(title)) return true;
    return false;
  }

  async function setTabAutoDiscardable(tabId, allowDiscard) {
    if (!Number.isFinite(Number(tabId)) || Number(tabId) <= 0) return;
    try {
      await browser.tabs.update(Number(tabId), { autoDiscardable: Boolean(allowDiscard) });
    } catch (_) {}
  }

  function waitForTabReady(tabId, timeoutMs = 10000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (tab) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        try { browser.tabs.onUpdated.removeListener(onUpdated); } catch (_) {}
        try { browser.tabs.onRemoved.removeListener(onRemoved); } catch (_) {}
        resolve(tab || null);
      };
      const checkNow = async () => {
        const t = await browser.tabs.get(tabId).catch(() => null);
        if (!t) { done(null); return; }
        if (!t.discarded && t.status === 'complete') done(t);
      };
      const onUpdated = (id, changeInfo, tab) => {
        if (id !== tabId) return;
        if (changeInfo.status === 'complete' && tab && !tab.discarded) {
          done(tab);
        }
      };
      const onRemoved = (id) => {
        if (id === tabId) done(null);
      };
      try { browser.tabs.onUpdated.addListener(onUpdated); } catch (_) {}
      try { browser.tabs.onRemoved.addListener(onRemoved); } catch (_) {}
      const poller = setInterval(checkNow, 400);
      const timer = setTimeout(async () => {
        const latest = await browser.tabs.get(tabId).catch(() => null);
        done(latest);
      }, Math.max(1500, Number(timeoutMs) || 10000));
      checkNow();
    });
  }

  async function ensureTabAwake(tabId, opts = {}) {
    const id = Number(tabId);
    if (!Number.isFinite(id) || id <= 0) {
      return { ok: false, error: '无效 tabId' };
    }
    const tabInfo = await browser.tabs.get(id).catch(() => null);
    if (!tabInfo) {
      return { ok: false, error: '标签页已关闭' };
    }
    // 正在干活的标签一律设为禁止自动休眠，防止运行中被系统卸载
    await setTabAutoDiscardable(id, false);

    const forceReload = Boolean(opts.forceReload);
    const fallbackUrl = String(opts.fallbackUrl || '').trim();
    const timeoutMs = Math.max(2000, Math.min(20000, Number(opts.timeoutMs) || 10000));
    const needsWake = forceReload || Boolean(tabInfo.discarded) || isErrorTab(tabInfo);
    if (!needsWake) {
      return { ok: true, woken: false, tab: tabInfo };
    }

    try {
      const isBlankOrErr = isErrorTab(tabInfo) || !tabInfo.url || tabInfo.url === 'about:blank' || tabInfo.url === 'about:newtab';
      if (fallbackUrl && isBlankOrErr) {
        await browser.tabs.update(id, { url: fallbackUrl, autoDiscardable: false });
      } else {
        await browser.tabs.reload(id);
      }
    } catch (e) {
      if (fallbackUrl) {
        await browser.tabs.update(id, { url: fallbackUrl, autoDiscardable: false }).catch(() => {});
      }
    }

    const readyTab = await waitForTabReady(id, timeoutMs);
    if (!readyTab) {
      return { ok: false, error: '标签页唤醒期间已关闭' };
    }
    await setTabAutoDiscardable(id, false);
    scheduleStatePush(250);
    return { ok: true, woken: true, tab: readyTab };
  }

  async function loadMeta() {
    try {
      const resp = await fetch(browser.runtime.getURL('ff-meta.json'));
      if (resp.ok) {
        const meta = await resp.json();
        if (meta && meta.ffInstanceId) ffInstanceId = String(meta.ffInstanceId);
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
    const created = await browser.contextualIdentities.create({
      name: cleanName,
      color,
      icon,
    });
    containerByStoreId.set(created.cookieStoreId, created);
    containerByName.set(created.name, created);
    return created;
  }

  // 批量注册时为每个注册容器单独弹出的窗口 id（主窗口选取时排除，避免邮箱页塞进注册小窗）
  const signupWindowIds = new Set();
  let signupWindowSeq = 0;
  try {
    browser.windows.onRemoved.addListener((wid) => signupWindowIds.delete(wid));
  } catch (_) {}

  async function ensureNormalWindow(focusWindow = false) {
    const wins = await browser.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
    const normal = wins.find((w) => !w.incognito && !signupWindowIds.has(w.id)) || wins.find((w) => !w.incognito);
    if (normal) return normal;
    return browser.windows.create({ url: 'about:blank', focused: Boolean(focusWindow) });
  }

  async function resolveStoreIdsFromParams(params) {
    await refreshContainers();
    const storeIdSet = new Set(
      Array.isArray(params?.cookieStoreIds) ? params.cookieStoreIds.map(String).filter(Boolean) : [],
    );
    if (params?.cookieStoreId) {
      storeIdSet.add(String(params.cookieStoreId).trim());
    }
    const resolvedStoreMap = {};
    const names = Array.isArray(params?.containerNames) ? params.containerNames.map(String).filter(Boolean) : [];
    if (params?.containerName) {
      names.push(String(params.containerName).trim());
    }
    for (const name of names) {
      const c = containerByName.get(name);
      if (c && c.cookieStoreId) {
        storeIdSet.add(c.cookieStoreId);
        resolvedStoreMap[name] = c.cookieStoreId;
      }
    }
    return { storeIdSet, resolvedStoreMap };
  }

  async function collectState() {
    const containers = await refreshContainers();
    const tabs = await browser.tabs.query({});
    const containerInfos = await Promise.all(
      containers.map(async (c) => {
        let hasMuseSession = false;
        let hasGoogleSession = false;
        try {
          const cks = await browser.cookies.getAll({ storeId: c.cookieStoreId, name: 'hatch_sess' });
          hasMuseSession =
            Array.isArray(cks) &&
            cks.some((ck) => ck && ck.value && /muse\.ai/i.test(String(ck.domain || '')));
        } catch (_) {}
        try {
          const gCks = await browser.cookies.getAll({ storeId: c.cookieStoreId, name: 'SAPISID' });
          hasGoogleSession =
            Array.isArray(gCks) &&
            gCks.some((ck) => ck && ck.value && /(^|\.)google\.com$/i.test(String(ck.domain || '')));
        } catch (_) {}
        return {
          cookieStoreId: c.cookieStoreId,
          name: c.name,
          color: c.color,
          icon: c.icon,
          hasMuseSession,
          hasGoogleSession,
        };
      }),
    );
    return {
      ffInstanceId,
      extVersion: (browser.runtime.getManifest && browser.runtime.getManifest().version) || '1.5.3',
      capabilities: { flow: true, flowHook: true, flowHookVersion: 4 },
      containers: containerInfos,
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

  function callServer(type, payload, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve({ ok: false, error: '未连接主控服务' });
        return;
      }
      const reqId = `ff_srv_${Date.now()}_${outReqSeq++}`;
      const timer = setTimeout(() => {
        pendingServerCalls.delete(reqId);
        resolve({ ok: false, error: '请求主控服务超时' });
      }, timeoutMs);
      pendingServerCalls.set(reqId, { resolve, timer });
      const ok = sendWs({
        type,
        ffInstanceId,
        ff_req_id: reqId,
        ...payload,
      });
      if (!ok) {
        clearTimeout(timer);
        pendingServerCalls.delete(reqId);
        resolve({ ok: false, error: '发送请求失败' });
      }
    });
  }

  function scheduleStatePush(delayMs = 250) {
    if (statePushTimer) clearTimeout(statePushTimer);
    statePushTimer = setTimeout(async () => {
      statePushTimer = null;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const state = await collectState();
      sendWs({
        type: 'ff_controller_state',
        ffInstanceId,
        data: state,
      });
    }, delayMs);
  }

  async function openContainerTab(params) {
    const targetUrl = String(params?.url || 'https://muse.ai/').trim() || 'https://muse.ai/';
    const active = params?.active !== false;
    const focusWindow = Boolean(params?.focusWindow);
    const reuseExisting = params?.reuseExisting !== false;
    const reuseOnlySameHost = Boolean(params?.reuseOnlySameHost);

    let storeId = String(params?.cookieStoreId || '').trim();
    let containerName = String(params?.containerName || '').trim();

    await refreshContainers();
    if (storeId && !containerByStoreId.has(storeId) && containerName) {
      const created = await ensureContainer(containerName, params?.color, params?.icon);
      storeId = created.cookieStoreId;
    } else if (!storeId && containerName) {
      const created = await ensureContainer(containerName, params?.color, params?.icon);
      storeId = created.cookieStoreId;
    } else if (storeId && containerByStoreId.has(storeId)) {
      containerName = containerByStoreId.get(storeId).name;
    }

    if (!storeId) {
      return { ok: false, error: '未指定有效的 Firefox 容器身份' };
    }

    if (params?.email || params?.accountId) {
      const prevAcc = accountByStoreId.get(storeId) || {};
      accountByStoreId.set(storeId, {
        accountId: Number(params.accountId) || prevAcc.accountId || 0,
        email: String(params.email || prevAcc.email || '').trim(),
        containerName: containerName || prevAcc.containerName || '',
        autoSubmitUntil: params.autoSubmitMuseEmail ? Date.now() + 20 * 1000 : prevAcc.autoSubmitUntil || 0,
      });
    }

    // 单独窗口模式：该容器标签独占一个小窗口，始终是本窗口的可见标签，不会被其它任务切到后台
    if (params?.newWindow) {
      const slot = signupWindowSeq++ % 6;
      const geo = { width: 980, height: 820, left: 60 + slot * 50, top: 50 + slot * 36 };
      let created = null;
      try {
        created = await browser.windows.create({ url: targetUrl, cookieStoreId: storeId, focused: Boolean(focusWindow), ...geo });
      } catch (_) {
        try {
          created = await browser.windows.create({ url: targetUrl, cookieStoreId: storeId, ...geo });
        } catch (_) {
          created = null;
        }
      }
      const newTab = created && Array.isArray(created.tabs) ? created.tabs[0] : null;
      if (created && newTab) {
        signupWindowIds.add(created.id);
        await setTabAutoDiscardable(newTab.id, false);
        scheduleStatePush(300);
        return {
          ok: true,
          reused: false,
          tabId: newTab.id,
          windowId: created.id,
          cookieStoreId: storeId,
          containerName,
          separateWindow: true,
        };
      }
      // 创建失败则回退为主窗口内标签页
    }

    const win = await ensureNormalWindow(focusWindow);
    const existingTabs = await browser.tabs.query({ cookieStoreId: storeId });

    if (reuseExisting && existingTabs.length > 0) {
      const targetHost = (() => {
        try {
          return new URL(targetUrl).hostname.toLowerCase();
        } catch {
          return '';
        }
      })();
      const matching = existingTabs.find((t) => {
        try {
          const u = new URL(t.url || '');
          if (!targetHost) return true;
          return u.hostname.toLowerCase() === targetHost || u.hostname.toLowerCase().endsWith('.' + targetHost);
        } catch {
          return false;
        }
      });
      const chosen = matching || (reuseOnlySameHost ? null : existingTabs[0]);
      if (chosen) {
        await setTabAutoDiscardable(chosen.id, false);
        if (!matching || isErrorTab(chosen) || params?.forceNavigate) {
          await browser.tabs.update(chosen.id, { url: targetUrl, active, autoDiscardable: false });
        } else if (active) {
          await browser.tabs.update(chosen.id, { active: true, autoDiscardable: false });
          if (chosen.discarded) {
            await browser.tabs.reload(chosen.id).catch(() => {});
          }
        } else if (chosen.discarded) {
          await browser.tabs.reload(chosen.id).catch(() => {});
        }
        if (active && focusWindow) {
          await browser.windows.update(chosen.windowId, { focused: true }).catch(() => {});
        }
        scheduleStatePush(300);
        return {
          ok: true,
          reused: true,
          tabId: chosen.id,
          windowId: chosen.windowId,
          cookieStoreId: storeId,
          containerName,
          url: (!matching || isErrorTab(chosen) || params?.forceNavigate) ? targetUrl : (chosen.url || targetUrl),
        };
      }
    }

    const preTabsInWin = await browser.tabs.query({ windowId: win.id }).catch(() => []);
    const preBlanks = preTabsInWin.filter(
      (t) =>
        t.cookieStoreId === 'firefox-default' &&
        (t.url === 'about:blank' || t.url === 'about:newtab' || t.url === 'about:home'),
    );
    const shouldActivateNew = active || (preBlanks.length > 0 && preTabsInWin.length === preBlanks.length);

    const tab = await browser.tabs.create({
      windowId: win.id,
      url: targetUrl,
      cookieStoreId: storeId,
      active: shouldActivateNew,
    });
    await setTabAutoDiscardable(tab.id, false);

    // 关闭默认新建窗口自带的空白 about:blank / about:newtab / about:home 标签页（保留新容器标签即可）
    try {
      const allInWin = await browser.tabs.query({ windowId: win.id });
      const blanks = allInWin.filter(
        (t) =>
          t.id !== tab.id &&
          t.cookieStoreId === 'firefox-default' &&
          (t.url === 'about:blank' || t.url === 'about:newtab' || t.url === 'about:home'),
      );
      if (blanks.length > 0 && allInWin.length > blanks.length) {
        await browser.tabs.remove(blanks.map((b) => b.id)).catch(() => {});
      }
    } catch (_) {}

    if (active && focusWindow) {
      await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    scheduleStatePush(300);
    return {
      ok: true,
      reused: false,
      tabId: tab.id,
      windowId: tab.windowId,
      cookieStoreId: storeId,
      containerName,
      url: tab.url || targetUrl,
    };
  }

  async function closeContainerTabs(params) {
    const tabIdSet = new Set(Array.isArray(params?.tabIds) ? params.tabIds.map(Number).filter(Number.isFinite) : []);
    const { storeIdSet, resolvedStoreMap } = await resolveStoreIdsFromParams(params);
    const allTabs = await browser.tabs.query({});
    const targets = allTabs.filter((t) => tabIdSet.has(t.id) || storeIdSet.has(t.cookieStoreId));
    if (!targets.length) return { ok: true, closedCount: 0, resolvedStoreMap };

    // 防止关掉最后一个标签导致整个 Firefox 浏览器窗口退出，关前按窗口保底一个 about:blank 锚点页
    const targetsByWin = new Map();
    for (const t of targets) {
      if (!targetsByWin.has(t.windowId)) targetsByWin.set(t.windowId, []);
      targetsByWin.get(t.windowId).push(t.id);
    }

    let closedCount = 0;
    for (const [winId, ids] of targetsByWin.entries()) {
      const winTabs = allTabs.filter((t) => t.windowId === winId);
      const remaining = winTabs.filter((t) => !ids.includes(t.id));
      if (remaining.length === 0) {
        await browser.tabs.create({ windowId: winId, url: 'about:blank', active: false }).catch(() => {});
      }
      await browser.tabs.remove(ids).catch(() => {});
      closedCount += ids.length;
    }

    scheduleStatePush(250);
    return { ok: true, closedCount, resolvedStoreMap };
  }

  async function handleCommand(msg) {
    if (msg && msg.ff_resp_id && pendingServerCalls.has(msg.ff_resp_id)) {
      const item = pendingServerCalls.get(msg.ff_resp_id);
      clearTimeout(item.timer);
      pendingServerCalls.delete(msg.ff_resp_id);
      item.resolve(msg);
      return;
    }

    const action = msg && (msg.action || msg.type);
    const reqId = (msg && msg.request_id) || '';
    const params = (msg && msg.params) || {};

    if (action === 'ping') {
      sendWs({ type: 'pong', ffInstanceId });
      return;
    }

    if (action === 'server_hello') {
      const state = await collectState();
      sendWs({
        type: 'ff_controller_online',
        ffInstanceId,
        data: state,
      });
      return;
    }

    try {
      if (action === 'ff_sync_containers') {
        const reqList = Array.isArray(params?.containers) ? params.containers : [];
        const containerMap = {};
        for (const item of reqList) {
          const name = typeof item === 'string' ? item : item?.name;
          if (!name) continue;
          const c = await ensureContainer(name, item?.color, item?.icon);
          containerMap[name] = c.cookieStoreId;
          if (item && typeof item === 'object' && (item.email || item.accountId)) {
            const prevAcc = accountByStoreId.get(c.cookieStoreId) || {};
            accountByStoreId.set(c.cookieStoreId, {
              accountId: Number(item.accountId) || prevAcc.accountId || 0,
              email: String(item.email || prevAcc.email || '').trim(),
              containerName: name,
              autoSubmitUntil: prevAcc.autoSubmitUntil || 0,
            });
          }
        }
        const state = await collectState();
        if (reqId) sendWs({ request_id: reqId, ok: true, containerMap, data: state });
        return;
      }

      if (action === 'ff_list_state') {
        const state = await collectState();
        if (reqId) sendWs({ request_id: reqId, ok: true, data: state });
        return;
      }

      if (action === 'ff_open_tab') {
        const res = await openContainerTab(params);
        if (reqId) sendWs({ request_id: reqId, ...res });
        return;
      }

      if (action === 'ff_arm_login_helper') {
        let openRes = {
          ok: true,
          cookieStoreId: String(params?.cookieStoreId || ''),
          containerName: String(params?.containerName || ''),
          tabId: 0,
        };
        if (params?.noOpenTab) {
          await refreshContainers();
          if (!openRes.cookieStoreId && openRes.containerName) {
            const c = await ensureContainer(openRes.containerName);
            openRes.cookieStoreId = c.cookieStoreId;
          }
        } else {
          openRes = await openContainerTab({
            containerName: params?.containerName,
            cookieStoreId: params?.cookieStoreId,
            url: params?.url || 'https://accounts.google.com/ServiceLogin?hl=zh-CN',
            active: params?.active !== false,
            focusWindow: params?.focusWindow !== false,
            reuseExisting: params?.reuseExisting !== false,
            reuseOnlySameHost: Boolean(params?.reuseOnlySameHost),
          });
        }
        if (openRes.ok && openRes.cookieStoreId) {
          pendingLoginByStoreId.set(openRes.cookieStoreId, {
            accountId: Number(params?.accountId) || 0,
            email: String(params?.email || ''),
            password: String(params?.password || ''),
            hasTotp: Boolean(params?.hasTotp),
            containerName: openRes.containerName || String(params?.containerName || ''),
            autoRedirectMuse: params?.autoRedirectMuse !== false,
            targetRedirectUrl: String(params?.targetRedirectUrl || ''),
            expiresAt: Date.now() + 15 * 60 * 1000,
          });
        }
        if (reqId) sendWs({ request_id: reqId, ...openRes });
        return;
      }

      if (action === 'ff_navigate_tab') {
        const tabId = Number(params?.tabId);
        const url = String(params?.url || '');
        if (!Number.isFinite(tabId) || tabId <= 0 || !url) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 tabId 或 url' });
          return;
        }
        const updateProps = { url };
        if (typeof params?.active === 'boolean') updateProps.active = params.active;
        const tab = await browser.tabs.update(tabId, updateProps);
        scheduleStatePush(250);
        if (reqId) sendWs({ request_id: reqId, ok: true, tabId: tab.id, url: tab.url || url });
        return;
      }

      if (action === 'ff_close_tab_id') {
        const tabId = Number(params?.tabId);
        if (!Number.isFinite(tabId) || tabId <= 0) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 tabId' });
          return;
        }
        const tInfo = await browser.tabs.get(tabId).catch(() => null);
        if (!tInfo) {
          if (reqId) sendWs({ request_id: reqId, ok: true, closedCount: 0 });
          return;
        }
        const winTabs = await browser.tabs.query({ windowId: tInfo.windowId });
        if (winTabs.length <= 1) {
          await browser.tabs.create({ windowId: tInfo.windowId, url: 'about:blank', active: false }).catch(() => {});
        }
        await browser.tabs.remove(tabId).catch(() => {});
        scheduleStatePush(250);
        if (reqId) sendWs({ request_id: reqId, ok: true, closedCount: 1 });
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

      if (action === 'ff_list_container_tabs') {
        const { storeIdSet, resolvedStoreMap } = await resolveStoreIdsFromParams(params);
        const allTabs = await browser.tabs.query({});
        const tabs = allTabs
          .filter((t) => storeIdSet.has(t.cookieStoreId))
          .map((t) => ({
            tabId: t.id,
            windowId: t.windowId,
            cookieStoreId: t.cookieStoreId,
            containerName: (containerByStoreId.get(t.cookieStoreId) || {}).name || '',
            url: t.url || '',
            title: t.title || '',
            active: Boolean(t.active),
            discarded: Boolean(t.discarded),
          }));
        if (reqId) sendWs({ request_id: reqId, ok: true, tabs, resolvedStoreMap });
        return;
      }

      if (action === 'ff_close_tabs') {
        const res = await closeContainerTabs(params);
        if (reqId) sendWs({ request_id: reqId, ...res });
        return;
      }

      if (action === 'ff_discard_tabs') {
        const { storeIdSet, resolvedStoreMap } = await resolveStoreIdsFromParams(params);
        const allTabs = await browser.tabs.query({});
        const targets = allTabs.filter((t) => !t.active && !t.discarded && storeIdSet.has(t.cookieStoreId));
        if (targets.length > 0 && typeof browser.tabs.discard === 'function') {
          // 显式休眠闲置标签前先解除免休眠保护，保证主动回收能正常生效
          await Promise.all(targets.map((t) => setTabAutoDiscardable(t.id, true)));
          await browser.tabs.discard(targets.map((t) => t.id)).catch(() => {});
        }
        scheduleStatePush(250);
        if (reqId) sendWs({ request_id: reqId, ok: true, discardedCount: targets.length, resolvedStoreMap });
        return;
      }

      if (action === 'ff_set_tab_discardable') {
        const allow = Boolean(params?.autoDiscardable);
        const tabIds = Array.isArray(params?.tabIds) ? params.tabIds.map(Number).filter(Number.isFinite) : [];
        const { storeIdSet } = await resolveStoreIdsFromParams(params);
        const allTabs = await browser.tabs.query({});
        const targets =
          tabIds.length > 0
            ? allTabs.filter((t) => tabIds.includes(t.id))
            : allTabs.filter((t) => storeIdSet.has(t.cookieStoreId));
        await Promise.all(targets.map((t) => setTabAutoDiscardable(t.id, allow)));
        if (reqId) sendWs({ request_id: reqId, ok: true, updatedCount: targets.length });
        return;
      }

      if (action === 'ff_reload_tab') {
        const tabIds = Array.isArray(params?.tabIds) ? params.tabIds.map(Number).filter(Number.isFinite) : [];
        const { storeIdSet, resolvedStoreMap } = await resolveStoreIdsFromParams(params);
        const allTabs = await browser.tabs.query({});
        const targets =
          tabIds.length > 0
            ? allTabs.filter((t) => tabIds.includes(t.id))
            : allTabs.filter((t) => storeIdSet.has(t.cookieStoreId));
        for (const t of targets) {
          await setTabAutoDiscardable(t.id, false);
          const isMuse = /muse\.ai/i.test(t.url || '') && !isErrorTab(t);
          if (!isMuse && params?.fallbackUrl) {
            await browser.tabs.update(t.id, { url: params.fallbackUrl, autoDiscardable: false });
          } else {
            await browser.tabs.reload(t.id);
          }
        }
        if (reqId) {
          sendWs({
            request_id: reqId,
            ok: targets.length > 0,
            reloadedCount: targets.length,
            resolvedStoreMap,
          });
        }
        return;
      }

      if (action === 'ff_set_cookies') {
        const containerName = String(params?.containerName || '').trim();
        const rawCookies = Array.isArray(params?.cookies) ? params.cookies : [];
        if (!containerName) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 containerName' });
          return;
        }
        const c = await ensureContainer(containerName, params?.color, params?.icon);
        let setCount = 0;
        for (const ck of rawCookies) {
          if (!ck || !ck.name) continue;
          const rawHost = String(ck.host || '.muse.ai');
          const cleanHost = rawHost.replace(/^\.+/, '');
          const isSec = ck.isSecure !== false;
          const url = `${isSec ? 'https' : 'http'}://${cleanHost}${ck.path || '/'}`;
          const sameSiteMap = { 0: 'no_restriction', 1: 'lax', 2: 'strict' };
          const setDetails = {
            url,
            name: String(ck.name),
            value: String(ck.value || ''),
            path: String(ck.path || '/'),
            secure: isSec,
            httpOnly: Boolean(ck.isHttpOnly),
            storeId: c.cookieStoreId,
            sameSite: sameSiteMap[ck.sameSite] || (isSec ? 'no_restriction' : 'lax'),
          };
          if (!String(ck.name).startsWith('__Host-') && rawHost.startsWith('.')) {
            setDetails.domain = rawHost;
          }
          const exp = Number(ck.expiry);
          if (Number.isFinite(exp) && exp > Math.floor(Date.now() / 1000)) {
            setDetails.expirationDate = exp;
          }
          const ok = await browser.cookies.set(setDetails).then((r) => Boolean(r)).catch(() => false);
          if (ok) setCount += 1;
        }
        scheduleStatePush(200);
        if (reqId) sendWs({ request_id: reqId, ok: true, cookieStoreId: c.cookieStoreId, setCount });
        return;
      }

      if (action === 'ff_pulse_tab') {
        const tabId = Number(params?.tabId);
        if (!Number.isFinite(tabId) || tabId <= 0) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '无效 tabId' });
          return;
        }
        // 仅在火狐窗口内部切换当前可见标签页以完成渲染；若标签已休眠或处于网络错误页，顺便自动唤醒并设为禁止休眠
        const before = await browser.tabs.get(tabId).catch(() => null);
        const updatedTab = await browser.tabs.update(tabId, { active: true, autoDiscardable: false }).catch(() => null);
        if (before && (before.discarded || isErrorTab(before))) {
          await browser.tabs.reload(tabId).catch(() => {});
        }
        if (updatedTab && updatedTab.windowId) {
          const win = await browser.windows.get(updatedTab.windowId).catch(() => null);
          if (win && win.state === 'minimized') {
            await browser.windows.update(updatedTab.windowId, { state: 'normal', focused: false }).catch(() => {});
          }
        }
        if (reqId) sendWs({ request_id: reqId, ok: true, tabId });
        return;
      }

      if (action === 'ff_focus_tab') {
        const tabId = Number(params?.tabId);
        const { storeIdSet, resolvedStoreMap } = await resolveStoreIdsFromParams(params);
        let targetTab = null;
        if (Number.isFinite(tabId) && tabId > 0) {
          targetTab = await browser.tabs.get(tabId).catch(() => null);
        }
        if (!targetTab && storeIdSet.size > 0) {
          const allTabs = await browser.tabs.query({});
          const list = allTabs.filter((t) => storeIdSet.has(t.cookieStoreId));
          targetTab = list.find((t) => /muse\.ai/i.test(t.url || '')) || list[0] || null;
        }
        if (!targetTab) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '未找到对应容器标签页', resolvedStoreMap });
          return;
        }
        await browser.tabs.update(targetTab.id, { active: true, autoDiscardable: false });
        if (targetTab.discarded || isErrorTab(targetTab)) {
          await browser.tabs.reload(targetTab.id).catch(() => {});
        }
        await browser.windows.update(targetTab.windowId, { focused: true }).catch(() => {});
        if (reqId) {
          sendWs({
            request_id: reqId,
            ok: true,
            tabId: targetTab.id,
            windowId: targetTab.windowId,
            resolvedStoreMap,
          });
        }
        return;
      }

      if (action === 'ff_capture_tab') {
        let tabId = Number(params?.tabId);
        if (!Number.isFinite(tabId) || tabId <= 0) {
          const { storeIdSet } = await resolveStoreIdsFromParams(params);
          if (storeIdSet.size > 0) {
            const allTabs = await browser.tabs.query({});
            const hit = allTabs.find((t) => storeIdSet.has(t.cookieStoreId));
            if (hit) tabId = hit.id;
          }
        }
        if (!Number.isFinite(tabId) || tabId <= 0 || typeof browser.tabs.captureTab !== 'function') {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '无法定位可截图的容器标签页' });
          return;
        }
        let tabInfo = await browser.tabs.get(tabId).catch(() => null);
        if (!tabInfo) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '标签页已关闭' });
          return;
        }
        if (tabInfo.discarded) {
          if (params?.wakeIfDiscarded) {
            const wake = await ensureTabAwake(tabId, {
              fallbackUrl: params?.fallbackUrl,
              timeoutMs: Number(params?.wakeTimeoutMs) || 8000,
            });
            if (!wake.ok || !wake.tab || wake.tab.discarded) {
              if (reqId) sendWs({ request_id: reqId, ok: false, error: wake.error || '标签页唤醒失败' });
              return;
            }
            tabInfo = wake.tab;
          } else {
            if (reqId) sendWs({ request_id: reqId, ok: false, error: '标签页已休眠或关闭' });
            return;
          }
        }
        const quality = Math.max(25, Math.min(92, Math.round(Number(params?.quality) || 60)));
        const reqWidth = Math.max(120, Math.min(1920, Number(params?.width) || 360));
        const tabWidth = Number(tabInfo.width) || 1280;
        const tabHeight = Number(tabInfo.height) || 800;
        const scale = Math.max(0.15, Math.min(1, reqWidth / Math.max(320, tabWidth)));
        const dataUrl = await browser.tabs.captureTab(tabId, {
          format: 'jpeg',
          quality,
          scale,
        });
        const rawBase64 = String(dataUrl || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
        if (reqId) {
          sendWs({
            request_id: reqId,
            ok: Boolean(rawBase64),
            data: rawBase64,
            deviceWidth: tabWidth,
            deviceHeight: tabHeight,
            url: tabInfo.url || '',
            title: tabInfo.title || '',
          });
        }
        return;
      }

      if (action === 'ff_prune_containers') {
        const keepStoreIds = new Set(Array.isArray(params?.keepCookieStoreIds) ? params.keepCookieStoreIds.map(String) : []);
        const keepNames = new Set(Array.isArray(params?.keepContainerNames) ? params.keepContainerNames.map(String) : []);
        const allContainers = await refreshContainers();
        const allTabs = await browser.tabs.query({});
        let removedContainers = 0;
        let closedTabs = 0;

        for (const c of allContainers) {
          if (keepStoreIds.has(c.cookieStoreId) || keepNames.has(c.name)) continue;
          // 额外安全保护：若容器内本身含有 muse.ai 正式登录态 hatch_sess Cookie，也予以保留
          const ck = await browser.cookies.getAll({ storeId: c.cookieStoreId, domain: 'muse.ai' }).catch(() => []);
          if (Array.isArray(ck) && ck.some((item) => item && item.name === 'hatch_sess')) {
            continue;
          }
          const cTabs = allTabs.filter((t) => t.cookieStoreId === c.cookieStoreId);
          if (cTabs.length > 0) {
            await browser.tabs.remove(cTabs.map((t) => t.id)).catch(() => {});
            closedTabs += cTabs.length;
          }
          const ok = await browser.contextualIdentities.remove(c.cookieStoreId).then(() => true).catch(() => false);
          if (ok) removedContainers += 1;
        }
        scheduleStatePush(150);
        if (reqId) sendWs({ request_id: reqId, ok: true, removedContainers, closedTabs });
        return;
      }

      if (action === 'ff_exec_in_tab') {
        const tabId = Number(params?.tabId);
        const code = String(params?.code || '');
        if (!Number.isFinite(tabId) || !code) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: '缺少 tabId 或执行脚本' });
          return;
        }
        const runAt = String(params?.runAt || 'document_start');
        const wakeTimeoutMs = Number(params?.wakeTimeoutMs) || 10000;
        const wake = await ensureTabAwake(tabId, {
          fallbackUrl: params?.fallbackUrl,
          timeoutMs: wakeTimeoutMs,
        });
        if (!wake.ok) {
          if (reqId) sendWs({ request_id: reqId, ok: false, error: wake.error || '标签页已关闭' });
          return;
        }
        let results;
        try {
          results = await browser.tabs.executeScript(tabId, { code, runAt });
        } catch (execErr) {
          const errText = String(execErr && execErr.message ? execErr.message : execErr);
          const recoverable = /missing host permission|discarded|no matching window|cannot access/i.test(errText);
          if (!recoverable || wake.woken) throw execErr;
          const retryWake = await ensureTabAwake(tabId, {
            fallbackUrl: params?.fallbackUrl,
            forceReload: true,
            timeoutMs: wakeTimeoutMs,
          });
          if (!retryWake.ok) throw execErr;
          results = await browser.tabs.executeScript(tabId, { code, runAt });
        }
        if (reqId) sendWs({ request_id: reqId, ok: true, result: results && results[0], woken: Boolean(wake.woken) });
        return;
      }
    } catch (err) {
      if (reqId) sendWs({ request_id: reqId, ok: false, error: String(err && err.message ? err.message : err) });
    }
  }

  function scheduleReconnect(delayMs = 2500) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, delayMs);
  }

  function connectWs() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const hosts = ['127.0.0.1', 'localhost', '[::1]'];
    const host = hosts[epIdx % hosts.length];
    epIdx = (epIdx + 1) % hosts.length;
    const url = `ws://${host}:${wsPort}`;

    try {
      const sock = new WebSocket(url);
      ws = sock;

      sock.addEventListener('open', async () => {
        if (ws !== sock) return;
        const state = await collectState();
        sendWs({
          type: 'ff_controller_online',
          ffInstanceId,
          data: state,
        });
      });

      sock.addEventListener('message', (ev) => {
        if (ws !== sock) return;
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          handleCommand(msg);
        } catch (_) {}
      });

      sock.addEventListener('close', () => {
        if (ws !== sock) return;
        ws = null;
        scheduleReconnect(2500);
      });

      sock.addEventListener('error', () => {
        try {
          sock.close();
        } catch (_) {}
      });
    } catch (_) {
      scheduleReconnect(3000);
    }
  }

  // 每个 Muse 标签独立连接群控，由扩展后台访问本机，避免页面上下文的网络限制。
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'muse-page-bridge' || !port.sender?.tab?.id) return;
    let socket = null;
    let closed = false;
    const post = (msg) => { try { port.postMessage(msg); } catch (_) {} };
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'connect' && !socket && !closed) {
        try {
          socket = new WebSocket(`ws://127.0.0.1:${wsPort}`);
          socket.addEventListener('open', () => post({ type: 'open' }));
          socket.addEventListener('message', (event) => post({ type: 'message', data: event.data }));
          socket.addEventListener('close', () => { socket = null; post({ type: 'close' }); });
          socket.addEventListener('error', () => { try { socket?.close(); } catch (_) {} });
        } catch (_) { socket = null; post({ type: 'close' }); }
      } else if (msg?.type === 'send' && socket?.readyState === WebSocket.OPEN && typeof msg.data === 'string') {
        socket.send(msg.data);
      }
    });
    port.onDisconnect.addListener(() => {
      closed = true;
      if (socket) { try { socket.close(); } catch (_) {} }
      socket = null;
    });
  });

  browser.runtime.onMessage.addListener((msg, sender) => {
    const tab = sender && sender.tab;
    const storeId = (tab && tab.cookieStoreId) || 'firefox-default';

    if (msg && msg.type === 'get_tab_context') {
      return (async () => {
        await refreshContainers();
        const c = containerByStoreId.get(storeId);
        const containerName = c ? c.name : '';
        let accInfo = accountByStoreId.get(storeId) || null;
        if ((!accInfo || !accInfo.email) && storeId && storeId !== 'firefox-default') {
          const resolved = await callServer(
            'ff_resolve_container_account',
            { cookieStoreId: storeId, containerName },
            2500,
          ).catch(() => null);
          if (resolved && resolved.ok && resolved.email) {
            accInfo = {
              accountId: Number(resolved.accountId) || 0,
              email: String(resolved.email || '').trim(),
              containerName: containerName || String(resolved.containerName || ''),
              autoSubmitUntil: accInfo ? accInfo.autoSubmitUntil || 0 : 0,
            };
            accountByStoreId.set(storeId, accInfo);
          }
        }
        const autoSubmitEmail = Boolean(accInfo && accInfo.autoSubmitUntil && Date.now() < accInfo.autoSubmitUntil);
        if (autoSubmitEmail && accInfo) {
          accInfo.autoSubmitUntil = 0;
        }
        return {
          ffInstanceId,
          wsPort,
          tabId: tab ? tab.id : 0,
          windowId: tab ? tab.windowId : 0,
          cookieStoreId: storeId,
          containerName,
          accountId: accInfo ? accInfo.accountId || 0 : 0,
          email: accInfo ? accInfo.email || '' : '',
          autoSubmitEmail,
        };
      })();
    }

    if (msg && msg.type === 'get_login_helper_context') {
      const entry = pendingLoginByStoreId.get(storeId);
      if (!entry || Date.now() > entry.expiresAt) {
        if (entry) pendingLoginByStoreId.delete(storeId);
        return Promise.resolve({ active: false });
      }
      return Promise.resolve({
        active: true,
        accountId: entry.accountId,
        email: entry.email,
        password: entry.password,
        hasTotp: entry.hasTotp,
        containerName: entry.containerName,
        autoRedirectMuse: entry.autoRedirectMuse,
        targetRedirectUrl: entry.targetRedirectUrl || '',
      });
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

  // ── Flow 生图零页面注入通道：webRequest.filterResponseData（截获 ogiZ0b / as29s / SPrCad）+ downloads 落盘追踪 ──
  const flowRpcMetaByReqId = new Map();
  function decodeFlowRequestBody(requestBody) {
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
    if (browser.webRequest && browser.webRequest.onBeforeRequest) {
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

            const postData = decodeFlowRequestBody(details.requestBody);
            flowRpcMetaByReqId.set(details.requestId, {
              tabId: details.tabId,
              rpc: matchedRpc,
              postData,
              statusCode: 200,
            });
            sendWs({
              type: 'flow_rpc_start',
              ffInstanceId,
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
                const meta = flowRpcMetaByReqId.get(details.requestId);
                flowRpcMetaByReqId.delete(details.requestId);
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
                    ffInstanceId,
                    tabId: details.tabId,
                    requestId: details.requestId,
                    rpc: matchedRpc,
                    statusCode: meta ? meta.statusCode : 200,
                    body,
                  });
                } catch (decErr) {
                  sendWs({
                    type: 'flow_rpc_error',
                    ffInstanceId,
                    tabId: details.tabId,
                    requestId: details.requestId,
                    rpc: matchedRpc,
                    error: String(decErr && decErr.message ? decErr.message : decErr),
                  });
                }
              };
              filter.onerror = () => {
                flowRpcMetaByReqId.delete(details.requestId);
                sendWs({
                  type: 'flow_rpc_error',
                  ffInstanceId,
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
          const meta = flowRpcMetaByReqId.get(details.requestId);
          if (meta && details.statusCode) {
            meta.statusCode = details.statusCode;
          }
        },
        { urls: ['https://flow.google.com/*/batchexecute*', 'https://flow.google.com/batchexecute*'] },
      );

      browser.webRequest.onErrorOccurred.addListener(
        (details) => {
          const meta = flowRpcMetaByReqId.get(details.requestId);
          if (meta) {
            flowRpcMetaByReqId.delete(details.requestId);
            sendWs({
              type: 'flow_rpc_error',
              ffInstanceId,
              tabId: details.tabId,
              requestId: details.requestId,
              rpc: meta.rpc,
              error: String(details.error || 'network_error'),
            });
          }
        },
        { urls: ['https://flow.google.com/*/batchexecute*', 'https://flow.google.com/batchexecute*'] },
      );
    }
  } catch (e) {
    console.warn('[MuseFF] Flow webRequest hook init error', e);
  }

  const flowDownloadInfoById = new Map();
  try {
    if (browser.downloads && browser.downloads.onCreated) {
      browser.downloads.onCreated.addListener((item) => {
        if (!item) return;
        flowDownloadInfoById.set(item.id, {
          id: item.id,
          filename: item.filename || '',
          url: item.url || '',
          mime: item.mime || '',
        });
      });
      browser.downloads.onChanged.addListener(async (delta) => {
        if (!delta || !delta.id) return;
        const prev = flowDownloadInfoById.get(delta.id) || { id: delta.id, filename: '', url: '', mime: '' };
        if (delta.filename && delta.filename.current) prev.filename = delta.filename.current;
        flowDownloadInfoById.set(delta.id, prev);
        if (delta.state && delta.state.current === 'complete') {
          const [full] = await browser.downloads.search({ id: delta.id }).catch(() => []);
          const filename = (full && full.filename) || prev.filename || '';
          const fileSize = (full && full.fileSize) || 0;
          const url = (full && full.url) || prev.url || '';
          const mime = (full && full.mime) || prev.mime || '';
          flowDownloadInfoById.delete(delta.id);
          sendWs({
            type: 'flow_download_done',
            ffInstanceId,
            downloadId: delta.id,
            filename,
            fileSize,
            url,
            mime,
          });
        } else if (delta.state && delta.state.current === 'interrupted') {
          flowDownloadInfoById.delete(delta.id);
        }
      });
    }
  } catch (_) {}

  browser.tabs.onCreated.addListener(() => scheduleStatePush(200));
  browser.tabs.onRemoved.addListener(() => scheduleStatePush(200));
  browser.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete' || 'discarded' in changeInfo) {
      scheduleStatePush(350);
    }
  });
  browser.contextualIdentities.onCreated.addListener(() => scheduleStatePush(200));
  browser.contextualIdentities.onRemoved.addListener(() => scheduleStatePush(200));
  browser.contextualIdentities.onUpdated.addListener(() => scheduleStatePush(200));

  (async () => {
    await loadMeta();
    await refreshContainers();
    connectWs();
    setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        scheduleStatePush(50);
      } else {
        connectWs();
      }
    }, 10000);
  })();
})();
