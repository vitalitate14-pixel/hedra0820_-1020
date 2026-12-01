import { request } from 'node:http';
import WebSocket from 'ws';

/**
 * 通过浏览器远程调试端口（--remote-debugging-port）读取/控制轮换池浏览器的页面。
 * 只用于轮换池自己启动的浏览器，Hedra 原有的打开逻辑不受影响。
 */

export interface CdpPage {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

export function listPages(port: number, timeoutMs = 3000): Promise<CdpPage[]> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/json/list', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          resolve(Array.isArray(arr) ? arr.filter((p: any) => p && p.type === 'page') : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });
}

/**
 * 识别 Chrome 浏览器原生「开启云同步 / 以 XX 的身份继续」模态子窗口（SigninViewController，448px 圆角白框）：
 * 仅精确匹配 Chrome 自身的个人资料同步/重认证内部模态框，绝不匹配网页端正常的 Google OAuth 登录页。
 */
export function isChromeSigninModalUrl(url?: string): boolean {
  const u = String(url || '').trim();
  if (!u) return false;
  if (
    /^chrome:\/\/(sync-confirmation|history-sync-optin|managed-user-profile-notice|enterprise-profile-welcome|signin-email-confirmation|signin-error|signin-reauth|profile-customization)(\/|$|\?)/i.test(
      u,
    )
  ) {
    return true;
  }
  if (/^https:\/\/accounts\.google\.com\/embedded\/xreauth\/chrome(\/|$|\?)/i.test(u)) {
    return true;
  }
  return false;
}

function closeCdpTargetHttp(port: number, targetId: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      { host: '127.0.0.1', port, path: `/json/close/${encodeURIComponent(targetId)}`, method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

/**
 * 自动检测并关闭 Chrome 原生卡死白框（如点击右上角「以 XX 的身份继续」弹出的 448×392 空白同步框）：
 * 同时检查 type='page' 与 type='other' 的 WebContents，仅销毁该内部模态框，不关闭浏览器或任何网页标签页。
 */
export async function dismissChromeSigninModals(port: number, timeoutMs = 1500): Promise<number> {
  const allTargets: CdpPage[] = await new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/json/list', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          resolve(Array.isArray(arr) ? arr.filter((p: any) => p && p.id) : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });

  const modals = allTargets.filter((t) => isChromeSigninModalUrl(t.url));
  if (!modals.length) return 0;

  let closed = 0;
  for (const m of modals) {
    if (m.webSocketDebuggerUrl) {
      await evaluate(
        m.webSocketDebuggerUrl,
        `(() => { try { chrome?.send?.('undo'); chrome?.send?.('cancel'); window.close(); } catch {} return true; })()`,
        700,
      ).catch(() => {});
    }
    const ok = await closeCdpTargetHttp(port, m.id, 1500);
    if (ok) closed++;
  }
  return closed;
}

/** 在指定页面上执行一条 CDP 指令 */
export function cdpSend(wsUrl: string, method: string, params: any = {}, timeoutMs = 15000): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket: any = new WebSocket(wsUrl);
    let done = false;
    const timer = setTimeout(() => finish(new Error(`CDP ${method} 超时`)), timeoutMs);
    function finish(err?: Error, result?: any) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { }
      if (err) reject(err); else resolve(result);
    }
    socket.on('error', (e: any) => finish(e instanceof Error ? e : new Error(String(e))));
    socket.on('close', () => finish(new Error('CDP 连接已断开')));
    socket.on('open', () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.on('message', (data: any) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id !== 1) return;
        if (msg.error) finish(new Error(msg.error.message || 'CDP 错误'));
        else finish(undefined, msg.result);
      } catch (e) {
        finish(e as Error);
      }
    });
  });
}

export async function evaluate(wsUrl: string, expression: string, timeoutMs = 15000): Promise<any> {
  const r = await cdpSend(wsUrl, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails?.exception?.description || r.exceptionDetails.text || '页面脚本出错');
  return r?.result?.value;
}

export function navigate(wsUrl: string, url: string) {
  return cdpSend(wsUrl, 'Page.navigate', { url });
}

const FLOW_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(flow\.google\.com|labs\.google)\//i;
const GOOGLE_AUTH_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(accounts\.google\.com|gds\.google\.com|myaccount\.google\.com)\//i;

export function isFlowUrl(url?: string) {
  return !!url && FLOW_HOST_RE.test(url);
}

