/* eslint-disable no-undef */
(() => {
  if (window.top !== window) return;
  const host = (location.hostname || '').toLowerCase();
  if (!(host === 'muse.ai' || host.endsWith('.muse.ai'))) return;
  if (window.__flowCueFirefoxMuseBridgeLoaded) return;
  window.__flowCueFirefoxMuseBridgeLoaded = true;

  const STORAGE_EMP_KEY = 'flowcue_muse_employee_name';

  let ffMeta = {
    ffInstanceId: '',
    wsPort: 18198,
    tabId: 0,
    windowId: 0,
    cookieStoreId: '',
    containerName: '',
    accountId: 0,
    email: '',
    autoSubmitEmail: false,
  };

  let lastFilledEmailInput = null;
  let lastFilledInputAttempts = 0;
  let lastFilledAt = 0;
  let resolvingEmailRetryAt = 0;

  let instanceId = '';
  let assignedEmployeeName = '';
  try {
    assignedEmployeeName = localStorage.getItem(STORAGE_EMP_KEY) || '';
  } catch (_) {}

  let ws = null;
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

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  function findComposerTextarea(allowPrehydration = false) {
    const hydratedRoot = document.querySelector(
      '[data-hatch-composer-chrome="true"] textarea:not([data-hatch-composer-prehydration-input])',
    );
    if (hydratedRoot) {
      const rr = hydratedRoot.getBoundingClientRect();
      if (rr.width > 40 && rr.height > 10) return hydratedRoot;
    }
    const candidates = document.querySelectorAll(
      'textarea[placeholder="消息"], textarea[aria-label="消息"], textarea[placeholder*="Message"], textarea[aria-label*="Message"], textarea',
    );
    let prehydrationFallback = null;
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const r = el.getBoundingClientRect();
      if (r.width <= 40 || r.height <= 10) continue;
      if (el.hasAttribute('data-hatch-composer-prehydration-input')) {
        if (!prehydrationFallback) prehydrationFallback = el;
        continue;
      }
      return el;
    }
    const canUsePrehydration =
      Boolean(prehydrationFallback) &&
      (allowPrehydration === true ||
        (document.readyState === 'complete' &&
          typeof performance !== 'undefined' &&
          performance.now() > 6500 &&
          Boolean(document.querySelector('[data-hatch-composer-chrome="true"]'))));
    return canUsePrehydration ? prehydrationFallback : null;
  }

  function detectMuseActivity() {
    const typingEl = document.querySelector(
      '[data-testid="hatch-chat-typing-indicator"], [aria-label*="正在输入"], [aria-label*="正在輸入"], [aria-label*="is typing"]',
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
          /^(停止|停止任务|停止任務|停止工作|停止生成|停止產生|停止回复|停止回覆|停止响应|停止回應|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)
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
    let approvalHint = lockEl ? (lockEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    let composerLocked = Boolean(approvalHint && lockEl.getBoundingClientRect().height > 0);

    if (!composerLocked) {
      const taEl = findComposerTextarea(true);
      const lockScopes = [
        document.querySelector('[data-hatch-composer-root="true"]'),
        composerRoot,
        taEl && taEl.parentElement && taEl.parentElement.parentElement && taEl.parentElement.parentElement.parentElement,
        taEl && taEl.parentElement && taEl.parentElement.parentElement && taEl.parentElement.parentElement.parentElement && taEl.parentElement.parentElement.parentElement.parentElement,
      ].filter(Boolean);
      const lockTextRe = /(?:\d+|一|两|兩|二|三|多)\s*[项項]?(?:任务|任務|工作|操作|请求|請求)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准|确认|確認)|(?:任务|任務|工作)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|等待(?:审核|審核|检阅|檢閱|批准|核准|您批准|您核准)|(?:请求|請求)(?:权限|權限)|(?:tasks?|items?|jobs?)\s+needs?\s+(?:review|approval)|needs?\s+(?:review|approval)|approval\s+required/i;
      const reviewBtnRe = /^(审核|審核|检阅|檢閱|审阅|審閱|查看审核|查看審核|查看检阅|查看檢閱|去审核|去檢閱|Review|Review task|Review work)$/i;
      for (let li = 0; li < lockScopes.length && !composerLocked; li++) {
        const sc = lockScopes[li];
        const rawTxt = (sc.innerText || sc.textContent || '').replace(/\s+/g, ' ').trim();
        if (rawTxt && rawTxt.length <= 260 && lockTextRe.test(rawTxt)) {
          composerLocked = true;
          if (!approvalHint) {
            const m = rawTxt.match(lockTextRe);
            approvalHint = m ? m[0] : '任务需要审核';
          }
          break;
        }
        const scBtns = sc.querySelectorAll('button, [role="button"], a');
        for (let bi = 0; bi < scBtns.length; bi++) {
          const b = scBtns[bi];
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const bt = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
          if (bt && bt.length <= 12 && reviewBtnRe.test(bt)) {
            const br = b.getBoundingClientRect();
            if (br.width > 0 && br.height > 0) {
              composerLocked = true;
              if (!approvalHint) approvalHint = bt === '檢閱' ? '一項工作需要檢閱' : '一项任务需要审核';
              break;
            }
          }
        }
      }
    }

    if (!approvalHint && (composerRoot || findComposerTextarea())) {
      const allowBtnRe =
        /^(允许|允許|核准|批准|准许|准許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|核准一次|Allow|Allow once|Approve)$|^(始终允许|始終允許|总是允许|總是允許|一律允许|一律允許|永远允许|永遠允許|始终核准|始終核准|Always allow)/i;
      const scanRoots = [
        document.querySelector('[data-hatch-composer-root="true"]'),
        document.querySelector('[data-hatch-chat-content="true"]'),
        document.querySelector('[role="dialog"]'),
      ].filter(Boolean);
      for (let si = 0; si < scanRoots.length && !approvalHint; si++) {
        const btns = scanRoots[si].querySelectorAll('button, [role="button"]');
        for (let bi = btns.length - 1; bi >= 0; bi--) {
          const btn = btns[bi];
          if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
          const txt = (btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!txt || txt.length > 48 || !allowBtnRe.test(txt)) continue;
          const rect = btn.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            approvalHint = '待点允许 (' + txt + ')';
            break;
          }
        }
      }
    }

    const retryInfo = findChatRetryButton();

    return {
      working: typingBubble || composerStop,
      typingBubble,
      approvalHint,
      composerLocked,
      hasRetryButton: Boolean(retryInfo.btn),
      retryHint: retryInfo.hint || '',
    };
  }

  function findChatRetryButton() {
    const isVis = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const visibleTextRetryRe = /^(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|再试一次|再試一次|Retry|Try again|Resend)$/i;
    const ariaRetryRe = /^(重试|重試|重新发送|重新發送|重新传送|重新傳送|重试发送|重試傳送|重发|重發|Retry|Try again|Resend|Retry message)$/i;
    const errContextRe = /未确认送达|未確認送達|未確認傳送|未能送达|未能送達|未能傳送|無法傳送|消息未送达|訊息未送達|訊息未傳送|发送失败|發送失敗|傳送失敗|出错|錯誤|發生錯誤|出了点问题|出了點問題|生成失败|生成失敗|產生失敗|无法回复|無法回覆|请求超时|請求逾時|连接中断|連線中斷|網路錯誤|稍后再试|稍後再試|Delivery not confirmed|Not delivered|Unconfirmed delivery|Failed to send|Couldn['’]t send|Something went wrong|error|failed|unable to/i;

    const chatRoot = document.querySelector('[data-hatch-chat-content="true"]') || document.body;
    const allMsgBlocks = document.querySelectorAll('[data-message-id]');
    const recentStart = Math.max(0, allMsgBlocks.length - 4);
    const recentWrappers = [];
    for (let i = allMsgBlocks.length - 1; i >= recentStart; i--) {
      const mEl = allMsgBlocks[i];
      recentWrappers.push(mEl);
      if (mEl.parentElement && mEl.parentElement !== chatRoot) {
        recentWrappers.push(mEl.parentElement);
      }
    }

    const alertEls = Array.from(document.querySelectorAll('[role="alert"], [data-sonner-toast]')).filter(isVis);
    const scopes = [...alertEls, ...recentWrappers, chatRoot].filter(Boolean);
    const seen = new Set();

    for (let si = 0; si < scopes.length; si++) {
      const btns = Array.from(scopes[si].querySelectorAll('button, [role="button"]')).reverse();
      for (let bi = 0; bi < btns.length; bi++) {
        const b = btns[bi];
        if (seen.has(b) || !isVis(b)) continue;
        seen.add(b);
        if (b.closest('nav, header, aside')) continue;
        const visTxt = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
        const ariaTxt = (b.getAttribute('aria-label') || b.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
        const pel = ((b.dataset && b.dataset.pelClick) || '').trim();
        const msgEl = b.closest('[data-message-id]');
        const isUserMsg = Boolean(msgEl && !(msgEl.getAttribute('data-message-id') || '').startsWith('assistant-msg-'));

        const nearWrap = b.closest('[role="alert"]') || (msgEl && msgEl.parentElement) || (b.parentElement && b.parentElement.parentElement) || b.parentElement;
        const nearText = nearWrap ? (nearWrap.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 320) : '';
        const hasErrCtx = errContextRe.test(nearText);

        const isExplicitRetryText = visTxt.length > 0 && visTxt.length <= 16 && visibleTextRetryRe.test(visTxt);
        const isIconRetryWithErr =
          (ariaRetryRe.test(ariaTxt) || /retry|resend/i.test(pel)) && (isUserMsg || hasErrCtx);

        if (isExplicitRetryText || isIconRetryWithErr) {
          return {
            btn: b,
            label: visTxt || ariaTxt || '重试',
            hint: hasErrCtx ? nearText.slice(0, 60) : (visTxt || ariaTxt || '页面出现重试按钮'),
          };
        }
      }
    }
    return { btn: null, label: '', hint: '' };
  }

  async function clickRetryInMuse() {
    const found = findChatRetryButton();
    if (!found.btn) {
      return { ok: false, error: '未在当前页面找到可点击的「重试」按钮' };
    }
    clickElementSafely(found.btn);
    setActionHint('已点击重试 ↻', 2500);
    setTimeout(() => pushSnapshot(true), 350);
    return { ok: true, buttonText: found.label || '重试' };
  }

  function normalizeEmpName(numStr) {
    const n = parseInt(numStr, 10);
    if (!Number.isFinite(n) || n <= 0 || n > 999) return '';
    return '员工' + String(n).padStart(3, '0');
  }

  function detectEmployeeFromDom(messages) {
    if (assignedEmployeeName) return assignedEmployeeName;
    const scanKey =
      location.pathname + '|' + messages.length + '|' + (messages.length ? messages[messages.length - 1].id : '');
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
      const reZh = /员工\s*0*(\d{1,3})/g;
      while ((m = reZh.exec(txt)) !== null) {
        const bonus = /(工号|签到|检查|任务|记录)/.test(txt) ? 6 : 3;
        addScore(m[1], bonus);
      }
      const reEn = /employee\s*0*(\d{1,3})/gi;
      while ((m = reEn.exec(txt)) !== null) {
        addScore(m[1], 5);
      }
    }

    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx];
      if (msg.role !== 'assistant') continue;
      const recency = idx >= messages.length - 4 ? 3 : 1;
      const txt = msg.text || '';
      const strongSelfRe =
        /(?:我是|本窗口是|当前是|做完了[，,\s]*|已完成[，,\s]*|收到[，,\s]*|汇报[：:，,\s]*|分给的是)员工\s*0*(\d{1,3})/g;
      let m;
      while ((m = strongSelfRe.exec(txt)) !== null) {
        addScore(m[1], 8 * recency);
      }
      const signRe = /(?:^|[。！？\n]\s*)员工\s*0*(\d{1,3})(?:[：:。！\n]|$)/g;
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
    const startIdx = Math.max(0, allBlocks.length - 45);
    const parsed = [];

    for (let idx = startIdx; idx < allBlocks.length; idx++) {
      const el = allBlocks[idx];
      const msgId = el.getAttribute('data-message-id') || '';
      if (!msgId) continue;
      const isAssistant = msgId.startsWith('assistant-msg-');
      let text = '';
      let isSending = false;
      let isFailed = false;

      if (isAssistant) {
        const proses = el.querySelectorAll('.prose');
        if (proses.length > 0) {
          const parts = [];
          for (let p = 0; p < proses.length; p++) {
            const t = (proses[p].innerText || '').trim();
            if (t) parts.push(t);
          }
          text = parts.join('\n\n');
        } else {
          text = (el.innerText || '').trim();
        }
      } else {
        text = (el.innerText || '')
          .replace(/^你[：:]\s*/i, '')
          .replace(/^You[：:]\s*/i, '')
          .replace(/\n+[👍❤️😂😮😢🙏]+\s*$/u, '')
          .trim();

        let rowWrap = el;
        for (let depth = 0; depth < 3 && rowWrap.parentElement; depth++) {
          const cand = rowWrap.parentElement;
          if (cand.querySelectorAll('[data-message-id]').length !== 1) break;
          rowWrap = cand;
        }

        isSending =
          el.getAttribute('aria-busy') === 'true' ||
          Boolean(el.querySelector('[aria-busy="true"]')) ||
          Boolean(rowWrap !== el && rowWrap.querySelector('[aria-busy="true"]')) ||
          Array.from(rowWrap.querySelectorAll('[role="status"]')).some((st) =>
            /still sending|仍在发送|仍在發送|正在发送|正在發送|发送中|發送中|sending/i.test((st.innerText || st.textContent || '').trim()),
          );

        const failRe =
          /未确认送达|未確認送達|未確認傳送|未能送达|未能送達|未能傳送|無法傳送|消息未送达|訊息未送達|訊息未傳送|发送失败|發送失敗|傳送失敗|Delivery not confirmed|Not delivered|Unconfirmed delivery|Failed to send|Couldn['’]t send/i;
        const wrapTxt = rowWrap !== el ? (rowWrap.innerText || '').trim() : '';
        const hasAlertFail = Array.from(rowWrap.querySelectorAll('[role="alert"]')).some((al) =>
          failRe.test((al.innerText || al.textContent || '').trim()),
        );
        const hasRetryBtn =
          rowWrap !== el &&
          Array.from(rowWrap.querySelectorAll('button, [role="button"]')).some((b) => {
            const r = b.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const bt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
            return /^(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|Retry|Resend|Try again)$/i.test(bt);
          });

        if (failRe.test(text) || (wrapTxt && failRe.test(wrapTxt)) || hasAlertFail || hasRetryBtn) {
          isFailed = true;
          isSending = false;
          if (!failRe.test(text)) {
            text = (text ? text + '\n' : '') + '未确认送达 重试';
          }
        }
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
        const imgTag = contentImgCount > 1 ? '[🖼️ 图片×' + contentImgCount + ']' : '[🖼️ 图片]';
        text = text ? imgTag + ' ' + text : imgTag;
      } else if (!text && contentImgCount > 0) {
        text = contentImgCount > 1 ? '[🖼️ 图片×' + contentImgCount + ']' : '[🖼️ 图片]';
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
        const label = (a.textContent || '').replace(/\s+/g, ' ').trim() || cleanHref;
        links.push({ text: label.slice(0, 80), url: cleanHref });
      }

      parsed.push({
        id: msgId,
        role: isAssistant ? 'assistant' : 'user',
        text: text.slice(0, 4000),
        links,
        pending: isSending,
        deliveryFailed: isFailed,
      });
    }

    const activity = detectMuseActivity();
    const museStatusInfo = detectMuseStatus();
    const detectedEmployee = detectEmployeeFromDom(parsed);
    const loginText = document.body?.innerText || '';
    const composerCandidate = findComposerTextarea(false);
    const loginRequired = (!composerCandidate && /输入安全码并登录|輸入安全碼並登入|重发安全码|重發安全碼|enter.*security code.*log/i.test(loginText)) ||
      Array.from(document.querySelectorAll('input[autocomplete="one-time-code"], button[data-pel-click="login_otp_confirm_click"], button[data-pel-click="login_resend_code_click"], input[type="email"]')).some((el) => {
        if (el.closest('[role="dialog"]') && document.querySelector('[data-hatch-composer-chrome="true"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    const hasComposer = !loginRequired && !!findComposerTextarea(false);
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
      composerLocked: Boolean(activity.composerLocked),
      hasRetryButton: Boolean(activity.hasRetryButton),
      retryHint: activity.retryHint || '',
      hasComposer,
      loginRequired,
      visible,
      museStatus: museStatusInfo.museStatus,
      museStage: museStatusInfo.museStage,
      messages: parsed,
      ffInstanceId: ffMeta.ffInstanceId,
      ffCookieStoreId: ffMeta.cookieStoreId,
      ffContainerName: ffMeta.containerName,
      ffTabId: ffMeta.tabId,
      ffWindowId: ffMeta.windowId,
    };
  }

  // 读取 Muse 右侧头像下的连接/工作状态（文字来自 Muse 中文语言包：已连接 / 正在预热 / 正在连接… / 已断开连接 / 连接错误 / 已用完使用额度 / 需要审核 / 各种工作中自定义文字）
  function detectMuseStatus() {
    let text = '';
    try {
      const cands = document.querySelectorAll('span.text-body-status');
      for (let i = 0; i < cands.length; i++) {
        const t = (cands[i].innerText || cands[i].textContent || '').replace(/\s+/g, ' ').trim();
        if (t) {
          text = t;
          break;
        }
      }
    } catch (_) {}
    let stage = 'ready';
    if (!text) {
      const hasMsgs = Boolean(document.querySelector('[data-message-id]'));
      const spinning = Boolean(document.querySelector('[class*="animate-spin"]'));
      stage = !hasMsgs && spinning ? 'loading' : 'unknown';
    } else if (/正在预热|warming up/i.test(text)) stage = 'warming';
    else if (/正在连接|连接中|重新连接|Connecting/i.test(text)) stage = 'connecting';
    else if (/已断开|Disconnected/i.test(text)) stage = 'disconnected';
    else if (/连接错误|Connection error/i.test(text)) stage = 'error';
    else if (/已用完|Out of usage/i.test(text)) stage = 'out_of_credits';
    else if (/需要审核|需要批准|Needs approval/i.test(text)) stage = 'approval';
    return { museStatus: text.slice(0, 40), museStage: stage };
  }

  function applyTitlePrefix() {
    const label = assignedEmployeeName || ffMeta.containerName || '';
    const rawTitle = (document.title || 'Chat — Muse').replace(/^\[[^\]]+\]\s*/, '');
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
      'background: rgba(255, 255, 255, 0.94)',
      'color: #1f2937',
      'border: 1px solid rgba(234, 88, 12, 0.45)',
      'box-shadow: 0 2px 10px rgba(0, 0, 0, 0.08)',
      'cursor: pointer',
      'user-select: none',
    ].join(';');

    pill.title = '点击折叠/展开 Firefox 容器 Muse 状态条';
    pill.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-fc-submit-email="1"]') : null;
      if (btn) {
        ev.stopPropagation();
        void triggerSubmitMuseEmailNow(true);
        return;
      }
      pillCollapsed = !pillCollapsed;
      updateBadgeUI();
    });

    document.body.appendChild(pill);
    updateBadgeUI();
  }

  function findMuseLoginEmailInput() {
    const list = document.querySelectorAll(
      [
        'form input[inputmode="email"]',
        'input[data-slot="input"][autocomplete*="username"]',
        'input[autocomplete*="username"]',
        'input[autocomplete*="email"]',
        'form input[type="email"]',
        'form input[name="email"]',
        'input[type="email"]',
        'input[placeholder*="邮箱"]',
        'input[placeholder*="郵箱"]',
        'input[placeholder*="手机"]',
        'input[placeholder*="手機"]',
        'input[placeholder*="email" i]',
        'form input[type="text"]:not([autocomplete="one-time-code"])',
      ].join(', '),
    );
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.disabled) continue;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 12) return el;
    }
    return null;
  }

  function fillInputValue(inp, val) {
    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const rawInp = inp.wrappedJSObject || inp;
    try {
      inp.setAttribute('autocomplete', 'off');
      inp.setAttribute('data-lpignore', 'true');
      inp.setAttribute('data-form-type', 'other');
    } catch (_) {}
    try {
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    } catch (_) {}
    try {
      inp.focus();
    } catch (_) {}

    const prevVal = inp.value || '';
    const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(inp, val);
    else inp.value = val;

    try {
      if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
        rawInp._valueTracker.setValue(prevVal === val ? '' : prevVal);
      }
    } catch (_) {}

    let dispatchedPage = false;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawInp.dispatchEvent(
          new rawWin.InputEvent(
            'input',
            toPage({ bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' }),
          ),
        );
        rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
        dispatchedPage = true;
      }
    } catch (_) {}

    if (!dispatchedPage) {
      inp.dispatchEvent(
        new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' }),
      );
      inp.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    }

    try {
      if (rawInp) {
        const propKey = Object.keys(rawInp).find((k) => k.startsWith('__reactProps$'));
        const reactProps = propKey ? rawInp[propKey] : null;
        if (reactProps && typeof reactProps.value === 'string' && reactProps.value.trim() !== val && typeof reactProps.onChange === 'function') {
          reactProps.onChange(toPage({ target: rawInp, currentTarget: rawInp, type: 'change' }));
        }
      }
    } catch (_) {}
  }

  function clickElementSafely(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ block: 'nearest' });
    } catch (_) {}
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const rawEl = el.wrappedJSObject || el;
    const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 };

    let firedPage = false;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
        if (rawEl.focus) rawEl.focus();
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
        firedPage = true;
      }
    } catch (_) {}

    if (!firedPage) {
      try {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', downOpts));
        if (el.focus) el.focus();
        el.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mouseup', upOpts));
      } catch (_) {}
    }

    try {
      (el.wrappedJSObject || el).click();
    } catch (_) {
      el.click();
    }
  }

  async function triggerSubmitMuseEmailNow(forceClickContinue) {
    if (!ffMeta.email && Date.now() - resolvingEmailRetryAt > 2000) {
      resolvingEmailRetryAt = Date.now();
      await resolveTabContext();
    }
    const cleanEmail = String(ffMeta.email || '').trim();
    if (!cleanEmail) return false;
    const inp = findMuseLoginEmailInput();
    if (!inp) return false;
    fillInputValue(inp, cleanEmail);
    lastFilledEmailInput = inp;
    if (forceClickContinue) {
      await sleep(120);
      if ((inp.value || '').trim() !== cleanEmail) {
        fillInputValue(inp, cleanEmail);
        await sleep(100);
      }
      for (let step = 0; step < 12; step++) {
        const candidates = [
          ...Array.from(
            document.querySelectorAll(
              'button[data-pel-click="login_contact_continue_click"], form button[type="submit"], button[type="submit"]',
            ),
          ),
          ...Array.from(document.querySelectorAll('button')).filter((b) =>
            /^(继续|繼續|continue|next|下一步)$/i.test((b.innerText || '').trim()),
          ),
        ];
        for (let i = 0; i < candidates.length; i++) {
          const b = candidates[i];
          const r = b.getBoundingClientRect();
          if (r.width > 20 && r.height > 12 && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
            clickElementSafely(b);
            setActionHint('已提交邮箱发送验证码', 4000);
            return true;
          }
        }
        await sleep(120);
      }
      const form = inp.closest('form');
      if (form && typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit();
          setActionHint('已提交邮箱发送验证码', 4000);
          return true;
        } catch (_) {}
      }
    }
    return true;
  }

  async function tryAutoFillMuseEmailLogin() {
    if (findComposerTextarea()) return;
    const inp = findMuseLoginEmailInput();
    if (!inp) return;
    if (!ffMeta.email && Date.now() - resolvingEmailRetryAt > 2500) {
      resolvingEmailRetryAt = Date.now();
      await resolveTabContext();
    }
    const cleanEmail = String(ffMeta.email || '').trim();
    if (!cleanEmail) return;

    if (lastFilledEmailInput !== inp) {
      lastFilledEmailInput = inp;
      lastFilledInputAttempts = 0;
      lastFilledAt = 0;
    }

    if (!(inp.value || '').trim() && lastFilledInputAttempts < 3 && Date.now() - lastFilledAt > 900) {
      lastFilledInputAttempts += 1;
      lastFilledAt = Date.now();
      fillInputValue(inp, cleanEmail);
      setActionHint('已自动填邮箱', 4000);
      if (ffMeta.autoSubmitEmail) {
        ffMeta.autoSubmitEmail = false;
        setTimeout(() => {
          void triggerSubmitMuseEmailNow(true);
        }, 160);
      }
    }
  }

  function updateBadgeUI(existingSnap) {
    const pill = document.getElementById('fc-muse-bridge-pill');
    if (!pill) return;

    const activity = existingSnap || detectMuseActivity();
    const emp =
      assignedEmployeeName ||
      ffMeta.containerName ||
      (existingSnap && existingSnap.detectedEmployee) ||
      cachedDetectedEmployee ||
      '';
    const dotColor = connected ? (activity.working ? '#2563eb' : '#16a34a') : '#9ca3af';

    let nextHtml = '';
    const nextPad = pillCollapsed ? '5px 8px' : '5px 11px';
    if (pill.style.padding !== nextPad) pill.style.padding = nextPad;

    if (pillCollapsed) {
      nextHtml =
        '<span style="width:8px;height:8px;border-radius:50%;background:' +
        dotColor +
        ';display:inline-block;"></span><span style="font-weight:600;">🦊 ' +
        (emp || 'Muse') +
        '</span>';
    } else {
      const onEmailLogin = !findComposerTextarea() && Boolean(findMuseLoginEmailInput());
      const stateLabel = actionHint
        ? actionHint
        : onEmailLogin && ffMeta.email
          ? ffMeta.email
          : !connected
            ? '未连软件'
            : activity.working
              ? '思考干活中…'
              : '已连群控';
      const instTag = ffMeta.ffInstanceId ? ffMeta.ffInstanceId + ' · ' : '';
      const quickBtn =
        onEmailLogin && ffMeta.email
          ? '<span data-fc-submit-email="1" style="margin-left:4px;padding:1px 7px;border-radius:999px;background:#ea580c;color:#fff;font-size:11px;font-weight:600;cursor:pointer;">发验证码</span>'
          : '';
      nextHtml =
        '<span style="width:8px;height:8px;border-radius:50%;background:' +
        dotColor +
        ';display:inline-block;flex-shrink:0;"></span>' +
        '<span style="font-weight:600;">🦊 ' +
        instTag +
        (emp ? emp + ' · ' : '') +
        stateLabel +
        '</span>' +
        quickBtn;
    }

    if (nextHtml !== lastPillHtml) {
      lastPillHtml = nextHtml;
      pill.innerHTML = nextHtml;
    }
  }

  function sendWs(payload) {
    if (!ws || !connected) return false;
    try {
      ws.postMessage({ type: 'send', data: JSON.stringify(payload) });
      return true;
    } catch (_) {
      return false;
    }
  }

  function pushSnapshot(force = false) {
    ensureBadgeMounted();
    applyTitlePrefix();
    void tryAutoFillMuseEmailLogin();
    const snap = extractSnapshot();
    updateBadgeUI(snap);
    if (!connected) return;
    const hash = JSON.stringify({
      u: snap.url,
      w: snap.working,
      tb: snap.typingBubble,
      ap: snap.approvalHint,
      cl: snap.composerLocked,
      rb: snap.hasRetryButton,
      v: snap.visible,
      d: snap.detectedEmployee,
      a: snap.assignedEmployeeName,
      m: snap.messages,
      fc: snap.ffContainerName,
      lr: snap.loginRequired,
      hc: snap.hasComposer,
      ms: snap.museStage,
      mt: snap.museStatus,
    });
    if (!force && hash === lastSnapshotHash) return;
    lastSnapshotHash = hash;
    sendWs({
      type: 'muse_snapshot',
      client_id: clientId,
      data: snap,
    });
  }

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

  function setNativeTextareaValue(ta, value) {
    try {
      const pageProto =
        window.wrappedJSObject &&
        window.wrappedJSObject.HTMLTextAreaElement &&
        window.wrappedJSObject.HTMLTextAreaElement.prototype;
      const desc =
        (pageProto && Object.getOwnPropertyDescriptor(pageProto, 'value')) ||
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (desc && desc.set) {
        desc.set.call(ta.wrappedJSObject || ta, value);
        return true;
      }
    } catch (_) {}
    ta.value = value;
    return false;
  }

  async function respondApprovalInMuse(decision, preferAlwaysAllow) {
    const isVisible = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const allowPrimaryRe =
      /^(允许|允許|核准|批准|准许|准許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|核准一次|同意|确认|確認|Allow|Allow once|Approve|Confirm)$/i;
    const allowAlwaysRe = /^(始终允许|始終允許|总是允许|總是允許|一律允许|一律允許|永远允许|永遠允許|始终核准|始終核准|Always allow)/i;
    const negRe = /(不允许|不允許|不核准|不准许|不准許|不同意|拒绝|拒絕|驳回|駁回|禁止|disallow|don't allow|deny|reject|decline)/i;
    const containsAllowRe = /(允许|允許|核准|准许|准許|\ballow\b|\bapprove\b)/i;
    const rejectRe = /^(拒绝|拒絕|不允许|不允許|不核准|不同意|驳回|駁回|Deny|Reject|Decline|Don't allow)$/i;
    const reviewEntryRe = /^(审核|審核|检阅|檢閱|审阅|審閱|查看审核|查看審核|查看检阅|查看檢閱|去审核|去檢閱|Review|Review task|Review work)$/i;

    const findAndClickDecision = () => {
      const roots = [
        document.querySelector('[role="dialog"]'),
        document.querySelector('[data-hatch-composer-root="true"]'),
        document.querySelector('[data-hatch-chat-content="true"]'),
        document.body,
      ].filter(Boolean);

      for (const root of roots) {
        const btns = Array.from(root.querySelectorAll('button, [role="button"]')).filter(isVisible).reverse();
        const readTxt = (b) =>
          (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        const shortBtns = btns.filter((b) => {
          const t = readTxt(b);
          return t.length > 0 && t.length <= 48;
        });
        const hit =
          decision === 'reject'
            ? shortBtns.find((b) => rejectRe.test(readTxt(b))) || shortBtns.find((b) => negRe.test(readTxt(b)))
            : preferAlwaysAllow
              ? shortBtns.find((b) => allowAlwaysRe.test(readTxt(b)) && !negRe.test(readTxt(b))) ||
                shortBtns.find((b) => allowPrimaryRe.test(readTxt(b))) ||
                shortBtns.find((b) => containsAllowRe.test(readTxt(b)) && !negRe.test(readTxt(b)))
              : shortBtns.find((b) => allowPrimaryRe.test(readTxt(b))) ||
                shortBtns.find((b) => allowAlwaysRe.test(readTxt(b)) && !negRe.test(readTxt(b))) ||
                shortBtns.find((b) => containsAllowRe.test(readTxt(b)) && !negRe.test(readTxt(b)));
        if (hit) {
          const label = (hit.innerText || hit.getAttribute('aria-label') || '').trim();
          clickElementSafely(hit);
          setActionHint(decision === 'reject' ? '已点击拒绝' : '已点击允许 ✓', 2500);
          setTimeout(() => pushSnapshot(true), 350);
          return { ok: true, buttonText: label };
        }
      }
      return null;
    };

    const directHit = findAndClickDecision();
    if (directHit) return directHit;

    // 若当前折叠为「一项任务需要审核 · 审核」条，先点击「审核」展开审批卡后再点允许/拒绝
    const reviewScopes = [
      document.querySelector('[data-hatch-composer-root="true"]'),
      document.querySelector('[data-hatch-composer-chrome="true"]'),
      document.body,
    ].filter(Boolean);
    let clickedReview = false;
    for (const sc of reviewScopes) {
      const rBtn = Array.from(sc.querySelectorAll('button, [role="button"], a')).filter(isVisible).find((b) => {
        const t = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
        return reviewEntryRe.test(t);
      });
      if (rBtn) {
        clickElementSafely(rBtn);
        clickedReview = true;
        break;
      }
    }
    if (clickedReview) {
      for (let i = 0; i < 8; i++) {
        await sleep(120);
        const afterReview = findAndClickDecision();
        if (afterReview) return afterReview;
      }
    }

    return { ok: false, error: '未在页面上找到可点击的「允许/拒绝」按钮' };
  }

  async function sendPromptToMuse(text, images) {
    const clean = String(text || '').trim();
    const imgList = Array.isArray(images) ? images.filter((x) => x && x.base64) : [];
    if (!clean && imgList.length === 0) return { ok: false, error: '消息内容与图片均为空' };

    const preAct = detectMuseActivity();
    if (preAct.composerLocked) {
      setActionHint('输入栏已锁定(待审核)', 3000);
      return {
        ok: false,
        composerLocked: true,
        error: '当前窗口处于「' + (preAct.approvalHint || '一项任务需要审核') + '」锁定状态，无法发送消息',
      };
    }

    let ta = findComposerTextarea(false);
    if (!ta) {
      for (let hi = 0; hi < 25; hi++) {
        await sleep(200);
        ta = findComposerTextarea(false);
        if (ta) break;
      }
    }
    if (!ta) ta = findComposerTextarea(true);
    if (!ta) return { ok: false, error: '未找到 muse.ai 底部消息输入框' };
    if (ta.disabled || ta.readOnly) {
      return { ok: false, composerLocked: true, error: '底部消息输入框处于锁定/只读状态，无法发送' };
    }
    let composerRoot =
      ta.closest('[data-hatch-composer-chrome="true"]') ||
      (ta.parentElement && ta.parentElement.parentElement && ta.parentElement.parentElement.parentElement);

    const preBlocks = document.querySelectorAll('[data-message-id]');
    const preCount = preBlocks.length;
    const preLastId = preCount > 0 ? (preBlocks[preCount - 1].getAttribute('data-message-id') || '') : '';

    const fillTextarea = (targetEl, val) => {
      targetEl.focus();
      setNativeTextareaValue(targetEl, val);
      targetEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: val,
          inputType: val ? 'insertText' : 'deleteContentBackward',
        }),
      );
      targetEl.dispatchEvent(new Event('change', { bubbles: true }));
    };

    if (imgList.length > 0) {
      setActionHint('正在上传 ' + imgList.length + ' 张图片…', 8000);
      const fileInput =
        (composerRoot && composerRoot.querySelector('input[type="file"]')) ||
        document.querySelector('input[type="file"]');

      let attachedViaPageWorld = false;
      try {
        const pageWin = window.wrappedJSObject;
        if (pageWin && typeof cloneInto === 'function') {
          const dt = new pageWin.DataTransfer();
          for (const im of imgList) {
            const raw = atob(String(im.base64 || ''));
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) {
              bytes[i] = raw.charCodeAt(i);
            }
            const pageBytes = cloneInto(bytes, window);
            const parts = new pageWin.Array();
            parts.push(pageBytes);
            const opts = cloneInto({ type: im.mimeType || 'image/png' }, window);
            const f = new pageWin.File(parts, im.name || 'image.png', opts);
            dt.items.add(f);
          }
          if (fileInput) {
            const rawInput = fileInput.wrappedJSObject || fileInput;
            rawInput.files = dt.files;
            rawInput.dispatchEvent(new pageWin.Event('input', cloneInto({ bubbles: true }, window)));
            rawInput.dispatchEvent(new pageWin.Event('change', cloneInto({ bubbles: true }, window)));
            attachedViaPageWorld = true;
          } else if (ta) {
            const rawTa = ta.wrappedJSObject || ta;
            rawTa.focus();
            rawTa.dispatchEvent(
              new pageWin.ClipboardEvent(
                'paste',
                cloneInto({ bubbles: true, cancelable: true, clipboardData: dt }, window),
              ),
            );
            attachedViaPageWorld = true;
          }
        }
      } catch (_) {}

      if (!attachedViaPageWorld) {
        const dt = new DataTransfer();
        for (const im of imgList) {
          dt.items.add(base64ToFile(im.base64, im.name, im.mimeType));
        }
        if (fileInput) {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('input', { bubbles: true }));
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          ta.focus();
          ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        }
      }
      await sleep(420);
    }

    if (clean) {
      setActionHint('正在填入消息…', 4000);
      fillTextarea(ta, clean);
    }

    // 注意：切勿在多容器后台标签页使用 requestAnimationFrame（非激活标签页永不触发回调会导致群发/轮巡卡死）
    await sleep(imgList.length > 0 ? 500 : 120);

    const hydratedNow = findComposerTextarea(false);
    if (!ta.isConnected || (hydratedNow && hydratedNow !== ta)) {
      ta = hydratedNow || findComposerTextarea(true);
      if (!ta) return { ok: false, error: '页面水合过程中输入框重置且未恢复' };
      composerRoot =
        ta.closest('[data-hatch-composer-chrome="true"]') ||
        (ta.parentElement && ta.parentElement.parentElement && ta.parentElement.parentElement.parentElement);
      if (clean && (ta.value || '').trim() !== clean) {
        fillTextarea(ta, clean);
        await sleep(120);
      }
    }

    const postFillAct = detectMuseActivity();
    if (postFillAct.composerLocked) {
      try { fillTextarea(ta, ''); } catch (_) {}
      return {
        ok: false,
        composerLocked: true,
        error: '当前窗口处于「' + (postFillAct.approvalHint || '一项任务需要审核') + '」锁定状态，无法发送消息',
      };
    }

    const textAccepted = !clean || (ta.value || '').trim().length > 0;
    if (!textAccepted) {
      return { ok: false, error: '输入框未能填入文字（可能处于审核锁定状态）' };
    }

    const nonSendBtnWordRe =
      /附加|上传|上傳|添加|新增|文件|檔案|图片|圖片|语音|語音|麦克风|麥克風|录音|錄音|听写|聽寫|停止|移除|删除|刪除|关闭|關閉|取消|审核|審核|检阅|檢閱|审阅|審閱|查看|批准|核准|准许|准許|允许|允許|拒绝|拒絕|同意|确认|確認|重试|重試|重发|重發|重新传送|重新傳送|Attach|Upload|Add|Plus|Voice|Mic|Audio|Record|Dictat|Stop|Remove|Delete|Close|Cancel|Review|Approve|Allow|Deny|Reject|Retry|^\+$/i;

    const findReadySendBtn = () => {
      if (!composerRoot) return null;
      return (
        Array.from(composerRoot.querySelectorAll('button')).find((b) => {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const r = b.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const pel = ((b.dataset && b.dataset.pelClick) || '').trim();
          if (pel === 'chat_tap_attachment' || pel === 'chat_stop_response') return false;
          const label = [
            b.getAttribute('aria-label') || '',
            b.getAttribute('title') || '',
            b.getAttribute('data-testid') || '',
            pel,
            (b.innerText || '').trim(),
          ]
            .join(' ')
            .trim();
          if (nonSendBtnWordRe.test(label)) {
            return false;
          }
          return b.type === 'submit' || /发送|發送|传送|傳送|送出|Send|submit|chat_tap_send/i.test(label);
        }) || null
      );
    };

    let sendBtn = findReadySendBtn();
    if (!sendBtn) {
      const maxWaitSteps = imgList.length > 0 ? 45 : 12;
      for (let w = 0; w < maxWaitSteps; w++) {
        await sleep(250);
        if (detectMuseActivity().composerLocked) break;
        sendBtn = findReadySendBtn();
        if (sendBtn) break;
      }
    }

    let clickedVerifiedSend = false;
    if (sendBtn) {
      clickElementSafely(sendBtn);
      clickedVerifiedSend = true;
    }

    await sleep(80);

    if (!clickedVerifiedSend || (clean && (ta.value || '').trim().length > 0)) {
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

    const didSubmissionTakeEffect = (requireDomProgress) => {
      const curAct = detectMuseActivity();
      if (curAct.composerLocked) return false;
      const curTa = findComposerTextarea(true);
      const inputCleared = Boolean(curTa && curTa.isConnected && (curTa.value || '').trim() === '');
      const nowBlocks = document.querySelectorAll('[data-message-id]');
      const nowLastId = nowBlocks.length > 0 ? (nowBlocks[nowBlocks.length - 1].getAttribute('data-message-id') || '') : '';
      const domProgressed = nowBlocks.length > preCount || (nowLastId && nowLastId !== preLastId) || curAct.working;
      if (requireDomProgress) {
        return inputCleared && domProgressed;
      }
      return inputCleared && textAccepted && (domProgressed || clickedVerifiedSend || !clean);
    };

    for (let i = 0; i < 16; i++) {
      await sleep(100);
      if (didSubmissionTakeEffect(false)) {
        setActionHint('已发送 ✓', 2500);
        setTimeout(() => pushSnapshot(true), 250);
        return { ok: true };
      }
    }

    if (composerRoot && !clickedVerifiedSend && !detectMuseActivity().composerLocked && (ta.value || '').trim() !== '') {
      const fallbackBtns = Array.from(composerRoot.querySelectorAll('button')).filter((b) => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const meta = [
          b.getAttribute('aria-label') || '',
          b.getAttribute('title') || '',
          b.getAttribute('data-testid') || '',
          (b.dataset && b.dataset.pelClick) || '',
          (b.innerText || '').trim(),
        ]
          .join(' ')
          .trim();
        return !nonSendBtnWordRe.test(meta);
      });
      if (fallbackBtns.length > 0) {
        clickElementSafely(fallbackBtns[fallbackBtns.length - 1]);
        for (let i = 0; i < 16; i++) {
          await sleep(100);
          if (didSubmissionTakeEffect(true)) {
            setActionHint('已发送 ✓', 2500);
            setTimeout(() => pushSnapshot(true), 250);
            return { ok: true };
          }
        }
      }
    }

    const success = didSubmissionTakeEffect(true) || (clickedVerifiedSend && didSubmissionTakeEffect(false));
    if (!success) {
      try {
        const curTa = findComposerTextarea(true) || ta;
        if (curTa && curTa.isConnected) {
          fillTextarea(curTa, '');
        }
      } catch (_) {}
    }
    const endAct = detectMuseActivity();
    setActionHint(success ? '已发送 ✓' : '发送失败(已清空)', 2500);
    setTimeout(() => pushSnapshot(true), 250);
    return success
      ? { ok: true }
      : {
          ok: false,
          composerLocked: Boolean(endAct.composerLocked),
          error: endAct.composerLocked
            ? '当前窗口处于「' + (endAct.approvalHint || '一项任务需要审核') + '」锁定状态，无法发送消息'
            : '发送按钮未解锁或消息未真正提交，已自动清空输入框防误发',
        };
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
      if (/^(停止|停止任务|停止任務|停止工作|停止生成|停止產生|停止回复|停止回覆|停止响应|停止回應|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)) {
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
        try {
          localStorage.setItem(STORAGE_EMP_KEY, assignedEmployeeName);
        } catch (_) {}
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
      try {
        localStorage.setItem(STORAGE_EMP_KEY, assignedEmployeeName);
      } catch (_) {}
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
      const res = await respondApprovalInMuse(params.decision || 'allow', Boolean(params.preferAlwaysAllow));
      if (reqId) sendWs({ request_id: reqId, ...res });
      return;
    }

    if (action === 'click_retry') {
      const res = await clickRetryInMuse();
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
    if (ws) return;
    try {
      const sock = browser.runtime.connect({ name: 'muse-page-bridge' });
      ws = sock;
      const resetConnection = () => {
        if (ws !== sock) return;
        connected = false;
        ws = null;
        updateBadgeUI();
        scheduleReconnect(3200);
      };
      sock.onMessage.addListener((event) => {
        if (ws !== sock) return;
        if (event?.type === 'open') {
          connected = true;
          lastSnapshotHash = '';
          const snap = extractSnapshot();
          sendWs({ type: 'muse_online', instance_id: instanceId, url: location.href, title: document.title, data: snap });
          updateBadgeUI(snap);
        } else if (event?.type === 'message') {
          try { handleCommand(JSON.parse(String(event.data || '{}'))); } catch (_) {}
        } else if (event?.type === 'close') {
          // 主动 disconnect 不会在当前端触发 onDisconnect，必须先重置并安排重连。
          resetConnection();
          try { sock.disconnect(); } catch (_) {}
        }
      });
      sock.onDisconnect.addListener(resetConnection);
      sock.postMessage({ type: 'connect' });
    } catch (_) {
      ws = null;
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

  async function resolveTabContext() {
    for (let i = 0; i < 6; i++) {
      try {
        const ctx = await browser.runtime.sendMessage({ type: 'get_tab_context' });
        if (ctx && ctx.ffInstanceId) {
          ffMeta = ctx;
          break;
        }
      } catch (_) {}
      await sleep(250);
    }
    const instPart = ffMeta.ffInstanceId || 'ff';
    const storePart = ffMeta.cookieStoreId || ('rnd-' + Math.random().toString(36).slice(2, 8));
    instanceId = 'FF-' + instPart + '-' + storePart;
  }

  async function boot() {
    await resolveTabContext();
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
    document.addEventListener('DOMContentLoaded', () => void boot(), { once: true });
  } else {
    void boot();
  }
})();
