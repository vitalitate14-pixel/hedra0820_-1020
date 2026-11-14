// Auto-synced & optimized Muse page bridge script + live v1 hot-patch
export const MUSE_BRIDGE_HOTPATCH_SCRIPT = `(() => {
  if (!window.__flowCueMuseBridgeLoaded) return { status: 'not_loaded' };
  if (window.__flowCueMuseBridgePatchedV2) return { status: 'already_v2' };
  const pill = document.getElementById('fc-muse-bridge-pill');
  if (!pill) return { status: 'no_pill_yet' };
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (desc && desc.get && desc.set) {
    let lastHtml = desc.get.call(pill);
    Object.defineProperty(pill, 'innerHTML', {
      configurable: true,
      get() { return lastHtml; },
      set(val) {
        const next = String(val == null ? '' : val);
        if (next === lastHtml) return;
        lastHtml = next;
        desc.set.call(pill, next);
      },
    });
  }
  window.__flowCueMuseBridgePatchedV2 = true;
  return { status: 'patched' };
})()`;

export const MUSE_BRIDGE_SCRIPT = `(() => {
  if (window.top !== window) return;
  const host = (location.hostname || '').toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'))) return;
  if (window.__flowCueMuseBridgeLoaded) return;
  window.__flowCueMuseBridgeLoaded = true;
  window.__flowCueMuseBridgePatchedV2 = true;

  const WS_ENDPOINTS = [
    'ws://127.0.0.1:18198',
    'ws://localhost:18198',
    'ws://[::1]:18198',
  ];

  const STORAGE_INSTANCE_KEY = 'flowcue_muse_instance_id';
  const STORAGE_EMP_KEY = 'flowcue_muse_employee_name';

  let instanceId = '';
  try {
    instanceId = localStorage.getItem(STORAGE_INSTANCE_KEY) || '';
    if (!instanceId) {
      instanceId = 'MB-' + Math.random().toString(36).slice(2, 6).toUpperCase() + Date.now().toString(36).slice(-2).toUpperCase();
      localStorage.setItem(STORAGE_INSTANCE_KEY, instanceId);
    }
  } catch (_) {
    instanceId = 'MB-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  }

  let assignedEmployeeName = '';
  try {
    assignedEmployeeName = localStorage.getItem(STORAGE_EMP_KEY) || '';
  } catch (_) {}

  let ws = null;
  let epIdx = 0;
  let reconnectTimer = null;
  let connected = false;
  let clientId = '';
  let lastSnapshotHash = '';
  let pillCollapsed = false;
  let actionHint = '';
  let actionHintTimer = null;
  let lastPillHtml = '';
  let cachedDetectedEmployee = '';
  let lastEmpScanKey = '';

  function setActionHint(text, durationMs = 3000) {
    actionHint = text || '';
    updateBadgeUI();
    if (actionHintTimer) clearTimeout(actionHintTimer);
    if (text && durationMs > 0) {
      actionHintTimer = setTimeout(() => {
        actionHint = '';
        updateBadgeUI();
      }, durationMs);
    }
  }

  function unwrapMetaRedirectUrl(rawHref) {
    if (!rawHref) return '';
    try {
      const u = new URL(rawHref, location.origin);
      if ((u.hostname === 'l.meta.ai' || u.hostname.endsWith('.meta.ai')) && u.searchParams.has('u')) {
        return u.searchParams.get('u') || rawHref;
      }
      return u.href;
    } catch (_) {
      return rawHref;
    }
  }

  function findComposerTextarea() {
    const fast = document.querySelector('textarea[data-hatch-composer-prehydration-input], [data-hatch-composer-chrome="true"] textarea');
    if (fast) return fast;
    const candidates = document.querySelectorAll(
      'textarea[placeholder="消息"], textarea[aria-label="消息"], textarea[placeholder*="Message"], textarea[aria-label*="Message"], textarea'
    );
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 10) return el;
    }
    return candidates[0] || null;
  }

  function detectMuseActivity() {
    const typingEl = document.querySelector(
      '[data-testid="hatch-chat-typing-indicator"], [aria-label*="正在输入"], [aria-label*="is typing"]'
    );
    let typingBubble = false;
    if (typingEl) {
      const r = typingEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) typingBubble = true;
    }

    const composerRoot = document.querySelector('[data-hatch-composer-chrome="true"]');
    let composerStop = false;
    if (composerRoot) {
      const btns = composerRoot.querySelectorAll('button, [role="button"]');
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (b.disabled) continue;
        const pel = (b.dataset && b.dataset.pelClick ? b.dataset.pelClick : '').trim();
        const aria = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
        if (
          pel === 'chat_stop_response' ||
          /^(停止|停止任务|停止生成|停止回复|停止响应|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)
        ) {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            composerStop = true;
            break;
          }
        }
      }
    }

    const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
    const approvalHint = lockEl ? (lockEl.textContent || '').trim() : '';

    return {
      working: typingBubble || composerStop,
      typingBubble,
      approvalHint,
    };
  }

  function normalizeEmpName(numStr) {
    const n = parseInt(numStr, 10);
    if (!Number.isFinite(n) || n <= 0 || n > 999) return '';
    return '员工' + String(n).padStart(3, '0');
  }

  function detectEmployeeFromDom(messages) {
    if (assignedEmployeeName) return assignedEmployeeName;
    const scanKey = location.pathname + '|' + messages.length + '|' + (messages.length ? messages[messages.length - 1].id : '');
    if (cachedDetectedEmployee && scanKey === lastEmpScanKey) {
      return cachedDetectedEmployee;
    }
    lastEmpScanKey = scanKey;

    const scores = new Map();
    const addScore = (numStr, pts) => {
      const norm = normalizeEmpName(numStr);
      if (!norm) return;
      scores.set(norm, (scores.get(norm) || 0) + pts);
    };

    const sideBtns = document.querySelectorAll('button, a, [role="button"]');
    for (let i = 0; i < sideBtns.length; i++) {
      const b = sideBtns[i];
      const txt = (b.textContent || '').trim();
      if (!txt || txt.length > 140) continue;
      let m;
      const reZh = /员工\\s*0*(\\d{1,3})/g;
      while ((m = reZh.exec(txt)) !== null) {
        const bonus = /(工号|签到|检查|任务|记录)/.test(txt) ? 6 : 3;
        addScore(m[1], bonus);
      }
      const reEn = /employee\\s*0*(\\d{1,3})/gi;
      while ((m = reEn.exec(txt)) !== null) {
        addScore(m[1], 5);
      }
    }

    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx];
      if (msg.role !== 'assistant') continue;
      const recency = idx >= messages.length - 4 ? 3 : 1;
      const txt = msg.text || '';
      const strongSelfRe = /(?:我是|本窗口是|当前是|做完了[，,\\s]*|已完成[，,\\s]*|收到[，,\\s]*|汇报[：:，,\\s]*|分给的是)员工\\s*0*(\\d{1,3})/g;
      let m;
      while ((m = strongSelfRe.exec(txt)) !== null) {
        addScore(m[1], 8 * recency);
      }
      const signRe = /(?:^|[。！？\\n]\\s*)员工\\s*0*(\\d{1,3})(?:[：:。！\\n]|$)/g;
      while ((m = signRe.exec(txt)) !== null) {
        addScore(m[1], 5 * recency);
      }
    }

    let best = '';
    let bestScore = 0;
    for (const [k, v] of scores.entries()) {
      if (v >= bestScore) {
        bestScore = v;
        best = k;
      }
    }
    cachedDetectedEmployee = bestScore >= 3 ? best : '';
    return cachedDetectedEmployee;
  }

  function extractSnapshot() {
    const allBlocks = document.querySelectorAll('[data-message-id]');
    const startIdx = Math.max(0, allBlocks.length - 30);
    const parsed = [];

    for (let idx = startIdx; idx < allBlocks.length; idx++) {
      const el = allBlocks[idx];
      const msgId = el.getAttribute('data-message-id') || '';
      if (!msgId) continue;
      const isAssistant = msgId.startsWith('assistant-msg-');
      let text = '';

      if (isAssistant) {
        const proses = el.querySelectorAll('.prose');
        if (proses.length > 0) {
          const parts = [];
          for (let p = 0; p < proses.length; p++) {
            const t = (proses[p].innerText || '').trim();
            if (t) parts.push(t);
          }
          text = parts.join('\\n\\n');
        } else {
          text = (el.innerText || '').trim();
        }
      } else {
        text = (el.innerText || '')
          .replace(/^你[：:]\\s*/i, '')
          .replace(/^You[：:]\\s*/i, '')
          .replace(/\\n+[👍❤️😂😮😢🙏]+\\s*$/u, '')
          .trim();
      }

      const imgs = el.querySelectorAll('img');
      let contentImgCount = 0;
      for (let k = 0; k < imgs.length; k++) {
        const im = imgs[k];
        const alt = (im.getAttribute('alt') || '').toLowerCase();
        if (/avatar|头像/i.test(alt)) continue;
        const w = im.naturalWidth || im.width || 0;
        if (w === 0 || w >= 28) contentImgCount++;
      }
      if (contentImgCount > 0 && !isAssistant) {
        const imgTag = contentImgCount > 1 ? ('[🖼️ 图片×' + contentImgCount + ']') : '[🖼️ 图片]';
        text = text ? (imgTag + ' ' + text) : imgTag;
      } else if (!text && contentImgCount > 0) {
        text = contentImgCount > 1 ? ('[🖼️ 图片×' + contentImgCount + ']') : '[🖼️ 图片]';
      }
      if (!text) continue;

      const links = [];
      const seenHref = new Set();
      const anchors = el.querySelectorAll('a[href]');
      for (let k = 0; k < anchors.length && links.length < 12; k++) {
        const a = anchors[k];
        const rawHref = a.getAttribute('href') || a.href || '';
        if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('#')) continue;
        const cleanHref = unwrapMetaRedirectUrl(a.href || rawHref);
        if (!cleanHref || seenHref.has(cleanHref)) continue;
        seenHref.add(cleanHref);
        const label = (a.textContent || '').replace(/\\s+/g, ' ').trim() || cleanHref;
        links.push({ text: label.slice(0, 80), url: cleanHref });
      }

      parsed.push({
        id: msgId,
        role: isAssistant ? 'assistant' : 'user',
        text: text.slice(0, 4000),
        links,
      });
    }

    const activity = detectMuseActivity();
    const detectedEmployee = detectEmployeeFromDom(parsed);
    const hasComposer = !!findComposerTextarea();
    const visible = document.visibilityState === 'visible';

    return {
      url: location.href,
      title: document.title || 'Chat — Muse',
      instanceId,
      detectedEmployee,
      assignedEmployeeName,
      working: activity.working,
      typingBubble: activity.typingBubble,
      approvalHint: activity.approvalHint,
      hasComposer,
      visible,
      messages: parsed,
    };
  }

  function applyTitlePrefix() {
    const label = assignedEmployeeName || '';
    const rawTitle = (document.title || 'Chat — Muse').replace(/^\\[[^\\]]+\\]\\s*/, '');
    if (label) {
      const next = '[' + label + '] ' + rawTitle;
      if (document.title !== next) document.title = next;
    } else if (document.title !== rawTitle) {
      document.title = rawTitle;
    }
  }

  function ensureBadgeMounted() {
    if (document.getElementById('fc-muse-bridge-pill')) return;
    if (!document.body) return;

    const pill = document.createElement('div');
    pill.id = 'fc-muse-bridge-pill';
    pill.style.cssText = [
      'position: fixed',
      'top: 12px',
      'right: 96px',
      'z-index: 2147483600',
      'display: inline-flex',
      'align-items: center',
      'gap: 6px',
      'padding: 5px 11px',
      'border-radius: 999px',
      'font-size: 12px',
      'line-height: 1.2',
      'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      'background: rgba(255, 255, 255, 0.92)',
      'color: #1f2937',
      'border: 1px solid rgba(59, 130, 246, 0.35)',
      'box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08)',
      'cursor: pointer',
      'user-select: none',
    ].join(';');

    pill.title = '点击折叠/展开 Hedra Muse 群控状态条';
    pill.addEventListener('click', () => {
      pillCollapsed = !pillCollapsed;
      updateBadgeUI();
    });

    document.body.appendChild(pill);
    updateBadgeUI();
  }

  function updateBadgeUI(existingSnap) {
    const pill = document.getElementById('fc-muse-bridge-pill');
    if (!pill) return;

    const activity = existingSnap || detectMuseActivity();
    const emp = assignedEmployeeName || (existingSnap && existingSnap.detectedEmployee) || cachedDetectedEmployee || '';
    const dotColor = connected ? (activity.working ? '#2563eb' : '#16a34a') : '#9ca3af';

    let nextHtml = '';
    const nextPad = pillCollapsed ? '5px 8px' : '5px 11px';
    if (pill.style.padding !== nextPad) pill.style.padding = nextPad;

    if (pillCollapsed) {
      nextHtml = '<span style="width:8px;height:8px;border-radius:50%;background:' + dotColor + ';display:inline-block;"></span><span style="font-weight:600;">' + (emp || 'Muse') + '</span>';
    } else {
      const stateLabel = actionHint
        ? actionHint
        : !connected
          ? '未连软件'
          : activity.working
            ? '思考干活中…'
            : '已连群控';
      nextHtml =
        '<span style="width:8px;height:8px;border-radius:50%;background:' + dotColor + ';display:inline-block;flex-shrink:0;"></span>' +
        '<span style="font-weight:600;">' + (emp ? emp + ' · ' : '') + stateLabel + '</span>';
    }

    if (nextHtml !== lastPillHtml) {
      lastPillHtml = nextHtml;
      pill.innerHTML = nextHtml;
    }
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

  function pushSnapshot(force = false) {
    ensureBadgeMounted();
    applyTitlePrefix();
    const snap = extractSnapshot();
    updateBadgeUI(snap);
    if (!connected) return;
    const hash = JSON.stringify({
      u: snap.url,
      w: snap.working,
      tb: snap.typingBubble,
      ap: snap.approvalHint,
      v: snap.visible,
      d: snap.detectedEmployee,
      a: snap.assignedEmployeeName,
      m: snap.messages,
    });
    if (!force && hash === lastSnapshotHash) return;
    lastSnapshotHash = hash;
    sendWs({
      type: 'muse_snapshot',
      client_id: clientId,
      data: snap,
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function base64ToFile(b64, filename, mimeType) {
    const cleanB64 = String(b64 || '').replace(/^data:[^;]+;base64,/, '');
    const bin = atob(cleanB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], filename || 'image.png', {
      type: mimeType || 'image/png',
      lastModified: Date.now(),
    });
  }

  async function respondApprovalInMuse(decision) {
    const isVisible = (el) => {
      if (!el || el.disabled) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const allowPrimaryRe = /^(允许|允許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|批准|同意|确认|確認|Allow|Allow once|Approve|Confirm)$/i;
    const allowAlwaysRe = /^(始终允许|始終允許|总是允许|總是允許|Always allow)$/i;
    const negRe = /(不允许|不允許|拒绝|拒絕|驳回|駁回|禁止|disallow|don't allow|deny|reject|decline)/i;
    const containsAllowRe = /(允许|允許|\ballow\b)/i;
    const rejectRe = /^(拒绝|拒絕|不允许|不允許|驳回|駁回|Deny|Reject|Decline|Don't allow)$/i;
    const roots = [
      document.querySelector('[data-hatch-composer-root="true"]'),
      document.querySelector('[data-hatch-chat-content="true"]'),
      document.querySelector('[role="dialog"]'),
      document.body,
    ].filter(Boolean);

    for (const root of roots) {
      const btns = Array.from(root.querySelectorAll('button, [role="button"]')).filter(isVisible).reverse();
      const readTxt = (b) => (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const shortBtns = btns.filter((b) => {
        const t = readTxt(b);
        return t.length > 0 && t.length <= 28;
      });
      const hit = decision === 'reject'
        ? (shortBtns.find((b) => rejectRe.test(readTxt(b))) || shortBtns.find((b) => negRe.test(readTxt(b))))
        : (shortBtns.find((b) => allowPrimaryRe.test(readTxt(b))) ||
           shortBtns.find((b) => allowAlwaysRe.test(readTxt(b))) ||
           shortBtns.find((b) => containsAllowRe.test(readTxt(b)) && !negRe.test(readTxt(b))));
      if (hit) {
        const label = (hit.innerText || hit.getAttribute('aria-label') || '').trim();
        hit.scrollIntoView({ block: 'nearest' });
        hit.click();
        setActionHint(decision === 'reject' ? '已点击拒绝' : '已点击允许 ✓', 2500);
        setTimeout(() => pushSnapshot(true), 350);
        return { ok: true, buttonText: label };
      }
    }
    return { ok: false, error: '未在页面上找到可点击的「允许/拒绝」按钮' };
  }

  async function sendPromptToMuse(text, images) {
    const clean = String(text || '').trim();
    const imgList = Array.isArray(images) ? images.filter((x) => x && x.base64) : [];
    if (!clean && imgList.length === 0) return { ok: false, error: '消息内容与图片均为空' };

    const ta = findComposerTextarea();
    if (!ta) return { ok: false, error: '未找到 muse.ai 底部消息输入框' };
    const composerRoot = ta.closest('[data-hatch-composer-chrome="true"]') || (ta.parentElement && ta.parentElement.parentElement && ta.parentElement.parentElement.parentElement);

    if (imgList.length > 0) {
      setActionHint('正在上传 ' + imgList.length + ' 张图片…', 8000);
      const dt = new DataTransfer();
      for (const im of imgList) {
        dt.items.add(base64ToFile(im.base64, im.name, im.mimeType));
      }
      const fileInput = (composerRoot && composerRoot.querySelector('input[type="file"]')) || document.querySelector('input[type="file"]');
      if (fileInput) {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        ta.focus();
        ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      }
      await sleep(350);
    }

    if (clean) {
      setActionHint('正在填入消息…', 4000);
      ta.focus();
      const desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      const nativeSetter = desc && desc.set;
      if (nativeSetter) {
        nativeSetter.call(ta, clean);
      } else {
        ta.value = clean;
      }
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: clean, inputType: 'insertText' }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
    }

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await sleep(imgList.length > 0 ? 450 : 90);

    const findReadySendBtn = () => {
      if (!composerRoot) return null;
      return Array.from(composerRoot.querySelectorAll('button')).find((b) => {
        if (b.disabled) return false;
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const label = (b.getAttribute('aria-label') || b.getAttribute('title') || (b.dataset && b.dataset.pelClick) || '').trim();
        return /发送|Send|submit|chat_tap_send/i.test(label);
      }) || null;
    };

    let sendBtn = findReadySendBtn();
    if (!sendBtn) {
      const maxWaitSteps = imgList.length > 0 ? 45 : 12;
      for (let w = 0; w < maxWaitSteps; w++) {
        await sleep(250);
        sendBtn = findReadySendBtn();
        if (sendBtn) break;
      }
    }

    let clickedSend = false;
    if (sendBtn) {
      sendBtn.click();
      clickedSend = true;
    }

    await sleep(80);

    if (!clickedSend || (clean && (ta.value || '').trim().length > 0)) {
      ta.focus();
      const kd = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      });
      ta.dispatchEvent(kd);
    }

    for (let i = 0; i < 10; i++) {
      await sleep(90);
      if ((ta.value || '').trim() === '' && (clickedSend || !clean)) {
        setActionHint('已发送 ✓', 2500);
        setTimeout(() => pushSnapshot(true), 250);
        return { ok: true };
      }
    }

    if (composerRoot && (!clickedSend || (ta.value || '').trim() !== '')) {
      const fallbackBtns = Array.from(composerRoot.querySelectorAll('button')).filter((b) => {
        const r = b.getBoundingClientRect();
        const aria = (b.getAttribute('aria-label') || '').trim();
        return !b.disabled && r.width > 0 && !/附加文件|语音|移除|删除|关闭|Attach|Voice|Mic|Remove|Delete|Close/i.test(aria);
      });
      if (fallbackBtns.length > 0) {
        fallbackBtns[fallbackBtns.length - 1].click();
        clickedSend = true;
        await sleep(180);
      }
    }

    const success = (ta.value || '').trim() === '' && (clickedSend || clean.length > 0);
    if (!success) {
      // 发送未成功时自动清空输入框，防止未发出的工号或消息残留在网页输入框里导致人工误发撞号
      try {
        if (nativeSetter) {
          nativeSetter.call(ta, '');
        } else {
          ta.value = '';
        }
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: '', inputType: 'deleteContentBackward' }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {}
    }
    setActionHint(success ? '已发送 ✓' : '发送失败(已清空)', 2500);
    setTimeout(() => pushSnapshot(true), 250);
    return success ? { ok: true } : { ok: false, error: '发送按钮未解锁或未提交，已自动清空输入框防误发' };
  }

  async function stopMuseGeneration() {
    const ta = findComposerTextarea();
    const composerRoot = ta
      ? ta.closest('[data-hatch-composer-chrome="true"]') || (ta.parentElement && ta.parentElement.parentElement)
      : document.querySelector('[data-hatch-composer-chrome="true"]');
    if (!composerRoot) return { ok: false, error: '未找到输入框区域' };

    const btns = Array.from(composerRoot.querySelectorAll('button, [role="button"]'));
    for (const b of btns) {
      const aria = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
      if (/^(停止|停止任务|停止生成|停止回复|停止响应|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)) {
        const r = b.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !b.disabled) {
          b.click();
          setActionHint('已点击停止生成', 2000);
          setTimeout(() => pushSnapshot(true), 300);
          return { ok: true };
        }
      }
    }
    return { ok: false, error: '当前对话没有正在生成的回复' };
  }

  async function handleCommand(msg) {
    const action = msg && (msg.action || msg.type);
    const reqId = (msg && msg.request_id) || '';
    const params = (msg && msg.params) || {};

    if (action === 'server_hello') {
      clientId = msg.client_id || clientId;
      if (msg.employee_name !== undefined) {
        assignedEmployeeName = msg.employee_name || '';
        try { localStorage.setItem(STORAGE_EMP_KEY, assignedEmployeeName); } catch (_) {}
      }
      pushSnapshot(true);
      return;
    }

    if (action === 'ping') {
      sendWs({ type: 'pong', client_id: clientId, instance_id: instanceId });
      return;
    }

    if (action === 'set_employee_name') {
      assignedEmployeeName = String(params.employeeName || '').trim();
      cachedDetectedEmployee = '';
      lastEmpScanKey = '';
      try { localStorage.setItem(STORAGE_EMP_KEY, assignedEmployeeName); } catch (_) {}
      applyTitlePrefix();
      updateBadgeUI();
      if (reqId) sendWs({ request_id: reqId, ok: true });
      pushSnapshot(true);
      return;
    }

    if (action === 'get_snapshot') {
      const snap = extractSnapshot();
      if (reqId) sendWs({ request_id: reqId, ok: true, data: snap });
      return;
    }

    if (action === 'send_prompt') {
      const res = await sendPromptToMuse(params.text || '', params.images || []);
      if (reqId) sendWs({ request_id: reqId, ...res });
      return;
    }

    if (action === 'respond_approval') {
      const res = await respondApprovalInMuse(params.decision || 'allow');
      if (reqId) sendWs({ request_id: reqId, ...res });
      return;
    }

    if (action === 'stop_task') {
      const res = await stopMuseGeneration();
      if (reqId) sendWs({ request_id: reqId, ...res });
      return;
    }

    if (action === 'reload_page') {
      setActionHint('正在刷新页面…', 3000);
      if (reqId) sendWs({ request_id: reqId, ok: true });
      setTimeout(() => {
        try {
          location.reload();
        } catch (_) {
          location.href = location.href;
        }
      }, 60);
      return;
    }
  }

  function scheduleReconnect(delayMs = 3000) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, delayMs);
  }

  function connectWs() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    const url = WS_ENDPOINTS[epIdx % WS_ENDPOINTS.length];
    epIdx = (epIdx + 1) % WS_ENDPOINTS.length;

    try {
      const sock = new WebSocket(url);
      ws = sock;

      sock.addEventListener('open', () => {
        if (ws !== sock) return;
        connected = true;
        lastSnapshotHash = '';
        const snap = extractSnapshot();
        sendWs({
          type: 'muse_online',
          instance_id: instanceId,
          url: location.href,
          title: document.title,
          data: snap,
        });
        updateBadgeUI(snap);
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
        connected = false;
        ws = null;
        updateBadgeUI();
        scheduleReconnect(3200);
      });

      sock.addEventListener('error', () => {
        try { sock.close(); } catch (_) {}
      });
    } catch (_) {
      scheduleReconnect(4000);
    }
  }

  let mutationTimer = null;
  function startDomObserver() {
    if (!document.documentElement) return;
    const obs = new MutationObserver((mutations) => {
      if (mutationTimer) return;
      const pill = document.getElementById('fc-muse-bridge-pill');
      if (pill && mutations.length > 0) {
        let onlyPill = true;
        for (let i = 0; i < mutations.length; i++) {
          const t = mutations[i].target;
          if (!t || (t !== pill && !pill.contains(t))) {
            onlyPill = false;
            break;
          }
        }
        if (onlyPill) return;
      }
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        pushSnapshot(false);
      }, 450);
    });
    obs.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function boot() {
    ensureBadgeMounted();
    startDomObserver();
    document.addEventListener('visibilitychange', () => pushSnapshot(false));
    window.addEventListener('focus', () => pushSnapshot(false));
    window.addEventListener('storage', (ev) => {
      if (ev.key === STORAGE_EMP_KEY) {
        assignedEmployeeName = ev.newValue || '';
        applyTitlePrefix();
        updateBadgeUI();
      }
    });
    connectWs();
    setInterval(() => pushSnapshot(false), 3000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();`;