export function isGoogleAuthUrl(url?: string) {
  return !!url && GOOGLE_AUTH_HOST_RE.test(url);
}

/**
 * 根据 URL 识别是否停留在谷歌登录 / 身份验证 / 安全拦截 / 账号停用页面。
 * 保留数秒启动宽限期，避免把正常静默 Cookie 刷新重定向（CheckCookie / passive=true）误判为失效。
 */
export function classifyAuthOrBlockedUrl(
  url?: string,
  ageMs = 0,
): { blocked: boolean; kind?: string; reason?: string } {
  if (!url || !GOOGLE_AUTH_HOST_RE.test(url)) return { blocked: false };
  if (
    /\/signin\/challenge|\/v3\/signin\/challenge|\/challenge\/|\/speedbump\/|\/disabled|\/signin\/rejected|\/RecoverAccount|\/Interstitial|\/restrictions/i.test(
      url,
    )
  ) {
    if (ageMs < 6_000) return { blocked: false };
    return {
      blocked: true,
      kind: 'verify_account',
      reason: '账号需要谷歌安全验证或已被停用/受限',
    };
  }
  if (/signin|ServiceLogin|v3\/signin|InteractiveLogin|AccountChooser|AddSession/i.test(url)) {
    if (/passive=true/i.test(url) && ageMs < 15_000) return { blocked: false };
    if (ageMs < 8_000) return { blocked: false };
    return {
      blocked: true,
      kind: 'login_required',
      reason: '登录已失效或需验证（停留在谷歌登录/选号页）',
    };
  }
  if (ageMs >= 16_000) {
    return {
      blocked: true,
      kind: 'verify_account',
      reason: '卡在谷歌账号验证/跳转页无法进入 Flow',
    };
  }
  return { blocked: false };
}

export function extractProjectId(url?: string): string | null {
  if (!url || !isFlowUrl(url)) return null;
  const m = url.match(/\/project\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

/**
 * 规范化成「强制简体中文」的 Flow 链接。
 * 实测：labs.google/fx/zh/... 会被重定向到 flow.google.com 并丢掉 zh；
 * 而 flow.google.com 会以 ?hl=zh-CN 为准返回简体中文界面（优先级高于浏览器语言）。
 */
export function toChineseFlowUrl(url?: string): string {
  const pid = extractProjectId(url);
  if (pid) return `https://flow.google.com/project/${pid}?hl=zh-CN`;
  return 'https://flow.google.com/?hl=zh-CN';
}

const FLOW_DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], mat-dialog-container, .mat-mdc-dialog-container, .cdk-overlay-pane';
const FLOW_OWN_OVERLAY_SELECTOR = '#flow-batch-overlay, #flow-import-dialog, #flow-alarm-dialog, #flow-batch-fab';

/**
 * 页面内脚本片段：检测并自动点击 Flow 连续创作/奖励点数弹窗（如「领取 20 Flow 点数」里的「领取奖励点数」按钮），
 * 以及领取后的确认弹窗（如「继续创作 / 知道了 / Done」）。
 * 注意：优先点击领取按钮，避免误点左侧的「不用了 / No thanks / Dismiss」。
 */
const FLOW_CLAIM_REWARD_FN_SRC = `
  const _isVisibleEl = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0.05;
  };
  const _btnLabel = (b) => {
    try {
      const clone = b.cloneNode(true);
      clone.querySelectorAll('mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, svg').forEach(el => el.remove());
      const cleaned = (clone.textContent || '').replace(/\\s+/g, ' ').trim();
      if (cleaned) return cleaned;
    } catch {}
    return (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  };
  const _isActionableBtn = (b) =>
    _isVisibleEl(b) &&
    !b.disabled &&
    b.getAttribute('aria-disabled') !== 'true' &&
    !b.closest('${FLOW_OWN_OVERLAY_SELECTOR}');
  const _CLAIM_EXACT_RE = /^(领取奖励点数|領取獎勵點數|领取点数|領取點數|领取奖励积分|領取獎勵積分|领取积分|領取積分|领取奖励|領取獎勵|立即领取|立即領取|领取\\s*\\d+\\s*(?:个|個)?\\s*(?:Flow\\s*)?(?:点数|點數|积分|積分)|Claim\\s+(?:reward|bonus)?\\s*credits|Claim\\s+rewards?|Claim\\s+points|Claim\\s+now|Claim\\s+\\d+\\s*(?:Flow\\s*)?credits)$/i;
  const _REWARD_CTX_RE = /领取.*(?:Flow|点数|积分|奖励)|領取.*(?:Flow|點數|積分|獎勵)|连续创作|連續創作|解锁.*(?:奖励|点数|积分)|解鎖.*(?:獎勵|點數|積分)|Flow\\s*(?:点数|點數|credits)|Claim.*(?:Flow|credits|reward)|unlocked.*(?:reward|credits)|reward\\s*credits/i;
  const _CLAIM_SHORT_RE = /^(领取|領取|Claim)$/i;
  const _CLAIMED_CTX_RE = /(?:已领取|已領取|领取成功|領取成功|已发放|已發放|已到账|已到帳|credited|claimed).*(?:点数|點數|积分|積分|奖励|獎勵|credits|reward)|(?:点数|點數|积分|積分|奖励|獎勵|credits|reward).*(?:已领取|已領取|领取成功|領取成功|已发放|已發放|已到账|已到帳|credited|claimed)/i;
  const _CLAIMED_ACK_RE = /^(继续创作|繼續創作|开始创作|開始創作|知道了|好的|确定|確定|完成|关闭|關閉|Continue\\s*creating|Start\\s*creating|Got\\s*it|Done|OK|Close)$/i;
  const _tryClaimRewardDialog = () => {
    const dialogs = Array.from(document.querySelectorAll('${FLOW_DIALOG_SELECTOR}'))
      .filter((d) => _isVisibleEl(d) && !d.closest('${FLOW_OWN_OVERLAY_SELECTOR}'));
    for (const dlg of dialogs) {
      const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(_isActionableBtn);
      const exactBtn = btns.find((b) => _CLAIM_EXACT_RE.test(_btnLabel(b)));
      if (exactBtn) {
        const text = _btnLabel(exactBtn);
        exactBtn.click();
        return { claimed: true, text };
      }
      const dlgText = (dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ');
      if (_REWARD_CTX_RE.test(dlgText)) {
        const shortBtn = btns.find((b) => _CLAIM_SHORT_RE.test(_btnLabel(b)));
        if (shortBtn) {
          const text = _btnLabel(shortBtn);
          shortBtn.click();
          return { claimed: true, text };
        }
      }
      if (_CLAIMED_CTX_RE.test(dlgText)) {
        const ackBtn = btns.find((b) => _CLAIMED_ACK_RE.test(_btnLabel(b)));
        if (ackBtn) {
          const text = _btnLabel(ackBtn);
          ackBtn.click();
          return { claimed: true, text };
        }
      }
    }
    // 兜底：若该弹窗未标注标准 dialog role，直接按明确的「领取奖励点数」按钮文案匹配
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(_isActionableBtn);
    const fallbackBtn = allBtns.find((b) => _CLAIM_EXACT_RE.test(_btnLabel(b)));
    if (fallbackBtn) {
      const text = _btnLabel(fallbackBtn);
      fallbackBtn.click();
      return { claimed: true, text };
    }
    return { claimed: false };
  };
`;

/** 自动点击 Flow 页面上的「领取奖励点数」弹窗（如连续创作 3 天解锁 20 Flow 点数），避免阻塞上传和生成 */
export const claimFlowRewardCreditsExpression = `(() => {
${FLOW_CLAIM_REWARD_FN_SRC}
  return _tryClaimRewardDialog();
})()`;

/** 自动关闭 Flow 页面上的更新宣传/欢迎引导弹窗、奖励点数领取弹窗及图片使用权确认框（如「领取 20 Flow 点数」的「领取奖励点数」、「Introducing Omni 1.2!」的「开始使用 / Get started」或「此图片的使用权」的「我同意 / I agree」按钮） */
export const dismissFlowOnboardingExpression = `(() => {
${FLOW_CLAIM_REWARD_FN_SRC}
  const claimed = _tryClaimRewardDialog();
  if (claimed.claimed) return 'claimed';
  const dialogs = Array.from(document.querySelectorAll('${FLOW_DIALOG_SELECTOR}'))
    .filter((d) => _isVisibleEl(d) && !d.closest('${FLOW_OWN_OVERLAY_SELECTOR}'));
  for (const dlg of dialogs) {
    const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(_isActionableBtn);
    const btn = btns.find(b => {
      const t = _btnLabel(b);
      return /^(我同意|同意|我接受|接受|开始使用|開始使用|立即体验|立即體驗|知道了|我明白了|继续|繼續|I\\s*agree|Agree|Accept|Get started|Got it|Try it out|Dismiss)$/i.test(t);
    });
    if (btn) { btn.click(); return 'dismissed'; }
  }
  return 'none';
})()`;

/**
 * 检测 Flow 项目工作区界面是否已真正打开并渲染完成：
 * - 位于 /project/<id>
 * - 底部提示词富文本框 (.ProseMirror / flow-prompt-box) 与生成按钮已可见
 * - 画布区域（拖放提示文案 / 已有素材图块 / 无加载转圈的完整工作区）已就绪
 */
export const checkFlowProjectReadyExpression = `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0.05;
  };
${FLOW_CLAIM_REWARD_FN_SRC}
  const claimedReward = _tryClaimRewardDialog();
  if (!claimedReward.claimed) {
    const dialogs = Array.from(document.querySelectorAll('${FLOW_DIALOG_SELECTOR}'))
      .filter((d) => visible(d) && !d.closest('${FLOW_OWN_OVERLAY_SELECTOR}'));
    for (const dlg of dialogs) {
      const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(_isActionableBtn);
      const btn = btns.find(b => {
        const t = _btnLabel(b);
        return /^(我同意|同意|我接受|接受|开始使用|開始使用|立即体验|立即體驗|知道了|我明白了|继续|繼續|I\\s*agree|Agree|Accept|Get started|Got it|Try it out|Dismiss)$/i.test(t);
      });
      if (btn) { try { btn.click(); } catch {} }
    }
  }
  const href = location.href || '';
  const inProject = /\\/project\\/[A-Za-z0-9_-]+/.test(href);
  if (!inProject) {
    return { ready: false, inProject: false, reason: 'not_in_project_url', readyState: document.readyState, href };
  }
  const editor = document.querySelector("flow-rich-text-editor div.ProseMirror, div.ProseMirror[contenteditable='true'], flow-prompt-box, .prompt-box-container, .prompt-box");
  const editorVisible = visible(editor);
  const genBtnCandidates = Array.from(document.querySelectorAll("button.generate-icon-button, flow-generate-icon-button button, button[type='submit'], button")).filter(visible);
  const genBtnVisible = genBtnCandidates.some(b => {
    if (b.matches("button.generate-icon-button, flow-generate-icon-button button")) return true;
    const al = (b.getAttribute('aria-label') || '').trim();
    if (/^(开始生成|開始產生|開始生成|Generate)$/i.test(al)) return true;
    return Array.from(b.querySelectorAll('mat-icon, .google-symbols')).some(ic => (ic.textContent || '').trim() === 'arrow_forward');
  });
  const insufficientPointsVisible = Array.from(
    document.querySelectorAll(
      "flow-prompt-warning-button button, button.prompt-warning-button, .prompt-warning-button, button[aria-label*='点数不足'], button[aria-label*='點數不足'], button[aria-label*='积分不足'], button[aria-label*='積分不足'], button[aria-label*='insufficient' i]"
    )
  ).some(visible);
  const phrases = ['开始创建或拖放媒体', '拖放媒体', '开始创建', '開始建立或拖放媒體', '拖放媒體', '新增媒體', '上傳項目', 'drop media', 'drag media', 'drop files', 'drag files', 'start creating'];
  let hasDropZoneText = false;
  document.querySelectorAll("div,section,main,[role='main'],[role='button'],span,p").forEach(el => {
    if (hasDropZoneText) return;
    if (el.closest('#flow-batch-overlay, #flow-import-dialog, #flow-alarm-dialog, #flow-batch-fab')) return;
    const r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 30 || r.bottom <= 0 || r.top >= innerHeight) return;
    const txt = String((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').toLowerCase();
    if (phrases.some(p => txt.includes(p))) hasDropZoneText = true;
  });
  const mainEl = document.querySelector('flow-project-page, main') || document.body;
  const mediaTiles = Array.from(mainEl.querySelectorAll('flow-image-tile, flow-video-tile, flow-grid-tile-container, [data-tile-id], cdk-virtual-scroll-viewport img, .tiles-container img, video')).filter(el => {
    if (el.closest('#flow-batch-overlay, header, nav, flow-header')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 50 && r.height > 50;
  }).length;
  const spinners = Array.from(mainEl.querySelectorAll("mat-spinner, mat-progress-spinner, [role='progressbar']")).filter(el => {
    if (el.closest('#flow-batch-overlay')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 18 && r.height > 18 && visible(el);
  }).length;
  const canvasReady = hasDropZoneText || mediaTiles > 0 || (document.readyState === 'complete' && spinners === 0);
  const ready = Boolean(editorVisible && (genBtnVisible || insufficientPointsVisible) && canvasReady);
  return {
    ready,
    inProject: true,
    editorVisible,
    genBtnVisible,
    insufficientPointsVisible,
    hasDropZoneText,
    mediaTiles,
    spinners,
    readyState: document.readyState,
    href,
  };
})()`;

/** 自动点击 Flow 首页的「新建项目」按钮（优先认 add 图标，其次认文字；若有奖励点数或宣传弹窗先顺手处理） */
export const clickNewProjectExpression = `(async () => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
${FLOW_CLAIM_REWARD_FN_SRC}
  let clickedLandingCta = false;
  for (let i = 0; i < 40; i++) {
    if (location.pathname.includes('/project/')) return 'already';
    const claimed = _tryClaimRewardDialog();
    if (claimed.claimed) { await new Promise(r => setTimeout(r, 400)); continue; }
    const dialogs = Array.from(document.querySelectorAll('${FLOW_DIALOG_SELECTOR}'))
      .filter((d) => visible(d) && !d.closest('${FLOW_OWN_OVERLAY_SELECTOR}'));
    for (const dlg of dialogs) {
      const dBtns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(_isActionableBtn);
      const dBtn = dBtns.find(b => /^(开始使用|開始使用|立即体验|立即體驗|知道了|Get started|Got it|Try it out)$/i.test(_btnLabel(b)));
      if (dBtn) { dBtn.click(); await new Promise(r => setTimeout(r, 400)); }
    }
    const cands = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(visible);
    let btn = cands.find(b => /新建项目|新建專案|新增專案|new project/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
    if (!btn && !/about|tools\\/flow/i.test(location.pathname || '')) {
      btn = cands.find(b => {
        const icon = b.querySelector('mat-icon, i, .material-icons, .material-symbols-outlined, .google-symbols');
        const t = (icon && icon.textContent || '').trim();
        return t === 'add' || t === 'add_2';
      });
    }
    if (btn) { btn.click(); return 'clicked'; }
    if (!clickedLandingCta) {
      const enterBtn = cands.find(b => /^(使用\\s*Flow\\s*(?:创建|创作|建立)|開始使用\\s*Flow|Create\\s*with\\s*Flow|Try\\s*Flow|立即体验\\s*Flow)$/i.test(_btnLabel(b)));
      if (enterBtn) {
        clickedLandingCta = true;
        enterBtn.click();
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
    }
    await new Promise(r => setTimeout(r, 500));
  }
  return 'not_found';
})()`;

/**
 * 只读检测：判断尚未进入 Flow 主界面的浏览器是否卡在「账号验证 / 登录失效 / 停用 / 地区或资格受限 / 未注册 Flow 引导页」。
 * 仅做纯文本与可见元素只读检查，绝不点击任何验证或人机挑战控件。
 */
export const inspectFlowEntryGateExpression = `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0.05;
  };
  const href = location.href || '';
  const host = (location.hostname || '').toLowerCase();
  const path = location.pathname || '';
  const readyState = document.readyState;

  if (host.endsWith('accounts.google.com') || host.endsWith('gds.google.com') || host.endsWith('myaccount.google.com')) {
    const heading = Array.from(document.querySelectorAll('h1, h2, [role="heading"]'))
      .filter(visible)
      .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' / ')
      .slice(0, 60);
    const bodyHead = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, 600);
    const combined = document.title + ' ' + heading + ' ' + bodyHead;
    if (/验证您的身份|确认是您本人|验证这是您本人|两步验证|安全验证|异常活动|已被停用|帐号已被停用|账号已被停用|手机验证|输入验证码|Verify it.?s you|2-Step Verification|Confirm your identity|unusual activity|disabled|Confirm it.?s you/i.test(combined)) {
      return { blocked: true, kind: 'verify_account', minHits: 2, reason: '账号需谷歌身份验证或已被停用' + (heading ? '（' + heading + '）' : '') };
    }
    return { blocked: true, kind: 'login_required', minHits: 2, reason: '谷歌账号未登录或需重新验证' + (heading ? '（' + heading + '）' : '') };
  }

  if (readyState === 'loading') {
    return { blocked: false, state: 'loading', href };
  }

  const inProjectUrl = /\\/project\\/[A-Za-z0-9_-]+/.test(path);
  const hasEditor = visible(document.querySelector("flow-rich-text-editor div.ProseMirror, div.ProseMirror[contenteditable='true'], flow-prompt-box, .prompt-box-container, .prompt-box"));
  if (inProjectUrl && hasEditor) {
    return { blocked: false, state: 'in_workspace', href };
  }

  const clickables = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(visible);
  const btnTexts = clickables.map(b => ((b.innerText || b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim());
  const hasNewProjectBtn = clickables.some((b, idx) => {
    if (/新建项目|新建專案|新增專案|new\\s*project/i.test(btnTexts[idx] || '')) return true;
    const icon = b.querySelector('mat-icon, i, .material-icons, .material-symbols-outlined, .google-symbols');
    const icTxt = (icon && icon.textContent || '').trim();
    return (icTxt === 'add' || icTxt === 'add_2') && !/about|tools\\/flow/i.test(path);
  });
  const hasProjectLinks = Array.from(document.querySelectorAll('a[href*="/project/"]')).some(visible);
  if (hasNewProjectBtn || hasProjectLinks) {
    return { blocked: false, state: 'on_dashboard', href };
  }

  const spinners = Array.from(document.querySelectorAll("mat-spinner, mat-progress-spinner, [role='progressbar']")).filter(el => {
    if (el.closest('#flow-batch-overlay')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 18 && r.height > 18 && visible(el);
  }).length;
  if (spinners > 0) {
    return { blocked: false, state: 'spinner_loading', href };
  }

  const visibleText = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 2500);

  const ineligibleMatch = visibleText.match(/目前不支持你所在的国家|不支持您所在的国家|在你所在的国家\\/地区不可用|所在地区暂不支持|无法使用此服务|帐号不符合条件|账号不符合条件|未满\\s*18\\s*周?岁|管理员已停用|加入候补名单|加入等候名单|isn.?t available in your country|not available in your country|not supported in your region|not eligible to use|join the waitlist|doesn.?t have access to Flow/i);
  if (ineligibleMatch) {
    return { blocked: true, kind: 'ineligible', minHits: 2, reason: '账号无资格或地区受限（' + ineligibleMatch[0] + '）' };
  }

  const hasAvatar = Array.from(document.querySelectorAll('img[src*="googleusercontent.com"], a[href*="SignOutOptions"], button[aria-label*="Google 账号"], button[aria-label*="Google Account"], button[aria-label*="Google 帳戶"]')).some(visible);
  const signInBtn = btnTexts.find(t => /^(登录|登入|使用\\s*Google\\s*(账号|帳戶)?登录|通过\\s*Google\\s*登录|Sign\\s*in|Sign\\s*in\\s*with\\s*Google|Log\\s*in)$/i.test(t));
  if (!hasAvatar && signInBtn) {
    return { blocked: true, kind: 'login_required', minHits: 2, reason: '账号未登录 Flow（页面停留在「' + signInBtn + '」）' };
  }

  const marketingCta = btnTexts.find(t => /^(Create\\s*with\\s*Flow|使用\\s*Flow\\s*创作|開始使用\\s*Flow|Try\\s*Flow|立即体验\\s*Flow|注册|註冊|Sign\\s*up)$/i.test(t));
  if (marketingCta && !inProjectUrl) {
    return { blocked: true, kind: 'unregistered', minHits: 3, reason: '账号未注册/未开通 Flow（停留在介绍页「' + marketingCta + '」）' };
  }

  const hasCheckbox = Array.from(document.querySelectorAll('input[type="checkbox"], mat-checkbox, [role="checkbox"]')).some(visible);
  const isRegistrationConsent =
    !inProjectUrl &&
    readyState === 'complete' &&
    (hasCheckbox || /服务条款|服務條款|隐私权政策|隱私權政策|Terms of Service|Privacy Policy/i.test(visibleText)) &&
    /欢迎使用\\s*Flow|Welcome\\s*to\\s*Flow|完成注册|创建个人资料|接收.*电子邮件|marketing emails|opt in|Google Labs/i.test(visibleText);
  if (isRegistrationConsent) {
    return { blocked: true, kind: 'unregistered', minHits: 3, reason: '账号未完成 Flow 首次注册协议，无法进入主界面' };
  }

  return { blocked: false, state: inProjectUrl ? 'project_not_ready' : 'non_project_page', href };
})()`;
