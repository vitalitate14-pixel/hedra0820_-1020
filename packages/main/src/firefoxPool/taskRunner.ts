import { renderLog } from '@main/helpers/LogsHelper';
import { db } from '@main/db/DBServer';
import type { Account } from '@main/db/entity';
import type { BrowserSession, LoginCallbacks } from '@main/modules/LoginCommon';
import { fetchMetaOtpViaChromeGmail, type MuseRunOptions } from '@main/modules/LoginWithMuse';
import {
  claimInviteCodeForAccount,
  confirmInviteCodeUsed,
  findCollectedMuseInviteByEmail,
  recordCollectedMuseInviteCode,
  releaseInviteCodeClaim,
} from '@main/modules/MuseInviteStore';
import { firefoxPoolManager } from './manager';

export type FirefoxTaskType =
  | 'gmail'
  | 'muse'
  | 'muse_invite'
  | 'muse_connect'
  | 'muse_collect'
  | 'muse_privacy'
  | 'muse_reset';

export interface FirefoxVirtualBrowserSession extends BrowserSession {
  isFirefoxVirtualSession: true;
  detachSession: () => Promise<void>;
  isAlive: () => boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomInt = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;

const uiFocusLockByInst = new Map<string, Promise<void>>();

export function withFirefoxUiLock<T>(ffInstanceId: string, fn: () => Promise<T>): Promise<T> {
  const prev = uiFocusLockByInst.get(ffInstanceId) || Promise.resolve();
  const next = prev.then(fn, fn);
  uiFocusLockByInst.set(
    ffInstanceId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

const GMAIL_META_SEARCH_QUERY = 'in:anywhere newer_than:2d (Meta OR Muse)';
const GMAIL_META_SEARCH_URL = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(
  GMAIL_META_SEARCH_QUERY,
)}`;
export const MUSE_PLATFORM_SIGNUP_URL = 'https://platform.muse.ai/?return_to=%2F&aymh_complete=1';
export const MUSE_ACTIVATION_SETUP_URL = 'https://muse.ai/?activation_view=setup';

const CONNECTOR_SPECS = [
  { id: 'drive', label: 'Google 云端硬盘', iconKey: 'connectorGoogleDrive', pattern: 'Drive|云端硬盘|雲端硬碟' },
  { id: 'sheets', label: 'Google 表格', iconKey: 'connectorGoogleSheets', pattern: 'Sheets|表格|試算表' },
  { id: 'docs', label: 'Google 文档', iconKey: 'connectorGoogleDocs', pattern: 'Docs|文档|文件' },
];

export function isFirefoxSupportedTaskType(type: string): type is FirefoxTaskType {
  return (
    type === 'gmail' ||
    type === 'muse' ||
    type === 'muse_invite' ||
    type === 'muse_connect' ||
    type === 'muse_collect' ||
    type === 'muse_privacy' ||
    type === 'muse_reset'
  );
}

/** 在指定 Firefox 容器标签页内执行同步/异步代码 */
async function execInTab<T = any>(
  ffInstanceId: string,
  tabId: number,
  bodyCode: string,
  timeoutMs = 45_000,
): Promise<T> {
  return firefoxPoolManager.execInSpecificTab(ffInstanceId, tabId, `(() => { ${bodyCode} })()`, timeoutMs);
}

export type MuseStage =
  | 'session_expired'
  | 'chat'
  | 'age_verify'
  | 'disclosure'
  | 'birthday'
  | 'otp'
  | 'email'
  | 'saved_login'
  | 'muse_landing'
  | 'platform_home'
  | 'checkpoint'
  | 'unknown';

/** 真正重载文档，并确认旧登录表单已销毁，避免在旧页面继续提交邮箱。 */
export async function reloadMuseLoginTab(
  ffInstanceId: string,
  tabId: number,
  shouldAbort: () => boolean,
  resetToMuseHome = false,
): Promise<void> {
  const oldDocument = await execInTab<number>(ffInstanceId, tabId, `
    const stamp = performance.timeOrigin;
    const goHome = ${resetToMuseHome ? 'true' : 'false'} || (location.hostname !== 'muse.ai' && location.hostname !== 'www.muse.ai');
    setTimeout(() => {
      if (goHome) {
        location.replace('https://muse.ai/');
      } else {
        location.reload();
      }
    }, 100);
    return stamp;
  `);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (shouldAbort()) throw new Error('__SYNC_ABORTED__');
    await sleep(400);
    const fresh = await execInTab<boolean>(ffInstanceId, tabId,
      `return performance.timeOrigin !== ${JSON.stringify(oldDocument)} && document.readyState !== 'loading';`,
      5000,
    ).catch(() => false);
    if (fresh) return;
  }
  throw new Error('刷新 Muse 登录页超时，未继续提交账号，请检查网络后重试');
}

async function clickMuseLandingInTab(ffInstanceId: string, tabId: number): Promise<boolean> {
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    const isVis = (el) => {
      if (!el || el.disabled) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const target = Array.from(document.querySelectorAll('a, button, [role="button"]')).find(
      (el) => isVis(el) && /^(登录|登入|开始使用|開始使用|log\\s*in|sign\\s*in|get\\s*started|try\\s*muse)$/i.test((el.innerText || '').trim()),
    );
    if (!target) return false;
    const r = target.getBoundingClientRect();
    const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
    const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 0 };
    const rawEl = target.wrappedJSObject || target;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
      }
    } catch (_) {}
    try { rawEl.click(); } catch (_) { target.click(); }
    return true;
    `,
  ).catch(() => false);
}

async function clickSavedLoginInTab(ffInstanceId: string, tabId: number): Promise<boolean> {
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    const isVis = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const byAttr = Array.from(document.querySelectorAll('[data-pel-click*="aymh"], [data-pel-click*="one_tap"], [data-pel-click*="saved_login"]')).find(isVis);
    const byText = Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
      if (!isVis(b)) return false;
      const txt = (b.innerText || '').trim();
      if (!txt || /其他|another|switch/i.test(txt)) return false;
      return /^(登录|登入|继续|繼續|log\\s*in|sign\\s*in|continue)(\\s+as\\b.*)?$/i.test(txt);
    });
    const target = byAttr || byText;
    if (!target) return false;
    try { target.scrollIntoView({ block: 'center' }); } catch (_) {}
    const r = target.getBoundingClientRect();
    const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
    const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 0 };
    const rawEl = target.wrappedJSObject || target;
    let firedPage = false;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
        rawEl.focus?.();
        rawEl.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
        rawEl.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
        firedPage = true;
      }
    } catch (_) {}
    if (!firedPage) {
      try {
        target.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
        target.dispatchEvent(new MouseEvent('mousedown', downOpts));
        target.focus?.();
        target.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
        target.dispatchEvent(new MouseEvent('mouseup', upOpts));
      } catch (_) {}
    }
    try { rawEl.click(); } catch (_) { target.click(); }
    return true;
    `,
  ).catch(() => false);
}

export async function detectMuseStageInTab(
  ffInstanceId: string,
  tabId: number,
): Promise<MuseStage> {
  try {
    return await execInTab<MuseStage>(
      ffInstanceId,
      tabId,
      `
      if (/auth\\.meta\\.com/i.test(location.hostname) && /\\/checkpoints\\//i.test(location.pathname)) return 'checkpoint';
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const authText = document.body?.innerText || '';
      const hasLoginOtp = Array.from(document.querySelectorAll('input[autocomplete="one-time-code"], button[data-pel-click="login_otp_confirm_click"], button[data-pel-click="login_resend_code_click"]')).some(isVis);
      const hasComposer = Array.from(document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"]')).some((el) => isVis(el));
      if (!hasComposer && /你的登录会话已过期|您的登录会话已过期|登入工作階段已過期|your (?:login )?session has expired|login session.*expired/i.test(authText)) return 'session_expired';
      if ((!hasComposer && hasLoginOtp) || (!hasComposer && /输入安全码并登录|輸入安全碼並登入|重发安全码|重發安全碼|enter.*security code.*log|enter.*6-digit.*code/i.test(authText))) return 'otp';
      const hasDock = isVis(document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]'));
      const hasInviteModal = isVis(document.querySelector('button[data-pel-click="invite_redeem_submit_click"], button[data-pel-click="invite_redeem_dismiss_click"]'));
      if (hasComposer || hasDock || hasInviteModal) return 'chat';
      if (
        /age[_-]?verif|verify[_-]?age/i.test(location.href) ||
        /验证年龄|驗證年齡|verify your age|confirm your age|上传身份证件照片|上傳身分證件相片|上传身份证件|使用信用卡.*验证|绑定\\s*Instagram\\s*主页|添加\\s*Facebook\\s*个人主页|新增\\s*Facebook\\s*個人檔案/i.test(authText)
      ) {
        return 'age_verify';
      }
      if (/\\/access\\/disclosure/i.test(location.href)) return 'disclosure';
      const hasDisclosureBtn = isVis(document.querySelector('button[data-pel-click="access_disclosure_continue_click"], a[href*="legal/ai-terms"]'));
      const hasFormInput = Array.from(document.querySelectorAll('form input, form button[role="combobox"]')).some(isVis);
      if (hasDisclosureBtn && !hasFormInput) return 'disclosure';
      const bodyText = document.body?.innerText || '';
      const visTextInputs = Array.from(document.querySelectorAll('form input[type="text"]:not([autocomplete="one-time-code"])')).filter(isVis);
      const hasNameField = Array.from(
        document.querySelectorAll('input[name="firstName"], input[name="lastName"], input[autocomplete="given-name"], input[autocomplete="family-name"]')
      ).some(isVis);
      if (
        hasNameField ||
        isVis(document.querySelector('fieldset[data-pel-impression="login_birthday_impression"], button[data-pel-click="login_birthday_continue_click"]')) ||
        /请输入生日|完成账户创建|请输入.*姓名|输入姓名|enter your birthday|complete account creation|what.*your name/i.test(bodyText) ||
        visTextInputs.length >= 2
      ) {
        return 'birthday';
      }
      if (Array.from(document.querySelectorAll('form button[role="combobox"], form [role="combobox"]')).filter(isVis).length >= 3) return 'birthday';
      if (
        isVis(document.querySelector('button[data-pel-click="login_otp_confirm_click"], button[data-pel-click="login_resend_code_click"]')) ||
        document.querySelectorAll('form input[autocomplete="one-time-code"], input[autocomplete="one-time-code"]').length > 0 ||
        /请输入你的验证码|6 位数验证码|enter.*6-digit.*code/i.test(bodyText)
      ) {
        return 'otp';
      }
      const hasExplicitEmail = isVis(
        document.querySelector(
          'form input[inputmode="email"], input[data-slot="input"][autocomplete*="username"], input[autocomplete*="username"], input[autocomplete*="email"], button[data-pel-click="login_contact_continue_click"], form input[type="email"], form input[name="email"], input[placeholder*="邮箱"], input[placeholder*="郵箱"], input[placeholder*="手机"], input[placeholder*="手機"], input[placeholder*="email" i]'
        )
      );
      const isAuthContext =
        /login|signin|auth/i.test(location.pathname) ||
        /登录|登入|注册|註冊|邮箱|郵箱|手机|手機|log\\s*in|sign\\s*in|continue\\s*with/i.test(bodyText);
      const hasGenericTextEmail =
        isAuthContext && isVis(document.querySelector('form input[type="text"]:not([autocomplete="one-time-code"])'));
      if (hasExplicitEmail || hasGenericTextEmail) {
        return 'email';
      }
      const hasSavedTrigger = isVis(document.querySelector('[data-pel-click*="aymh"], [data-pel-click*="one_tap"], [data-pel-click*="saved_login"]'));
      const savedBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
        if (!isVis(b)) return false;
        const txt = (b.innerText || '').trim();
        if (!txt || /其他|another|switch/i.test(txt)) return false;
        return /^(登录|登入|继续|繼續|log\\s*in|sign\\s*in|continue)(\\s+as\\b.*)?$/i.test(txt);
      });
      if (
        hasSavedTrigger ||
        (savedBtns.length > 0 &&
          (/[a-zA-Z0-9]\\*{1,}[^@\\s]*@[^.\\s]+\\.[a-zA-Z]{2,}/.test(bodyText) ||
            /登录\\s*Muse|登入\\s*Muse|Log\\s*in\\s*to\\s*Muse|Log\\s*into\\s*Muse|Continue\\s*as/i.test(bodyText)))
      ) {
        return 'saved_login';
      }
      if (
        location.hostname === 'platform.muse.ai' &&
        !/\\/(login|auth|checkpoint|signup|register)/i.test(location.pathname) &&
        document.readyState === 'complete' &&
        !document.querySelector('[aria-busy="true"]') &&
        !Array.from(document.querySelectorAll('input')).some(isVis)
      ) {
        const trimmedBody = bodyText.trim();
        if (
          (trimmedBody.length > 10 && !/^(loading|正在加载|載入中)\\.{0,3}$/i.test(trimmedBody)) ||
          document.querySelectorAll('a, button').length >= 3
        ) {
          return 'platform_home';
        }
      }
      if (location.hostname === 'muse.ai' || location.hostname === 'www.muse.ai') {
        const landingCta = Array.from(document.querySelectorAll('a, button, [role="button"]')).some(
          (el) => isVis(el) && /^(登录|登入|开始使用|開始使用|log\\s*in|sign\\s*in|get\\s*started|try\\s*muse)$/i.test((el.innerText || '').trim()),
        );
        if (landingCta) return 'muse_landing';
      }
      return 'unknown';
      `,
    );
  } catch {
    return 'unknown';
  }
}

async function isGoogleLoggedInByTabs(accountId: number): Promise<boolean> {
  const tabs = await firefoxPoolManager.listTabsForAccount(accountId);
  return tabs.some((t) => {
    const u = String(t.url || '');
    if (/^https?:\/\/myaccount\.google\.com(?!\/intro(?:\/|$|\?))/i.test(u)) return true;
    if (/^https?:\/\/mail\.google\.com\/mail\/u\/\d+/i.test(u) && !/accounts\.google\.com/i.test(u)) return true;
    return false;
  });
}

async function findTabByHost(accountId: number, hostRegex: RegExp) {
  const tabs = await firefoxPoolManager.listTabsForAccount(accountId);
  return tabs.find((t) => {
    try {
      return hostRegex.test(new URL(t.url || '').hostname);
    } catch {
      return false;
    }
  });
}

async function detectFirefoxGoogleBlocker(
  ffInstanceId: string,
  tabId: number,
  opts?: { allowManualRecaptcha?: boolean; hasTotp?: boolean },
): Promise<string | null> {
  const allowManualRecaptcha = Boolean(opts?.allowManualRecaptcha);
  const hasTotp = opts?.hasTotp !== false;
  return execInTab<string | null>(
    ffInstanceId,
    tabId,
    `
    const href = location.href || '';
    const host = location.hostname || '';
    const path = location.pathname || '';
    if (!/(?:accounts|myaccount|gds|consent)\\.google\\.com$/i.test(host)) return null;

    const allowManualRecaptcha = ${allowManualRecaptcha ? 'true' : 'false'};
    const hasTotp = ${hasTotp ? 'true' : 'false'};

    const isVis = (el) => {
      if (!el) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    // 0) 登录后可选资料补充页（gds.google.com / interstitials / speedbump / 住址/辅助邮箱/简化登录）：自动点多语言跳过或直跳个人资料页
    const SKIP_RE = /^\\s*(?:跳过|跳過|略過|暂不|暫不|暂时不要|暫時不要|以后再说|以後再說|稍后再说|稍後再說|稍后|稍後|不用了|不，谢谢|不，謝謝|以后提醒我|以後提醒我|取消|Skip|Not now|No thanks|No, thanks|Remind me later|Maybe later|Cancel|スキップ|後で|今はしない|건너뛰기|나중에|Omitir|Saltar|Ahora no|Pular|Ignorar|Agora não|Passer|Pas maintenant|Non merci|Überspringen|Nicht jetzt|Nein danke|Salta|Non ora|Overslaan|Niet nu|Pomiń|Nie teraz|Пропустить|Не сейчас|Bỏ qua|Để sau|Lewati|Atla|Şimdi değil|ข้าม)\\s*$/i;
    const isPostLoginOptional =
      host === 'gds.google.com' ||
      (host === 'myaccount.google.com' &&
        /^\\/(?:u\\/\\d+\\/)?(?:interstitials|signinoptions\\/recovery-options-collection|recovery-options-collection)(?:\\/|$)/.test(path));
    if (!path.includes('/challenge/') && (isPostLoginOptional || path.includes('/speedbump'))) {
      const skipBtn = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"]')).find(
        (el) => isVis(el) && !el.disabled && SKIP_RE.test((el.innerText || el.textContent || '').trim()),
      );
      if (skipBtn) {
        try { skipBtn.click(); } catch (_) {}
        return null;
      }
      if (isPostLoginOptional) {
        location.href = 'https://myaccount.google.com/personal-info?hl=zh-CN';
        return null;
      }
    }

    if (host !== 'accounts.google.com') return null;

    const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 2000);
    const headings = Array.from(document.querySelectorAll('h1, [role="heading"]'))
      .filter(isVis)
      .map((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
      .join(' ');

    // 1) Google 偶发「出了点问题 / Something went wrong」临时报错页：自动点「下一步/重试」最多 3 次
    const hasAuthInput = Boolean(
      Array.from(
        document.querySelectorAll(
          'input[type="password"], input[name="Passwd"], input[type="email"], input#identifierId, input[name="identifier"], input#totpPin, input[name="totpPin"]',
        ),
      ).find(isVis),
    );
    const isTransientErr =
      /\\/(?:unknownerror|error)(?:\\/|$)/i.test(path) ||
      (!hasAuthInput &&
        /(出了点问题|出了點問題|发生错误|發生錯誤|Something went wrong|Sorry,\\s*something went wrong|Une erreur s.?est produite|Se ha producido un error|Ein Fehler ist aufgetreten|Si è verificato un errore|問題が発生しました|문제가 발생했습니다|Произошла ошибка)/i.test(
          text,
        ));
    if (isTransientErr) {
      const tries = Number(window.__HEDRA_FF_ERR_RETRY__ || 0);
      if (tries < 3) {
        window.__HEDRA_FF_ERR_RETRY__ = tries + 1;
        const nextBtn = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]')).find(
          (el) =>
            isVis(el) &&
            !el.disabled &&
            /^(下一步|继续|繼續|重试|重試|再试一次|再試一次|Next|Try again|Retry|Continue)$/i.test(
              (el.innerText || el.textContent || '').trim(),
            ),
        );
        if (nextBtn) {
          try { nextBtn.click(); } catch (_) {}
          return null;
        }
      }
      return '登录异常：Google 页面反复提示「出了点问题」';
    }

    // 2) 人机验证（含嵌入在邮箱/密码页里的可见图片验证码与非隐形 reCAPTCHA）
    // 注意：人机验证页绝不能自动点击「试试其他方式」（否则会被 Google 踢进无法登录/账号恢复页）！
    const captchaEls = Array.from(
      document.querySelectorAll(
        '#captchaimg, img[src*="/Captcha?"], input[name="ca"], iframe[src*="recaptcha"][src*="anchor"]:not([src*="size=invisible"]), iframe[src*="recaptcha"][src*="bframe"]',
      ),
    );
    const captchaVisible = captchaEls.some((el) => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 30 || r.height <= 30) return false;
      return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    });
    const hasPwdOrTotpVis = Boolean(
      Array.from(document.querySelectorAll('input[type="password"], input[name="Passwd"], input#totpPin, input[name="totpPin"]')).find(isVis),
    );
    const isRecaptchaPage =
      !hasPwdOrTotpVis &&
      (path.includes('/challenge/recaptcha') ||
        captchaVisible ||
        (path.includes('/challenge/') && /人机验证|人機驗證|不是机器人|不是機器人|not a robot|prove you.?re not a robot/i.test(text)));
    if (isRecaptchaPage) {
      if (!allowManualRecaptcha) {
        return '人机验证：Google 要求人机验证，已跳过';
      }
      // 已开启人工处理人机验证：停留在当前页面等待用户手动点选对勾，绝不触发后续「试试其他方式」
      return '__WAIT_MANUAL_RECAPTCHA__';
    }

    // 3) 账号已被删除 / 已停用 / 不存在（多语言标题 + 邮箱框 aria-invalid）
    const DELETED_RE =
      /(?:账号|帐号|帳號|帳戶|账户)(?:已被|已遭|已)(?:删除|刪除|注销|註銷|停用)|account (?:was |has been )?(?:recently )?(?:deleted|disabled|suspended)|this account (?:was|has been) (?:recently )?(?:deleted|disabled)|アカウント(?:は|が)?削除されました|계정이 삭제|cuenta (?:se ha )?eliminad[ao]|compte supprimé|konto gelöscht|аккаунт удален/i;
    if (DELETED_RE.test(headings) || DELETED_RE.test(text)) {
      return '账号已注销：Google 提示该账号已被删除或停用';
    }

    // 4) 密码错误 / 账号不存在 / 2FA 错误或未配置（有输入框时的精确校验）
    if (hasAuthInput) {
      const invalidEmail = document.querySelector('#identifierId[aria-invalid="true"], input[name="identifier"][aria-invalid="true"]');
      if (
        (invalidEmail && isVis(invalidEmail)) ||
        /找不到您的 Google 账号|找不到您的 Google 帳戶|Couldn['’]t find your Google Account|请输入有效的电子邮件地址|Enter a valid email/i.test(text)
      ) {
        return '账号不存在：Google 提示找不到该账号或邮箱无效';
      }

      const invalidPwd = document.querySelector('input[type="password"][aria-invalid="true"], input[name="Passwd"][aria-invalid="true"]');
      if (
        (invalidPwd && isVis(invalidPwd)) ||
        (path.includes('/challenge/pwd') &&
          /(?:密码|密碼)(?:错误|錯誤|不正确|不正確)|(?:您的|你的|您輸入的|您输入的)?(?:密码|密碼)\\s*(?:在\\s*.{0,30}?(?:前|之前)\\s*)?(?:发生了更改|已被更改|已更改|已變更|不正确|不正確)|wrong password|incorrect password|(?:your )?password (?:was|has been) changed|Try again or click Forgot password/i.test(
            text,
          ))
      ) {
        return '密码错误：密码不正确或已被更改';
      }

      const totpInput = document.querySelector('input#totpPin, input[name="totpPin"]');
      if (totpInput && isVis(totpInput)) {
        if (!hasTotp) {
          return '二步验证码未配置！但却要输入二步验证码！';
        }
        const totpExhausted = document.documentElement?.dataset?.hedraFfTotpExhausted === 'true';
        const totpAlertText = Array.from(document.querySelectorAll('[role="alert"], [aria-live="assertive"]'))
          .map((el) => el.innerText || '')
          .join(' ');
        const totpFailed =
          totpInput.getAttribute('aria-invalid') === 'true' ||
          /验证码错误|驗證碼錯誤|Wrong code|Try again/i.test(totpAlertText);
        if (totpExhausted && totpFailed) {
          return '二步验证码错误！';
        }
      }
      return null;
    }

    // 5) 无法登录 / Google 无法验证此账号归您所有（含「恢复账号」页、/signin/rejected）
    if (
      /\\/(?:rejected|ootp|recovery)(?:\\/|$)/i.test(path) ||
      /(?:无法登录|無法登入|Couldn['’]t sign you in)/i.test(headings) ||
      /Google\\s*无法验证此账号归您所有|Google\\s*無法驗證這個帳戶是您所有|Google\\s*couldn['’]t verify this account belongs to you|couldn['’]t verify it['’]s you|前往[“"「]?账号恢复[”"」]?页面|前往[“"「]?帳戶救援[”"」]?頁面|Account recovery/i.test(
        text,
      )
    ) {
      return '无法登录：Google 无法验证此账号归您所有';
    }

    // 6) 若存在可切换到 2FA（身份验证器 / 试试其他方式）的按钮，先自动点切换，不误判阻断
    const tryOtherRe =
      /^(试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|使用其他方式|Try another way|More ways to verify|別の方法|다른 방법|otra manera|otra forma|outra forma|autre méthode|andere Option|altro metodo|другой способ|cara lain|başka bir yöntem)/i;
    const authItem = Array.from(document.querySelectorAll('[data-challengetype="6"], li, div[role="link"], div[role="button"]')).find((el) => {
      if (!isVis(el)) return false;
      if (el.getAttribute('data-challengetype') === '6') return true;
      const t = (el.innerText || '').trim();
      return t.length < 90 && /Google Authenticator|身份验证器|驗證器|verification code from/i.test(t);
    });
    if (authItem && hasTotp) {
      if (!window.__HEDRA_FF_CLICKED_TOTP_OPT__) {
        window.__HEDRA_FF_CLICKED_TOTP_OPT__ = true;
        try { authItem.click(); } catch (_) {}
      }
      return null;
    }
    const isTryOtherAllowedPath = /\\/challenge\\/(?:pk\\/|dp(?:\\/|$)|az(?:\\/|$)|qr(?:\\/|$)|selection(?:\\/|$))/i.test(path);
    const tryOtherBtn = isTryOtherAllowedPath
      ? Array.from(document.querySelectorAll('button, [role="button"], a')).find(
          (el) => isVis(el) && !el.disabled && tryOtherRe.test((el.innerText || '').trim()),
        )
      : null;
    if (tryOtherBtn && hasTotp && !window.__HEDRA_FF_CLICKED_TRY_OTHER__) {
      window.__HEDRA_FF_CLICKED_TRY_OTHER__ = true;
      try { tryOtherBtn.click(); } catch (_) {}
      return null;
    }

    // 7) 不可自动通过的验证拦截（手机设备确认 / 短信验证 / 扫码验证 / 绑手机号）
    if (/扫描.*二维码|扫.*二维码|使用.*手机.*扫描|Scan.*QR\\s*code|QR\\s*code/i.test(text) || path.includes('/challenge/qr')) {
      return '需要二维码验证：Google 登录需要手机扫描二维码';
    }
    if (path.includes('/challenge/iap')) {
      return '需要绑定手机号进行验证，无法自动登录！';
    }
    if (
      /\\/challenge\\/(?:dp|az)(?:\\/|$)/.test(path) ||
      /\\/challenge\\/ipp\\/(?:consent|verify)/.test(path) ||
      (/(?:发送|發送|傳送|已向).{0,100}(?:通知|提示)/.test(text) && /(?:手机|手機|iPhone|iPad|Android)/i.test(text)) ||
      /(?:check your phone|tap yes on your phone|sent a notification to|open the Gmail app)/i.test(text)
    ) {
      return '需要手机验证：Google 要求手机确认或短信验证，已跳过';
    }
    return null;
    `,
    6000,
  ).catch(() => null);
}

async function inspectAccountGoogleBlockers(
  accountId: number,
  ffInstanceId: string,
  opts?: { allowManualRecaptcha?: boolean; hasTotp?: boolean },
): Promise<string | null> {
  const tabs = await firefoxPoolManager.listTabsForAccount(accountId);
  for (const t of tabs) {
    if (!/(?:accounts|myaccount|gds|consent)\.google\.com/i.test(String(t.url || ''))) continue;
    const msg = await detectFirefoxGoogleBlocker(ffInstanceId, t.tabId, opts);
    if (msg) return msg;
  }
  return null;
}

async function ensureGmailLoggedInTab(
  account: Account,
  ffInstanceId: string,
  gmailTabId: number,
  callbacks: LoginCallbacks | undefined,
  isAborted: () => boolean,
): Promise<void> {
  // 武装自动登录插件（不另外弹窗，只在同容器内出现 Google 登录页时自动填写）
  await firefoxPoolManager.armLoginHelperForAccount(account.id, {
    noOpenTab: true,
    autoRedirectMuse: false,
  });

  const start = Date.now();
  let notifiedManual = false;
  let blockerReason = '';
  let blockerSince = 0;
  while (!isAborted() && Date.now() - start < 10 * 60 * 1000) {
    const tabs = await firefoxPoolManager.listTabsForAccount(account.id);
    const cur = tabs.find((t) => t.tabId === gmailTabId);
    const url = String(cur?.url || '');
    if (/^https?:\/\/mail\.google\.com\/mail\/u\/\d+/i.test(url)) {
      const ready = await execInTab<boolean>(
        ffInstanceId,
        gmailTabId,
        `return Boolean(document.querySelector('div[role="main"], input[name="q"]'));`,
      ).catch(() => false);
      if (ready) {
        if (notifiedManual) {
          renderLog(`[FirefoxTask] ${account.email} Gmail 已就绪，继续提取验证码…`, 'info');
        }
        return;
      }
    }
    if (/^https?:\/\/myaccount\.google\.com/i.test(url)) {
      await firefoxPoolManager.navigateTabInInstance(ffInstanceId, gmailTabId, GMAIL_META_SEARCH_URL, false);
    }
    if (/accounts\.google\.com/i.test(url)) {
      const hit = await detectFirefoxGoogleBlocker(ffInstanceId, gmailTabId);
      if (hit === '__WAIT_MANUAL_RECAPTCHA__') {
        blockerReason = '';
        blockerSince = 0;
        if (!notifiedManual) {
          notifiedManual = true;
          renderLog(`[FirefoxTask] ${account.email} 检测到人机验证，等待手动勾选验证…`, 'warn');
          callbacks?.onWaitingForActions?.('检测到人机验证，请在火狐窗口手动勾选验证');
        }
      } else if (hit) {
        if (blockerReason !== hit) {
          blockerReason = hit;
          blockerSince = Date.now();
        } else if (Date.now() - blockerSince >= 4500) {
          throw new Error(hit);
        }
      } else {
        blockerReason = '';
        blockerSince = 0;
      }
    }
    if (!notifiedManual && Date.now() - start > 28_000 && /accounts\.google\.com/i.test(url)) {
      notifiedManual = true;
      renderLog(`[FirefoxTask] ${account.email} 等待容器 Google 登录人工确认…`, 'warn');
      callbacks?.onWaitingForActions?.();
    }
    await sleep(1200);
  }
  if (!isAborted()) {
    throw new Error('等待 Firefox 容器 Gmail 登录超时');
  }
}

const MUSE_LOGIN_EMAIL_SELECTOR = [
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
].join(', ');

/** 仅预填邮箱到 Muse 登录输入框（穿透 Firefox XrayVision 更新 React 状态，并抑制密码自动填充弹窗），不点继续 */
export async function preFillMuseEmailInTab(ffInstanceId: string, tabId: number, email: string): Promise<boolean> {
  const safeEmail = JSON.stringify(email.replace(/[\u200B-\u200D\uFEFF]/g, '').trim());
  const safeSel = JSON.stringify(MUSE_LOGIN_EMAIL_SELECTOR);
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    const email = ${safeEmail};
    const sel = ${safeSel};
    const isVis = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
    };
    const inp = Array.from(document.querySelectorAll(sel)).find(isVis);
    if (!inp || inp.disabled) return false;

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
    try { inp.focus(); } catch (_) {}

    const prev = inp.value || '';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(inp, email);
    else inp.value = email;

    try {
      if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
        rawInp._valueTracker.setValue(prev === email ? '' : prev);
      }
    } catch (_) {}

    let dispatchedPage = false;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawInp.dispatchEvent(new rawWin.InputEvent('input', toPage({ bubbles: true, cancelable: true, composed: true, data: email, inputType: 'insertText' })));
        rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
        dispatchedPage = true;
      }
    } catch (_) {}
    if (!dispatchedPage) {
      inp.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: email, inputType: 'insertText' }));
      inp.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    }

    try {
      if (rawInp) {
        const propKey = Object.keys(rawInp).find((k) => k.startsWith('__reactProps$'));
        const reactProps = propKey ? rawInp[propKey] : null;
        if (reactProps && typeof reactProps.value === 'string' && reactProps.value.trim() !== email && typeof reactProps.onChange === 'function') {
          reactProps.onChange(toPage({ target: rawInp, currentTarget: rawInp, type: 'change' }));
        }
      }
    } catch (_) {}

    return (inp.value || '').trim() === email;
    `,
  ).catch(() => false);
}

export async function submitMuseEmailInTab(ffInstanceId: string, tabId: number, email: string): Promise<boolean> {
  const safeEmail = JSON.stringify(email.replace(/[\u200B-\u200D\uFEFF]/g, '').trim());
  const safeSel = JSON.stringify(MUSE_LOGIN_EMAIL_SELECTOR);
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    return (async () => {
      const email = ${safeEmail};
      const sel = ${safeSel};
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && el.getBoundingClientRect().width > 0;
      };

      const assertSessionAlive = () => {
        if (/你的登录会话已过期|您的登录会话已过期|登入工作階段已過期|your (?:login )?session has expired|login session.*expired/i.test(document.body?.innerText || '')) {
          throw new Error('__MUSE_SESSION_EXPIRED__');
        }
      };
      assertSessionAlive();
      if (document.documentElement.dataset.museEmailSubmitted === 'true') return true;
      const inp = Array.from(document.querySelectorAll(sel)).find(isVis);
      if (!inp || inp.disabled) return false;

      const fillEmailIntoReact = () => {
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
        try { inp.focus(); } catch (_) {}

        const prev = inp.value || '';
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(inp, email);
        else inp.value = email;

        try {
          if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
            rawInp._valueTracker.setValue(prev === email ? '' : prev);
          }
        } catch (_) {}

        let dispatchedPage = false;
        try {
          if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
            rawInp.dispatchEvent(
              new rawWin.InputEvent(
                'input',
                toPage({ bubbles: true, cancelable: true, composed: true, data: email, inputType: 'insertText' }),
              ),
            );
            rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
            dispatchedPage = true;
          }
        } catch (_) {}
        if (!dispatchedPage) {
          inp.dispatchEvent(
            new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: email, inputType: 'insertText' }),
          );
          inp.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
        }

        try {
          if (rawInp) {
            const propKey = Object.keys(rawInp).find((k) => k.startsWith('__reactProps$'));
            const reactProps = propKey ? rawInp[propKey] : null;
            if (reactProps && typeof reactProps.value === 'string' && reactProps.value.trim() !== email && typeof reactProps.onChange === 'function') {
              reactProps.onChange(toPage({ target: rawInp, currentTarget: rawInp, type: 'change' }));
            }
          }
        } catch (_) {}
      };

      const safeClick = (el) => {
        if (!el) return;
        try { el.scrollIntoView({ block: 'nearest' }); } catch (_) {}
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const rawWin = window.wrappedJSObject || window;
        const rawEl = el.wrappedJSObject || el;
        const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
        const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 };

        let firedPage = false;
        try {
          if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
            rawEl.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
            rawEl.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
            rawEl.focus?.();
            rawEl.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
            rawEl.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
            firedPage = true;
          }
        } catch (_) {}

        if (!firedPage) {
          try {
            el.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
            el.dispatchEvent(new MouseEvent('mousedown', downOpts));
            el.focus?.();
            el.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
            el.dispatchEvent(new MouseEvent('mouseup', upOpts));
          } catch (_) {}
        }

        try { (el.wrappedJSObject || el).click(); } catch (_) { el.click(); }
      };

      fillEmailIntoReact();
      // 等待 React 18 刷新受控组件状态，绝不在第 0ms 空状态抢点继续按钮
      await wait(140);

      if ((inp.value || '').trim() !== email) {
        try {
          inp.focus();
          inp.select?.();
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, email);
        } catch (_) {}
        if ((inp.value || '').trim() !== email) {
          fillEmailIntoReact();
        }
        await wait(120);
      }

      // 轮询等待 React 渲染使「继续」按钮解除 disabled 后真实点击
      for (let i = 0; i < 24; i++) {
        assertSessionAlive();
        if (inp.isConnected && (inp.value || '').trim() !== email) {
          fillEmailIntoReact();
          await wait(100);
        }
        const btn =
          Array.from(document.querySelectorAll('button[data-pel-click="login_contact_continue_click"], form button[type="submit"], button[type="submit"]')).find(isVis) ||
          Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis).find((b) => /^(继续|繼續|continue|next|下一步)$/i.test((b.innerText || '').trim()));
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          assertSessionAlive();
          document.documentElement.dataset.museEmailSubmitted = 'true';
          safeClick(btn);
          // 网络慢时只提交一次，由外层等待页面跳转；不能 280ms 后再次提交。
          return true;
        }
        await wait(150);
      }

      // 兜底：若存在 form 则尝试 requestSubmit
      const form = inp.closest('form');
      if (form && typeof form.requestSubmit === 'function') {
        try {
          assertSessionAlive();
          document.documentElement.dataset.museEmailSubmitted = 'true';
          form.requestSubmit();
          return true;
        } catch (e) {
          delete document.documentElement.dataset.museEmailSubmitted;
          throw e;
        }
      }
      return false;
    })();
    `,
  );
}

const OTP_INPUT_CANDIDATES_JS = `
const isOtpElVis = (el) => {
  if (!el || el.disabled) return false;
  const st = window.getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const collectOtpInputs = (sel) => {
  const matched = Array.from(document.querySelectorAll(sel)).filter(isOtpElVis);
  const first = matched[0];
  const looksSingleBox = first && (first.maxLength === 1 || first.getBoundingClientRect().width < 90);
  if (matched.length >= 6) return matched.slice(0, 6);
  if (matched.length === 1 && !looksSingleBox) return matched;
  const scope = first?.closest('form') || document;
  const all = Array.from(scope.querySelectorAll('input')).filter((el) => {
    if (!isOtpElVis(el)) return false;
    const t = (el.type || '').toLowerCase();
    if (t && !['text', 'tel', 'number', 'password'].includes(t)) return false;
    if (t === 'email' || el.getAttribute('inputmode') === 'email') return false;
    return true;
  });
  const narrow = all.filter((el) => el.maxLength === 1 || el.getBoundingClientRect().width < 90 || el.getAttribute('autocomplete') === 'one-time-code');
  if (narrow.length >= 6) return narrow.slice(0, 6);
  if (all.length >= 6) return all.slice(0, 6);
  if (matched.length > 0) return matched;
  return all;
};
`;

export async function fillPinInputInTab(
  ffInstanceId: string,
  tabId: number,
  inputSelector: string,
  code: string,
): Promise<boolean> {
  const safeSel = JSON.stringify(inputSelector);
  const safeCode = JSON.stringify(code.trim());
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    ${OTP_INPUT_CANDIDATES_JS}
    const sel = ${safeSel};
    const val = ${safeCode};
    const inputs = collectOtpInputs(sel);
    if (!inputs.length) return false;

    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;

    const setSingleInput = (inp, ch) => {
      const rawInp = inp.wrappedJSObject || inp;
      try { inp.focus(); } catch (_) {}
      const prev = inp.value || '';
      if (setter) setter.call(inp, ch);
      else inp.value = ch;

      try {
        if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
          rawInp._valueTracker.setValue(prev === ch ? '' : prev);
        }
      } catch (_) {}

      let dispatchedPage = false;
      try {
        if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
          rawInp.dispatchEvent(
            new rawWin.InputEvent('input', toPage({ bubbles: true, cancelable: true, composed: true, data: ch, inputType: 'insertText' })),
          );
          rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
          rawInp.dispatchEvent(new rawWin.KeyboardEvent('keyup', toPage({ key: ch.slice(-1) || '', bubbles: true, cancelable: true })));
          dispatchedPage = true;
        }
      } catch (_) {}
      if (!dispatchedPage) {
        inp.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: ch, inputType: 'insertText' }));
        inp.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
        inp.dispatchEvent(new KeyboardEvent('keyup', { key: ch.slice(-1) || '', bubbles: true, cancelable: true }));
      }

      try {
        if (rawInp) {
          const propKey = Object.keys(rawInp).find((k) => k.startsWith('__reactProps$'));
          const reactProps = propKey ? rawInp[propKey] : null;
          if (reactProps && typeof reactProps.value === 'string' && reactProps.value.trim() !== ch && typeof reactProps.onChange === 'function') {
            reactProps.onChange(toPage({ target: rawInp, currentTarget: rawInp, type: 'change' }));
          }
        }
      } catch (_) {}
    };

    if (inputs.length >= val.length && val.length >= 4) {
      for (let i = 0; i < val.length; i++) {
        setSingleInput(inputs[i], val[i]);
      }
      const allMatched = inputs.slice(0, val.length).every((el, idx) => (el.value || '').trim() === val[idx]);
      if (!allMatched) {
        try {
          inputs[0].focus();
          const dt = new DataTransfer();
          dt.setData('text/plain', val);
          inputs[0].dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        } catch (_) {}
      }
      return true;
    }

    setSingleInput(inputs[0], val);
    return true;
    `,
  );
}

async function clickMuseResendCodeInTab(ffInstanceId: string, tabId: number): Promise<boolean> {
  return execInTab<boolean>(
    ffInstanceId,
    tabId,
    `
    const isVis = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const byAttr = Array.from(document.querySelectorAll('button[data-pel-click="login_resend_code_click"], [data-pel-click="login_resend_code_click"]')).find(isVis);
    const byText = Array.from(document.querySelectorAll('button, a, [role="button"], span')).find((b) => {
      if (!isVis(b)) return false;
      const txt = (b.innerText || '').trim();
      if (!txt || txt.length > 24) return false;
      return /^(重发|重新发送|重发验证码|重發驗證碼|重发安全码|重發安全碼|resend(\\s+(security\\s+)?code)?)$/i.test(txt);
    });
    const btn = byAttr || byText;
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
    const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 0 };
    const rawBtn = btn.wrappedJSObject || btn;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawBtn.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
        rawBtn.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
        rawBtn.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
        rawBtn.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
      }
    } catch (_) {}
    try { rawBtn.click(); } catch (_) { btn.click(); }
    return true;
    `,
  ).catch(() => false);
}

export async function submitOtpAndConfirmLeaveTab(
  ffInstanceId: string,
  tabId: number,
  otp: string,
  isAborted: () => boolean,
  containerName?: string,
): Promise<void> {
  const otpSel = 'form input[autocomplete="one-time-code"], input[autocomplete="one-time-code"]';
  const fillOtpLocked = async () => {
    await withFirefoxUiLock(ffInstanceId, async () => {
      await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, containerName).catch(() => {});
      await fillPinInputInTab(ffInstanceId, tabId, otpSel, otp);
    });
  };

  await fillOtpLocked();

  const startedAt = Date.now();
  const leaveDeadline = startedAt + 18_000;
  let lastClickAt = 0;
  let clickCount = 0;

  while (!isAborted() && Date.now() < leaveDeadline) {
    await sleep(280);
    const st = await detectMuseStageInTab(ffInstanceId, tabId);
    if (st === 'session_expired') throw new Error('__MUSE_SESSION_EXPIRED__');
    if (st !== 'otp') {
      if (st === 'unknown') {
        const stillHasOtpInput = await execInTab<boolean>(
          ffInstanceId,
          tabId,
          `return Boolean(document.querySelector('input[autocomplete="one-time-code"]')) || /输入安全码并登录|輸入安全碼並登入|重发安全码|重發安全碼|enter.*security code.*log/i.test(document.body?.innerText || '');`,
        ).catch(() => false);
        if (!stillHasOtpInput) return;
      } else {
        return;
      }
    }

    const inspect = await execInTab<{ alertText: string; valueLen: number; canClickConfirm: boolean }>(
      ffInstanceId,
      tabId,
      `
      ${OTP_INPUT_CANDIDATES_JS}
      const alertEl = document.querySelector('[role="alert"], [data-sonner-toast]');
      const alertText = alertEl ? (alertEl.innerText || '').trim() : (document.body?.innerText || '');
      const inputs = collectOtpInputs(${JSON.stringify(otpSel)});
      const valueLen = inputs.length >= 6
        ? inputs.slice(0, 6).reduce((sum, el) => sum + (el.value || '').trim().length, 0)
        : (inputs[0] ? (inputs[0].value || '').trim().length : 0);
      const isBtnVis = (el) => {
        if (!el) return false;
        const cs = window.getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0 && el.getBoundingClientRect().width > 0;
      };
      const btn = Array.from(document.querySelectorAll('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]')).find(isBtnVis)
        || Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).find((b) => isBtnVis(b) && /^(确认|確認|继续|繼續|下一步|提交|confirm|continue|verify|next|submit)$/i.test((b.innerText || b.value || b.getAttribute('aria-label') || '').trim()));
      const canClickConfirm = Boolean(btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true');
      return { alertText, valueLen, canClickConfirm };
      `,
    ).catch(() => ({ alertText: '', valueLen: 6, canClickConfirm: false }));

    if (
      Date.now() - startedAt > 1200 &&
      inspect.alertText &&
      /无效|錯誤|错误|过期|過期|不正确|invalid|incorrect|expired|wrong\s*code/i.test(inspect.alertText)
    ) {
      throw new Error('验证码无效或已过期');
    }

    if (inspect.valueLen < 6) {
      await fillOtpLocked();
      continue;
    }

    if (inspect.canClickConfirm && clickCount < 3 && Date.now() - lastClickAt >= 2200) {
      lastClickAt = Date.now();
      clickCount += 1;
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, containerName).catch(() => {});
        await execInTab<boolean>(
          ffInstanceId,
          tabId,
          `
          const isBtnVis = (el) => {
            if (!el) return false;
            const cs = window.getComputedStyle(el);
            return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0 && el.getBoundingClientRect().width > 0;
          };
          const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
          const rawWin = window.wrappedJSObject || window;
          const btn = Array.from(document.querySelectorAll('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]')).find(isBtnVis)
            || Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).find((b) => isBtnVis(b) && /^(确认|確認|继续|繼續|下一步|提交|confirm|continue|verify|next|submit)$/i.test((b.innerText || b.value || b.getAttribute('aria-label') || '').trim()));
          if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
          const r = btn.getBoundingClientRect();
          const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
          const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 0 };
          const rawBtn = btn.wrappedJSObject || btn;
          let firedPage = false;
          try {
            if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
              rawBtn.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
              rawBtn.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
              rawBtn.focus?.();
              rawBtn.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
              rawBtn.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
              firedPage = true;
            }
          } catch (_) {}
          if (!firedPage) {
            try {
              btn.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
              btn.dispatchEvent(new MouseEvent('mousedown', downOpts));
              btn.focus?.();
              btn.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
              btn.dispatchEvent(new MouseEvent('mouseup', upOpts));
            } catch (_) {}
          }
          try { rawBtn.click(); } catch (_) { btn.click(); }
          return true;
          `,
        ).catch(() => false);
      });
    }
  }

  const finalSt = await detectMuseStageInTab(ffInstanceId, tabId);
  if (finalSt === 'otp') {
    throw new Error('提交验证码后仍停留在验证码页');
  }
}

async function pollGmailMetaOtpInTab(
  account: Account,
  ffInstanceId: string,
  gmailTabId: number,
  museTabId: number,
  baselineIds: Set<string>,
  baselineCodes: Set<string>,
  isAborted: () => boolean,
): Promise<string> {
  const startedAt = Date.now();
  const deadline = startedAt + 95_000;
  let round = 0;
  let resent = false;

  const altA = GMAIL_META_SEARCH_QUERY;
  const altB = 'in:anywhere newer_than:1d (from:meta OR from:facebookmail OR from:muse)';

  while (!isAborted() && Date.now() < deadline) {
    round += 1;
    const q = round % 2 === 1 ? altA : altB;
    const url = `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(q)}`;
    await firefoxPoolManager.navigateTabInInstance(ffInstanceId, gmailTabId, url, false);
    await sleep(2400);

    const clicked = await execInTab<boolean>(
      ffInstanceId,
      gmailTabId,
      `
      const rows = Array.from(document.querySelectorAll('div[role="main"] tr.zA')).filter((el) => el.offsetParent !== null);
      if (!rows.length) return false;
      rows[0].click();
      return true;
      `,
    ).catch(() => false);

    if (clicked) {
      await sleep(1600);
      await execInTab(
        ffInstanceId,
        gmailTabId,
        `
        const collapsed = Array.from(document.querySelectorAll('div[role="listitem"][aria-expanded="false"], div.kv')).filter((el) => el.offsetParent !== null);
        if (collapsed.length > 0) collapsed[collapsed.length - 1].click();
        `,
      ).catch(() => {});
      await sleep(900);

      const seenJson = JSON.stringify(Array.from(baselineIds));
      const extracted = await execInTab<{ isOld: boolean; msgId?: string; code?: string } | null>(
        ffInstanceId,
        gmailTabId,
        `
        const seen = new Set(${seenJson});
        const bodies = Array.from(document.querySelectorAll('div.a3s')).filter((el) => el.offsetParent !== null && (el.innerText || '').trim().length > 0);
        if (!bodies.length) return null;
        for (let i = bodies.length - 1; i >= 0; i--) {
          const b = bodies[i];
          const wrap = b.closest('[data-message-id], [data-legacy-message-id]');
          const msgId = wrap ? (wrap.getAttribute('data-message-id') || wrap.getAttribute('data-legacy-message-id') || '') : '';
          if (msgId && seen.has(msgId)) continue;
          const text = b.innerText || '';
          const mStandalone = text.match(/^\\s*(\\d{6})\\s*$/m);
          if (mStandalone) return { isOld: false, msgId, code: mStandalone[1] };
          const allSix = text.match(/\\b(\\d{6})\\b/g) || [];
          if (allSix.length > 0) return { isOld: false, msgId, code: allSix[0] };
        }
        return { isOld: true };
        `,
      ).catch(() => null);

      if (extracted && !extracted.isOld && extracted.code) {
        if (extracted.msgId || !baselineCodes.has(extracted.code)) {
          return extracted.code;
        }
      }
    }

    if (!resent && Date.now() - startedAt > 45_000) {
      resent = true;
      await execInTab(
        ffInstanceId,
        museTabId,
        `
        const btn = document.querySelector('button[data-pel-click="login_resend_code_click"]');
        if (btn && !btn.disabled) btn.click();
        `,
      ).catch(() => {});
    }
    await sleep(1400);
  }

  throw new Error('等待 Gmail 中的 Meta 6 位验证码超时，请手动查看邮箱并填写');
}

export interface FinishPostOtpOptions {
  skipStuckDisclosure?: boolean;
  email?: string;
  containerName?: string;
  pollSecondOtp?: () => Promise<string>;
  onAuthConfirmed?: () => void;
  /** 页面阶段变化时回调（用于界面显示真实所在页面） */
  onStage?: (stage: MuseStage) => void;
  /** 疑似卡住时回调（用于保存快照排查） */
  onStuck?: (reason: string) => Promise<void> | void;
}

export const MUSE_STAGE_LABELS: Record<MuseStage, string> = {
  session_expired: '登录会话过期（需刷新）',
  chat: '已进入 Muse 主界面',
  age_verify: '触发年龄验证（失败）',
  disclosure: '协议须知页',
  birthday: '姓名生日页',
  otp: '验证码页',
  email: '邮箱输入页',
  saved_login: '二次登录卡片',
  muse_landing: 'Muse 首页(未登录)',
  platform_home: 'platform 后台页',
  checkpoint: 'Meta 风控检查点',
  unknown: '页面加载中/未识别',
};

/** 采集标签页现场（URL、标题、阶段、页面文字、可见按钮/输入框），用于卡住排查 */
export async function collectTabDiagnostics(ffInstanceId: string, tabId: number): Promise<any> {
  const stage = await detectMuseStageInTab(ffInstanceId, tabId).catch(() => 'unknown');
  const dom = await execInTab<any>(
    ffInstanceId,
    tabId,
    `
    const isVis = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const desc = (el) => ({
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.value || '').trim().slice(0, 60),
      type: el.getAttribute('type') || '',
      role: el.getAttribute('role') || '',
      pel: el.getAttribute('data-pel-click') || el.getAttribute('data-pel-impression') || '',
      ac: el.getAttribute('autocomplete') || '',
      disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      expanded: el.getAttribute('aria-expanded') || '',
    });
    const alerts = Array.from(document.querySelectorAll('[role="alert"], [data-sonner-toast]')).map((e) => (e.innerText || '').trim()).filter(Boolean);
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      hidden: document.hidden,
      visibility: document.visibilityState,
      hasFocus: document.hasFocus(),
      viewport: [window.innerWidth, window.innerHeight],
      alerts,
      openListbox: Array.from(document.querySelectorAll('[role="listbox"]')).filter(isVis).length,
      controls: Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"], input, select, textarea')).filter(isVis).slice(0, 40).map(desc),
      text: (document.body?.innerText || '').trim().slice(0, 3000),
    };
    `,
    15_000,
  ).catch((e: any) => ({ error: String(e?.message || e) }));
  return { stage, ...dom };
}

export async function finishPostOtpStepsInTab(
  ffInstanceId: string,
  tabId: number,
  isAborted: () => boolean,
  opts?: FinishPostOtpOptions,
): Promise<{ status: 'chat' | 'deferred_disclosure' }> {
  const deadline = Date.now() + 180_000;
  let lastReportedStage: MuseStage | '' = '';
  let profileFailCount = 0;
  let profileStepCount = 0;
  let profileDoneAt = 0;
  let jumpedToActivation = false;
  let platformHomeSeenSince = 0;
  let platformUnknownSince = 0;
  let museUnknownSince = 0;
  let reloadedMuseUnknownOnce = false;
  let savedLoginClicks = 0;
  let museEmailSubmits = 0;
  let secondOtpCount = 0;
  let disclosureCount = 0;
  let disclosureAttempts = 0;
  let reloadedDisclosureOnce = false;
  let authConfirmed = false;

  const notifyAuthConfirmed = () => {
    if (!authConfirmed) {
      authConfirmed = true;
      opts?.onAuthConfirmed?.();
    }
  };

  const firstNames = ['Alex', 'Ryan', 'Lucas', 'Ethan', 'Noah', 'Liam', 'Mason', 'Logan', 'Chloe', 'Emma', 'Olivia', 'Sophia', 'Mia', 'Ava', 'Harper', 'Evelyn'];
  const lastNames = ['Miller', 'Davis', 'Wilson', 'Taylor', 'Clark', 'Hall', 'Young', 'Walker', 'Scott', 'Green', 'Baker', 'Adams', 'Nelson', 'Carter', 'Mitchell', 'Turner'];

  while (!isAborted() && Date.now() < deadline) {
    const stage = await detectMuseStageInTab(ffInstanceId, tabId);
    if (stage === 'session_expired') throw new Error('__MUSE_SESSION_EXPIRED__');
    if (stage !== lastReportedStage) {
      lastReportedStage = stage;
      try { opts?.onStage?.(stage); } catch (_) {}
    }
    if (stage === 'chat') {
      notifyAuthConfirmed();
      return { status: 'chat' };
    }
    if (stage === 'checkpoint') {
      opts?.onAuthConfirmed?.();
      throw new Error('触发 Meta 风控检查点 (auth.meta.com/checkpoints)');
    }
    if (stage === 'age_verify') {
      throw new Error('Muse 注册失败：触发年龄验证（需身份证/信用卡/绑定 FB）');
    }

    if (stage === 'platform_home') {
      if (!platformHomeSeenSince) platformHomeSeenSince = Date.now();
    } else {
      platformHomeSeenSince = 0;
    }

    const canJumpPlatformHome =
      stage === 'platform_home' &&
      ((profileStepCount > 0 && platformHomeSeenSince > 0 && Date.now() - platformHomeSeenSince >= 300) ||
        (platformHomeSeenSince > 0 && Date.now() - platformHomeSeenSince >= 2200));

    let canJumpAfterProfileUnknown = false;
    if (!jumpedToActivation && stage === 'unknown') {
      if (!platformUnknownSince) platformUnknownSince = Date.now();
      const waitMs = profileStepCount > 0 ? 3000 : 4500;
      if (Date.now() - platformUnknownSince >= waitMs) {
        const tabState = await execInTab<{ host: string; busy: boolean; hasInput: boolean }>(
          ffInstanceId,
          tabId,
          `return {
            host: location.hostname || '',
            busy: Boolean(document.querySelector('[aria-busy="true"]')),
            hasInput: Array.from(document.querySelectorAll('input')).some((el) => el.getBoundingClientRect().width > 0),
          };`,
        ).catch(() => ({ host: '', busy: false, hasInput: false }));
        if (tabState.host === 'muse.ai' || tabState.host === 'www.muse.ai') {
          jumpedToActivation = true;
        } else if (tabState.host === 'platform.muse.ai' && !tabState.busy && !tabState.hasInput) {
          canJumpAfterProfileUnknown = true;
        }
      }
    } else {
      platformUnknownSince = 0;
    }

    if (!jumpedToActivation && (canJumpPlatformHome || canJumpAfterProfileUnknown)) {
      jumpedToActivation = true;
      platformUnknownSince = 0;
      museUnknownSince = 0;
      await firefoxPoolManager.navigateTabInInstance(ffInstanceId, tabId, MUSE_ACTIVATION_SETUP_URL, true);
      await sleep(700);
      continue;
    }

    if (stage === 'birthday') {
      museUnknownSince = 0;
      if (profileStepCount >= 6) {
        throw new Error('姓名生日表单多次提交未通过');
      }

      const targetYear = new Date().getFullYear() - randomInt(24, 46);
      const targetMonthIdx = randomInt(0, 11);
      const targetDay = randomInt(1, 28);
      const randFirst = firstNames[randomInt(0, firstNames.length - 1)];
      const randLast = lastNames[randomInt(0, lastNames.length - 1)];

      const submittedProfile = await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
        return execInTab<boolean>(
          ffInstanceId,
          tabId,
          `
          return (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const isVis = (el) => {
              if (!el || el.disabled) return false;
              const st = window.getComputedStyle(el);
              return st.display !== 'none' && st.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
            };
            const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
            const rawWin = window.wrappedJSObject || window;
            const realClick = (el) => {
              if (!el) return;
              try { el.scrollIntoView({ block: 'nearest' }); } catch (_) {}
              const r = el.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
              const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 };
              const rawEl = el.wrappedJSObject || el;
              let firedPage = false;
              try {
                if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                  rawEl.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
                  rawEl.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
                  rawEl.focus?.();
                  rawEl.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
                  rawEl.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
                  firedPage = true;
                }
              } catch (_) {}
              if (!firedPage) {
                try {
                  el.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
                  el.dispatchEvent(new MouseEvent('mousedown', downOpts));
                  el.focus?.();
                  el.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
                  el.dispatchEvent(new MouseEvent('mouseup', upOpts));
                } catch (_) {}
              }
              try { rawEl.click(); } catch (_) { el.click(); }
            };
            const getOpenListbox = () => {
              const boxes = Array.from(document.querySelectorAll('[role="listbox"]'));
              return boxes.find((el) => {
                if (el.getAttribute('data-state') === 'closed') return false;
                const st = window.getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
                const r = el.getBoundingClientRect();
                return r.width > 20 && r.height > 10 && el.querySelectorAll('[role="option"]').length > 0;
              }) || null;
            };
            const closeAnyListbox = async () => {
              if (!getOpenListbox()) return;
              const active = document.activeElement || document.body;
              const kd = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
              try {
                if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                  (active.wrappedJSObject || active).dispatchEvent(new rawWin.KeyboardEvent('keydown', toPage(kd)));
                  (active.wrappedJSObject || active).dispatchEvent(new rawWin.KeyboardEvent('keyup', toPage(kd)));
                } else {
                  active.dispatchEvent(new KeyboardEvent('keydown', kd));
                  active.dispatchEvent(new KeyboardEvent('keyup', kd));
                }
              } catch (_) {}
              for (let c = 0; c < 10; c++) {
                if (!getOpenListbox()) break;
                await wait(45);
              }
            };
            const selectOptionEl = async (optEl) => {
              if (!optEl) return;
              try { optEl.scrollIntoView({ block: 'nearest' }); } catch (_) {}
              await wait(140);
              const r = optEl.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const mvOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
              const rawOpt = optEl.wrappedJSObject || optEl;
              try {
                if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                  rawOpt.dispatchEvent(new rawWin.PointerEvent('pointermove', toPage({ ...mvOpts, pointerType: 'mouse', isPrimary: true })));
                  rawOpt.dispatchEvent(new rawWin.MouseEvent('mousemove', toPage(mvOpts)));
                } else {
                  optEl.dispatchEvent(new PointerEvent('pointermove', { ...mvOpts, pointerType: 'mouse', isPrimary: true }));
                  optEl.dispatchEvent(new MouseEvent('mousemove', mvOpts));
                }
              } catch (_) {}
              await wait(35);
              realClick(optEl);
              for (let c = 0; c < 12; c++) {
                await wait(45);
                if (!getOpenListbox()) break;
              }
            };
            const openTriggerListbox = async (tr) => {
              await closeAnyListbox();
              try { tr.scrollIntoView({ block: 'nearest' }); } catch (_) {}
              await wait(60);
              realClick(tr);
              for (let w = 0; w < 24; w++) {
                const lb = getOpenListbox();
                if (lb) return lb;
                await wait(50);
              }
              try {
                const rawTr = tr.wrappedJSObject || tr;
                rawTr.focus?.();
                const kd = { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, cancelable: true };
                if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                  rawTr.dispatchEvent(new rawWin.KeyboardEvent('keydown', toPage(kd)));
                } else {
                  tr.dispatchEvent(new KeyboardEvent('keydown', kd));
                }
              } catch (_) {}
              for (let w = 0; w < 16; w++) {
                const lb = getOpenListbox();
                if (lb) return lb;
                await wait(50);
              }
              return null;
            };
            const setReactInput = (inp, val) => {
              if (!inp) return;
              const rawInp = inp.wrappedJSObject || inp;
              try { inp.focus(); } catch (_) {}
              const prev = inp.value || '';
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
              if (setter) setter.call(inp, val); else inp.value = val;
              try {
                if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
                  rawInp._valueTracker.setValue(prev === val ? '' : prev);
                }
              } catch (_) {}
              let dispatchedPage = false;
              try {
                if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                  rawInp.dispatchEvent(new rawWin.InputEvent('input', toPage({ bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' })));
                  rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
                  dispatchedPage = true;
                }
              } catch (_) {}
              if (!dispatchedPage) {
                inp.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' }));
                inp.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
              }
            };

            // 1) 若存在「名 / 姓」输入框则填入随机英文姓名
            const nameInputs = Array.from(
              document.querySelectorAll('form input[type="text"], form input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([autocomplete="one-time-code"])')
            ).filter(isVis);
            if (nameInputs.length >= 2) {
              if (!(nameInputs[0].value || '').trim()) setReactInput(nameInputs[0], '${randFirst}');
              if (!(nameInputs[1].value || '').trim()) setReactInput(nameInputs[1], '${randLast}');
            } else if (nameInputs.length === 1) {
              if (!(nameInputs[0].value || '').trim()) setReactInput(nameInputs[0], '${randFirst} ${randLast}');
            }

            // 2) 若存在生日下拉框则快速依次选择年、月、日
            const triggers = Array.from(
              document.querySelectorAll('fieldset[data-pel-impression="login_birthday_impression"] [role="combobox"], form [role="combobox"]')
            );
            for (let i = 0; i < Math.min(3, triggers.length); i++) {
              const tr = triggers[i];
              if (!tr) continue;
              if (tr.tagName === 'SELECT') {
                const opts = Array.from(tr.options);
                if (opts.length > 50) {
                  const hit = opts.find((o) => o.text.trim() === '${targetYear}' || o.value === '${targetYear}') || opts[28];
                  if (hit) { tr.value = hit.value; tr.dispatchEvent(new Event('change', { bubbles: true })); }
                } else if (opts.length === 12) {
                  tr.selectedIndex = ${targetMonthIdx};
                  tr.dispatchEvent(new Event('change', { bubbles: true }));
                } else if (opts.length >= 28) {
                  const hit = opts.find((o) => o.text.trim() === '${targetDay}') || opts[${targetDay - 1}];
                  if (hit) { tr.value = hit.value; tr.dispatchEvent(new Event('change', { bubbles: true })); }
                }
                continue;
              }

              const lb = await openTriggerListbox(tr);
              if (!lb) continue;
              const opts = Array.from(lb.querySelectorAll('[role="option"]'));
              const cnt = opts.length;
              let target = null;
              if (cnt > 50) {
                target = opts.find((o) => (o.innerText || '').trim() === '${targetYear}') || opts.find((o) => (o.innerText || '').includes('${targetYear}')) || opts[Math.min(cnt - 1, 28)];
              } else if (cnt === 12) {
                target = opts[${targetMonthIdx}];
              } else if (cnt >= 28 && cnt <= 31) {
                target = opts.find((o) => (o.innerText || '').trim() === '${targetDay}') || opts[${targetDay - 1}];
              }
              if (target) {
                await selectOptionEl(target);
              }
              if (cnt > 50) {
                const curY = new Date().getFullYear();
                const selY = ((tr.innerText || '').match(/\\b(19\\d{2}|20\\d{2})\\b/) || [])[1];
                const age = selY ? curY - Number(selY) : 0;
                if (age < 20 || age > 60) {
                  const lb2 = await openTriggerListbox(tr);
                  if (lb2) {
                    const opts2 = Array.from(lb2.querySelectorAll('[role="option"]'));
                    const target2 = opts2.find((o) => (o.innerText || '').trim() === '${targetYear}') || opts2.find((o) => (o.innerText || '').includes('${targetYear}')) || opts2[Math.min(opts2.length - 1, 28)];
                    if (target2) await selectOptionEl(target2);
                  }
                }
              }
            }

            await closeAnyListbox();

            // 3) 校验年份严格 >= 20 岁（绝不误提交默认当年年份）
            const curYear = new Date().getFullYear();
            const texts = triggers.map((t) => (t.tagName === 'SELECT' ? t.options[t.selectedIndex]?.text : t.innerText) || '');
            const m = texts.join(' ').match(/\\b(19\\d{2}|20\\d{2})\\b/);
            if (m && curYear - Number(m[1]) < 20) {
              return false;
            }

            // 4) 等待 Loading terms… 结束、确认按钮可点击后立即触发
            for (let k = 0; k < 75; k++) {
              const btn = document.querySelector('button[data-pel-click="login_birthday_continue_click"], form button[type="submit"]')
                || Array.from(document.querySelectorAll('button')).find((b) => /^(确认|確認|继续|繼續|confirm|continue|next)$/i.test((b.innerText || '').trim()));
              if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
                realClick(btn);
                return true;
              }
              await wait(160);
            }
            return false;
          })();
          `,
          30_000,
        ).catch(() => false);
      });

      if (submittedProfile) {
        profileStepCount += 1;
        profileDoneAt = Date.now();
        const leaveEnd = Date.now() + 4500;
        let leftBirthday = false;
        while (!isAborted() && Date.now() < leaveEnd) {
          await sleep(280);
          const nextSt = await detectMuseStageInTab(ffInstanceId, tabId);
          if (nextSt !== 'birthday') {
            leftBirthday = true;
            break;
          }
        }
        if (!leftBirthday) {
          profileFailCount += 1;
          if (profileFailCount === 1 || profileFailCount === 3) {
            await Promise.resolve(opts?.onStuck?.(`生日已点确认但未离开生日页#${profileFailCount}`)).catch(() => {});
          }
        }
      } else {
        profileStepCount += 1;
        profileFailCount += 1;
        if (profileFailCount === 1 || profileFailCount === 3) {
          await Promise.resolve(opts?.onStuck?.(`生日表单未能提交#${profileFailCount}`)).catch(() => {});
        }
        await sleep(400);
      }
      continue;
    }

    if (stage === 'muse_landing') {
      museUnknownSince = 0;
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
        await clickMuseLandingInTab(ffInstanceId, tabId);
      });
      await sleep(1200);
      continue;
    }

    if (stage === 'saved_login') {
      museUnknownSince = 0;
      if (savedLoginClicks >= 4) {
        throw new Error('Muse 二次登录卡片点击后未响应');
      }
      savedLoginClicks += 1;
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
        await clickSavedLoginInTab(ffInstanceId, tabId);
      });

      const leaveSavedEnd = Date.now() + 6_000;
      while (!isAborted() && Date.now() < leaveSavedEnd) {
        await sleep(300);
        const nextSt = await detectMuseStageInTab(ffInstanceId, tabId);
        if (nextSt !== 'saved_login') break;
      }
      continue;
    }

    if (stage === 'email') {
      museUnknownSince = 0;
      if (opts?.email && museEmailSubmits < 3) {
        museEmailSubmits += 1;
        await withFirefoxUiLock(ffInstanceId, async () => {
          await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
          await submitMuseEmailInTab(ffInstanceId, tabId, opts.email!).catch(() => false);
        });
        const leaveEmailEnd = Date.now() + 8_000;
        while (!isAborted() && Date.now() < leaveEmailEnd) {
          await sleep(300);
          const nextSt = await detectMuseStageInTab(ffInstanceId, tabId);
          if (nextSt !== 'email') break;
        }
        continue;
      }
      throw new Error('进入 Muse 时退回邮箱输入页，请人工接力');
    }

    if (stage === 'otp') {
      museUnknownSince = 0;
      if (opts?.pollSecondOtp && secondOtpCount < 2) {
        secondOtpCount += 1;
        const otp2 = await opts.pollSecondOtp();
        await submitOtpAndConfirmLeaveTab(ffInstanceId, tabId, otp2, isAborted, opts?.containerName);
        continue;
      }
      throw new Error('进入 Muse 时需要二次邮箱验证码，请人工接力');
    }

    if (stage === 'disclosure') {
      museUnknownSince = 0;
      notifyAuthConfirmed();
      if (disclosureAttempts >= 4 && opts?.skipStuckDisclosure) {
        return { status: 'deferred_disclosure' };
      }
      disclosureAttempts += 1;
      if (disclosureCount < 5) {
        const discRes = await withFirefoxUiLock(ffInstanceId, async () => {
          await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
          return execInTab<{ clicked: boolean; hasErr: boolean }>(
            ffInstanceId,
            tabId,
            `
            window.scrollTo({ top: document.body.scrollHeight });
            const bodyTxt = document.body?.innerText || '';
            const alertEl = document.querySelector('[role="alert"], [data-sonner-toast]');
            const hasErr = Boolean(
              (alertEl && (alertEl.innerText || '').trim()) ||
              /出错|錯誤|失败|失敗|稍后再试|something went wrong|failed|try again/i.test(bodyTxt)
            );
            const isVis = (el) => {
              if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
              const st = window.getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              if (r.width < 48 || r.height < 24) return false;
              const aria = (el.getAttribute('aria-label') || '').trim();
              const label = aria + ' ' + (el.innerText || '').trim();
              if (/^(设置|設定|settings|关闭|關閉|close|返回|back)$/i.test(aria)) return false;
              if (/facebook|instagram|身份证|身分證|信用卡|credit\\s*card|upload.*id|上传|上傳|等候名单|waitlist/i.test(label)) return false;
              return true;
            };
            const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis);
            const byAttr = btns.find((el) => {
              const cls = el.className || '';
              const pel = el.getAttribute('data-pel-click') || '';
              return pel.includes('disclosure') || cls.includes('bg-hatch-primary-action-background') || cls.includes('bg-fill-blue') || cls.includes('bg-hatch-accent');
            });
            const ctaRe = /^(开始|開始|开始使用|開始使用|继续|繼續|同意并继续|get started|start|continue|next|agree|agree and continue|got it)$/i;
            const byText = btns.find((el) => ctaRe.test((el.innerText || '').trim()));
            const target = byAttr || byText || btns.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
            if (!target) return { clicked: false, hasErr };
            target.scrollIntoView({ block: 'center' });
            const r = target.getBoundingClientRect();
            const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
            const rawWin = window.wrappedJSObject || window;
            const downOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
            const upOpts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 0 };
            const rawTarget = target.wrappedJSObject || target;
            let firedPage = false;
            try {
              if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
                rawTarget.dispatchEvent(new rawWin.PointerEvent('pointerdown', toPage({ ...downOpts, pointerType: 'mouse', isPrimary: true })));
                rawTarget.dispatchEvent(new rawWin.MouseEvent('mousedown', toPage(downOpts)));
                rawTarget.dispatchEvent(new rawWin.PointerEvent('pointerup', toPage({ ...upOpts, pointerType: 'mouse', isPrimary: true })));
                rawTarget.dispatchEvent(new rawWin.MouseEvent('mouseup', toPage(upOpts)));
                firedPage = true;
              }
            } catch (_) {}
            if (!firedPage) {
              try {
                target.dispatchEvent(new PointerEvent('pointerdown', { ...downOpts, pointerType: 'mouse', isPrimary: true }));
                target.dispatchEvent(new MouseEvent('mousedown', downOpts));
                target.dispatchEvent(new PointerEvent('pointerup', { ...upOpts, pointerType: 'mouse', isPrimary: true }));
                target.dispatchEvent(new MouseEvent('mouseup', upOpts));
              } catch (_) {}
            }
            try { rawTarget.click(); } catch (_) { target.click(); }
            return { clicked: true, hasErr };
            `,
          ).catch(() => ({ clicked: false, hasErr: false }));
        });

        if (discRes.clicked) {
          disclosureCount += 1;
          await sleep(1100);
          const afterSt = await detectMuseStageInTab(ffInstanceId, tabId);
          if (afterSt === 'chat') return { status: 'chat' };
          if ((discRes.hasErr || disclosureCount === 2) && !reloadedDisclosureOnce) {
            reloadedDisclosureOnce = true;
            await firefoxPoolManager.navigateTabInInstance(ffInstanceId, tabId, MUSE_ACTIVATION_SETUP_URL, false).catch(() => {});
            await sleep(1300);
          }
          continue;
        }
      }
    }

    if (stage === 'unknown' && jumpedToActivation) {
      if (!museUnknownSince) museUnknownSince = Date.now();
      if (!reloadedMuseUnknownOnce && Date.now() - museUnknownSince >= 9_000) {
        reloadedMuseUnknownOnce = true;
        await withFirefoxUiLock(ffInstanceId, async () => {
          await firefoxPoolManager.pulseTabInInstance(ffInstanceId, tabId, opts?.containerName).catch(() => {});
        });
        await firefoxPoolManager.navigateTabInInstance(ffInstanceId, tabId, MUSE_ACTIVATION_SETUP_URL, true).catch(() => {});
        await sleep(1200);
        continue;
      }
    } else {
      museUnknownSince = 0;
    }

    await sleep(350);
  }

  if (!isAborted()) {
    await Promise.resolve(opts?.onStuck?.(`激活超时180秒(最后停在:${lastReportedStage || 'unknown'})`)).catch(() => {});
  }
  throw new Error('进入 Muse 主界面超时，请检查该火狐容器窗口');
}

const FIREFOX_GOOGLE_LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?hl=zh-CN&continue=https%3A%2F%2Fmyaccount.google.com%2Fpersonal-info';
const FIREFOX_GOOGLE_CHECK_URL = 'https://myaccount.google.com/personal-info?hl=zh-CN';

async function runGmailTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  isAborted: () => boolean,
  onOpenedTab?: (ffInstanceId: string, tabId?: number) => void,
) {
  if (!firefoxPoolManager.getBinding(account.id)) {
    await firefoxPoolManager.assignAccounts([{ accountId: account.id, email: account.email }]);
  }
  const openRes = await firefoxPoolManager.armLoginHelperForAccount(account.id, {
    url: FIREFOX_GOOGLE_LOGIN_URL,
    active: true,
    focusWindow: false,
    autoRedirectMuse: false,
    reuseOnlySameHost: true,
  });
  if (!openRes.ok || !openRes.ffInstanceId) {
    throw new Error(openRes.error || '打开 Firefox Google 登录容器失败');
  }
  onOpenedTab?.(openRes.ffInstanceId, openRes.tabId);

  const settings = await db.Settings.getSettings().catch(() => null);
  const blockerOpts = {
    allowManualRecaptcha: Boolean((settings as any)?.allowManualGoogleRecaptcha),
    hasTotp: Boolean(String(account.twoFactorCode || '').trim()),
  };

  const startedAt = Date.now();
  const deadline = startedAt + 10 * 60 * 1000;
  let notifiedWait = false;
  let blockerReason = '';
  let blockerSince = 0;
  while (!isAborted() && Date.now() < deadline) {
    if (await isGoogleLoggedInByTabs(account.id)) {
      firefoxPoolManager.setAccountGoogleLoginCheck(account.id, 'logged_in');
      renderLog(`[FirefoxTask] ${account.email} Firefox 容器 Google 邮箱登录完成`, 'success');
      await callbacks?.onSuccess?.('火狐邮箱已登录');
      return;
    }
    const hit = await inspectAccountGoogleBlockers(account.id, openRes.ffInstanceId, blockerOpts);
    if (hit === '__WAIT_MANUAL_RECAPTCHA__') {
      blockerReason = '';
      blockerSince = 0;
      if (!notifiedWait) {
        notifiedWait = true;
        renderLog(`[FirefoxTask] ${account.email} 检测到人机验证，已置前窗口等待手动勾选验证…`, 'warn');
        callbacks?.onWaitingForActions?.('检测到人机验证，请在火狐窗口手动勾选验证');
        await firefoxPoolManager.focusSpecificTab(openRes.ffInstanceId, openRes.tabId).catch(() => {});
      }
    } else if (hit) {
      if (blockerReason !== hit) {
        blockerReason = hit;
        blockerSince = Date.now();
      } else if (Date.now() - blockerSince >= 2500) {
        firefoxPoolManager.setAccountGoogleLoginCheck(account.id, 'login_required');
        throw new Error(hit);
      }
    } else {
      blockerReason = '';
      blockerSince = 0;
    }
    if (!notifiedWait && Date.now() - startedAt > 28_000) {
      notifiedWait = true;
      renderLog(`[FirefoxTask] ${account.email} 等待在 Firefox 容器中完成 Google 验证…`, 'warn');
      callbacks?.onWaitingForActions?.('等待在 Firefox 容器中完成 Google 验证');
    }
    await sleep(1200);
  }
  if (!isAborted()) {
    firefoxPoolManager.setAccountGoogleLoginCheck(account.id, 'login_required');
    throw new Error('Firefox 容器 Google 登录超时');
  }
}

async function ensureMuseChatInContainer(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  isAborted: () => boolean,
): Promise<{ ffInstanceId: string; tabId: number }> {
  const openRes = await firefoxPoolManager.openAccountTab(account.id, 'https://muse.ai/', true, false);
  if (!openRes.ok || !openRes.ffInstanceId || !openRes.tabId) {
    throw new Error(openRes.error || '打开 Firefox 容器 Muse 标签失败');
  }
  const ffInstanceId = openRes.ffInstanceId;
  const tabId = openRes.tabId;

  const deadline = Date.now() + 10 * 60 * 1000;
  let notified = false;
  while (!isAborted() && Date.now() < deadline) {
    const stage = await detectMuseStageInTab(ffInstanceId, tabId);
    if (stage === 'chat') {
      if (notified) {
        renderLog(`[FirefoxTask] ${account.email} 已检测到进入 Muse 主界面，继续执行…`, 'info');
      }
      return { ffInstanceId, tabId };
    }
    if (!notified && Date.now() - (deadline - 10 * 60 * 1000) > 10_000) {
      notified = true;
      renderLog(`[FirefoxTask] ${account.email} 当前 Firefox 容器尚未登录 Muse，请先完成注册或登录`, 'warn');
      callbacks?.onWaitingForActions?.();
    }
    await sleep(1200);
  }
  throw new Error('等待 Muse 主界面超时');
}

async function runMuseSignupTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const openRes = await firefoxPoolManager.openAccountTab(account.id, MUSE_PLATFORM_SIGNUP_URL, true, false);
  if (!openRes.ok || !openRes.ffInstanceId || !openRes.tabId) {
    throw new Error(openRes.error || '打开 Firefox 容器失败');
  }
  const ffInstanceId = openRes.ffInstanceId;
  const museTabId = openRes.tabId;
  await sleep(2200);

  let stage: Awaited<ReturnType<typeof detectMuseStageInTab>> = 'unknown';
  const stageDeadline = Date.now() + 20_000;
  while (!isAborted() && Date.now() < stageDeadline) {
    stage = await detectMuseStageInTab(ffInstanceId, museTabId);
    if (stage !== 'unknown') break;
    await sleep(800);
  }

  if (stage === 'chat') {
    renderLog(`[FirefoxTask] ${account.email} Muse 已处于登录状态 (Firefox 容器)`, 'success');
    callbacks?.onSuccess?.();
    return;
  }

  if (stage === 'email' || stage === 'otp') {
    const gmailTabRes = await firefoxPoolManager.openSecondTabInContainer(account.id, GMAIL_META_SEARCH_URL, {
      active: false,
      focusWindow: false,
      reuseOnlySameHost: true,
    });
    if (!gmailTabRes.ok || !gmailTabRes.tabId) {
      throw new Error(gmailTabRes.error || '在同容器打开 Gmail 失败');
    }
    const gmailTabId = gmailTabRes.tabId;

    try {
      await ensureGmailLoggedInTab(account, ffInstanceId, gmailTabId, callbacks, isAborted);

      // 采集已有验证码基线
      const snap = await execInTab<{ msgIds: string[]; codes: string[] }>(
        ffInstanceId,
        gmailTabId,
        `
        const msgIds = [];
        const codes = [];
        document.querySelectorAll('[data-message-id], [data-legacy-message-id]').forEach((el) => {
          const id = el.getAttribute('data-message-id') || el.getAttribute('data-legacy-message-id');
          if (id) msgIds.push(id);
        });
        document.querySelectorAll('div.a3s').forEach((el) => {
          const m = (el.innerText || '').match(/\\b\\d{6}\\b/g);
          if (m) codes.push(...m);
        });
        return { msgIds, codes };
        `,
      ).catch(() => ({ msgIds: [], codes: [] }));
      const baselineIds = new Set<string>(snap?.msgIds || []);
      const baselineCodes = new Set<string>(snap?.codes || []);

      if ((await detectMuseStageInTab(ffInstanceId, museTabId)) === 'email') {
        await firefoxPoolManager.navigateTabInInstance(ffInstanceId, museTabId, MUSE_PLATFORM_SIGNUP_URL);
        await sleep(1800);
        await submitMuseEmailInTab(ffInstanceId, museTabId, account.email);
        const waitOtpDeadline = Date.now() + 20_000;
        while (!isAborted() && Date.now() < waitOtpDeadline) {
          const st = await detectMuseStageInTab(ffInstanceId, museTabId);
          if (st !== 'email' && st !== 'unknown') break;
          await sleep(500);
        }
      }

      if ((await detectMuseStageInTab(ffInstanceId, museTabId)) === 'otp') {
        const otp = await pollGmailMetaOtpInTab(
          account,
          ffInstanceId,
          gmailTabId,
          museTabId,
          baselineIds,
          baselineCodes,
          isAborted,
        );
        await firefoxPoolManager.closeTabInInstance(ffInstanceId, gmailTabId).catch(() => {});

        await fillPinInputInTab(ffInstanceId, museTabId, 'form input[autocomplete="one-time-code"]', otp);
        await sleep(1800);
        if ((await detectMuseStageInTab(ffInstanceId, museTabId)) === 'otp') {
          await execInTab(
            ffInstanceId,
            museTabId,
            `
            const btn = document.querySelector('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]');
            if (btn && !btn.disabled) btn.click();
            `,
          ).catch(() => {});
          await sleep(1600);
        }
      } else {
        await firefoxPoolManager.closeTabInInstance(ffInstanceId, gmailTabId).catch(() => {});
      }
    } catch (e) {
      await firefoxPoolManager.closeTabInInstance(ffInstanceId, gmailTabId).catch(() => {});
      throw e;
    }
  } else if (stage === 'unknown') {
    renderLog(`[FirefoxTask] ${account.email} 未能自动识别 Muse 页面，请在 Firefox 容器手动推进`, 'warn');
    callbacks?.onWaitingForActions?.();
    await ensureMuseChatInContainer(account, callbacks, isAborted);
    renderLog(`[FirefoxTask] ${account.email} Muse 注册完成 (人工协助)`, 'success');
    callbacks?.onSuccess?.();
    return;
  }

  await finishPostOtpStepsInTab(ffInstanceId, museTabId, isAborted);
  renderLog(`[FirefoxTask] ${account.email} Muse 注册完成 (Firefox 容器)`, 'success');
  callbacks?.onSuccess?.();
  if (options?.autoCloseAfterSignup === true) {
    await sleep(1200);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

export async function redeemMuseInviteInTab(
  ffInstanceId: string,
  tabId: number,
  email: string,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
): Promise<{ skipped?: boolean; code: string }> {
  const claim = claimInviteCodeForAccount(email, {
    forceReRedeem: options?.forceReRedeem,
    perCodeRoundLimit: options?.perCodeRoundLimit,
    tempMaxUses: options?.tempMaxUses,
    allowedCodeKeys: options?.allowedCodes,
    batchId: options?.batchId,
  });
  if (claim.status === 'no_code_available') {
    throw new Error('邀请码池中暂无可用邀请码，请先补充邀请码');
  }
  if (claim.status === 'already_redeemed') {
    return { skipped: true, code: claim.code };
  }

  const assignedCode = claim.code;
  let handled = false;
  const safeRelease = () => {
    if (!handled) {
      handled = true;
      releaseInviteCodeClaim(email);
    }
  };

  try {
    // 打开「左下角菜单 -> 设置 -> 通用 -> 兑现邀请码」二级弹窗（全程使用 PointerEvent 穿透 Radix UI，并自动排除 activation_view=setup 初始引导弹窗）
    let dialogReady = false;
    let generalLoadedNoInviteCount = 0;
    const openDeadline = Date.now() + 28_000;

    while (!isAborted() && Date.now() < openDeadline) {
      const stepRes = await execInTab<{ ready: boolean; action: string }>(
        ffInstanceId,
        tabId,
        `
        return (async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const isVis = (el) => {
            if (!el) return false;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 4 && r.height > 4;
          };
          const realClick = (el) => {
            if (!el) return;
            const r = el.getBoundingClientRect();
            const opts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
            try {
              el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerType: 'mouse', isPrimary: true }));
              el.dispatchEvent(new MouseEvent('mousedown', opts));
              el.focus?.();
              el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerType: 'mouse', isPrimary: true }));
              el.dispatchEvent(new MouseEvent('mouseup', opts));
            } catch (_) {}
            try { (el.wrappedJSObject || el).click(); } catch (_) { el.click(); }
          };
          const pressEsc = () => {
            const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
            (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keydown', ev));
            (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keyup', ev));
          };

          // 1) 若邀请码提交按钮已可见，直接就绪
          if (isVis(document.querySelector('button[data-pel-click="invite_redeem_submit_click"]'))) {
            return { ready: true, action: 'submit_visible' };
          }

          // 2) 检查当前打开的 [role="dialog"] 是否是「设置」弹窗；若是 activation_view=setup 等其他弹窗则先关闭
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
          const topDlg = dialogs[dialogs.length - 1];
          const isSettingsDlg = Boolean(
            topDlg &&
            (Array.from(topDlg.querySelectorAll('button')).filter((b) => isVis(b) && (b.className || '').includes('w-full') && (b.className || '').includes('h-8')).length >= 4 ||
              topDlg.querySelector('[data-slot="list-cell"]'))
          );

          if (topDlg && !isSettingsDlg) {
            const closeBtn = topDlg.querySelector('button[data-slot="dialog-close"], button[aria-label*="关闭"], button[aria-label*="關閉"], button[aria-label*="close" i], button[data-pel-click*="dismiss"], button[data-pel-click*="skip"]');
            if (closeBtn && isVis(closeBtn)) realClick(closeBtn);
            pressEsc();
            await wait(260);
            return { ready: false, action: 'dismissed_other_dialog' };
          }

          // 3) 若尚未打开设置弹窗，用真实 PointerEvent 点开左下角菜单 -> 设置
          if (!isSettingsDlg) {
            const promoClose = document.querySelector('button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]');
            if (promoClose && isVis(promoClose)) realClick(promoClose);

            let menuItem = document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]');
            if (!menuItem || !isVis(menuItem)) {
              const dock = document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]');
              if (!dock || !isVis(dock)) {
                return { ready: false, action: 'waiting_dock' };
              }
              realClick(dock);
              for (let i = 0; i < 12; i++) {
                await wait(80);
                menuItem = document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]');
                if (menuItem && isVis(menuItem)) break;
              }
            }
            if (menuItem && isVis(menuItem)) {
              realClick(menuItem);
              await wait(350);
              return { ready: false, action: 'opened_settings' };
            }
            return { ready: false, action: 'waiting_menu' };
          }

          // 4) 设置弹窗已打开：确保切在左侧第 1 项「通用」(General)，并点击「兑现邀请码」行
          const hasLangCell = Boolean(topDlg.querySelector('[data-slot="list-cell"][data-pel-click="settings_nav_click"]'));
          if (!hasLangCell) {
            const navBtns = Array.from(topDlg.querySelectorAll('button')).filter(
              (b) => isVis(b) && (b.className || '').includes('w-full') && (b.className || '').includes('h-8')
            );
            if (navBtns.length > 0) {
              realClick(navBtns[0]);
              await wait(250);
            }
          }

          const cells = Array.from(topDlg.querySelectorAll('[data-slot="list-cell"]')).filter(
            (el) => isVis(el) && el.getAttribute('aria-disabled') !== 'true'
          );
          const kw = /兑现|兑换|邀请码|邀請碼|邀请|邀請|redeem|invite|код\\s*приглаш|código|invitation|招待|초대|einladungs/i;
          let hit = cells.find((el) => kw.test((el.innerText || '').trim()));
          if (!hit) {
            hit = cells.find((el) => {
              const pel = el.getAttribute('data-pel-click') || '';
              const txt = (el.innerText || '').trim();
              return txt && pel !== 'settings_nav_click' && !/meta/i.test(txt);
            });
          }
          if (hit) {
            hit.scrollIntoView({ block: 'nearest' });
            realClick(hit);
            for (let j = 0; j < 12; j++) {
              await wait(120);
              if (isVis(document.querySelector('button[data-pel-click="invite_redeem_submit_click"]'))) {
                return { ready: true, action: 'clicked_cell_ready' };
              }
            }
            return { ready: false, action: 'clicked_cell_waiting' };
          }
          const hasMetaCell = cells.some((el) => /meta/i.test((el.innerText || '').trim()));
          return { ready: false, action: hasLangCell && hasMetaCell ? 'general_loaded_no_invite' : 'waiting_cells' };
        })();
        `,
        15_000,
      ).catch(() => ({ ready: false, action: 'err' }));

      if (stepRes.ready) {
        dialogReady = true;
        break;
      }
      if (stepRes.action === 'general_loaded_no_invite') {
        generalLoadedNoInviteCount += 1;
        // 通用设置已完整加载（Meta账户 + 语言均出现）超过 5 秒仍无「兑现邀请码」行，说明该账号服务端已兑过码！
        if (generalLoadedNoInviteCount >= 9) {
          await execInTab(
            ffInstanceId,
            tabId,
            `
            const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
            (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keydown', ev));
            `,
          ).catch(() => {});
          safeRelease();
          confirmInviteCodeUsed(email, '已激活(免兑)');
          return { skipped: true, code: '已激活' };
        }
      }
      await sleep(450);
    }

    if (!dialogReady) {
      throw new Error(`设置弹窗未出现兑现邀请码入口（预留码 ${assignedCode}）`);
    }

    let clickedSubmit = false;
    for (let fillAttempt = 0; fillAttempt < 2 && !clickedSubmit; fillAttempt++) {
      await fillPinInputInTab(
        ffInstanceId,
        tabId,
        '[role="dialog"] input[autocomplete="one-time-code"], input[autocomplete="one-time-code"]',
        assignedCode,
      );
      clickedSubmit = await execInTab<boolean>(
        ffInstanceId,
        tabId,
        `
        return (async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          for (let i = 0; i < 16; i++) {
            const btn = document.querySelector('button[data-pel-click="invite_redeem_submit_click"]');
            if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
              const r = btn.getBoundingClientRect();
              const opts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
              try {
                btn.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerType: 'mouse', isPrimary: true }));
                btn.dispatchEvent(new MouseEvent('mousedown', opts));
                btn.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerType: 'mouse', isPrimary: true }));
                btn.dispatchEvent(new MouseEvent('mouseup', opts));
              } catch (_) {}
              try { (btn.wrappedJSObject || btn).click(); } catch (_) { btn.click(); }
              return true;
            }
            await wait(140);
          }
          return false;
        })();
        `,
      ).catch(() => false);
    }

    let ok = false;
    let errMsg = '';
    const checkDeadline = Date.now() + 18_000;
    while (!isAborted() && Date.now() < checkDeadline) {
      await sleep(350);
      const res = await execInTab<{ hasInput: boolean; alertText: string; invalid: boolean }>(
        ffInstanceId,
        tabId,
        `
        const isVis = (el) => el && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
        const inp = document.querySelector('[role="dialog"] input[autocomplete="one-time-code"], input[autocomplete="one-time-code"]');
        const btn = document.querySelector('button[data-pel-click="invite_redeem_submit_click"]');
        const dlg = (btn && btn.closest('[role="dialog"]')) || (inp && inp.closest('[role="dialog"]'));
        const alertEl = dlg ? dlg.querySelector('[role="alert"]') : document.querySelector('[role="alert"]');
        return {
          hasInput: Boolean(inp || (btn && isVis(btn))),
          alertText: alertEl ? (alertEl.innerText || '').trim() : '',
          invalid: Boolean(inp && inp.getAttribute('aria-invalid') === 'true'),
        };
        `,
      ).catch(() => null);
      if (!res) continue;
      if (!res.hasInput) {
        ok = true;
        break;
      }
      if (res.invalid || res.alertText) {
        errMsg = res.alertText || '邀请码无效或已达上限';
        break;
      }
    }

    if (!ok) {
      throw new Error(errMsg || `邀请码 (${assignedCode}) 提交后未关闭弹窗`);
    }

    // 收起底层残留的设置弹窗
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      (document.activeElement || document.body)?.dispatchEvent(new KeyboardEvent('keydown', ev));
      `,
    ).catch(() => {});

    confirmInviteCodeUsed(email, assignedCode, options?.batchId);
    handled = true;
    return { code: assignedCode };
  } catch (err) {
    safeRelease();
    throw err;
  }
}

async function runMuseInviteTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const { ffInstanceId, tabId } = await ensureMuseChatInContainer(account, callbacks, isAborted);
  const res = await redeemMuseInviteInTab(ffInstanceId, tabId, account.email, options, isAborted);
  if (res.skipped) {
    renderLog(`[FirefoxTask] ${account.email} 已兑现过邀请码 (${res.code})，自动跳过`, 'success');
  } else {
    renderLog(`[FirefoxTask] ${account.email} 已兑现邀请码: ${res.code}`, 'success');
  }
  callbacks?.onSuccess?.();
  if (options?.autoCloseAfterRedeem === true) {
    await sleep(1000);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

async function runMuseCollectTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const existing = findCollectedMuseInviteByEmail(account.email);
  const { ffInstanceId, tabId } = await ensureMuseChatInContainer(account, callbacks, isAborted);

  const apiRes: { code?: string; useCount?: number; maxUses?: number; state?: string; err?: string } =
    await execInTab<{ code?: string; useCount?: number; maxUses?: number; state?: string; err?: string }>(
      ffInstanceId,
      tabId,
      `
    return (async () => {
      try {
        let r = await fetch('/api/hatch/invite', { cache: 'no-store' });
        let j = await r.json().catch(() => ({}));
        if (!j?.invite_code && (!j?.invite_state || j.invite_state === 'ELIGIBLE')) {
          r = await fetch('/api/hatch/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
          j = await r.json().catch(() => ({}));
        }
        return {
          code: j?.invite_code || j?.code || '',
          useCount: typeof j?.use_count === 'number' ? j.use_count : undefined,
          maxUses: typeof j?.max_uses === 'number' ? j.max_uses : undefined,
          state: j?.invite_state || '',
        };
      } catch (e) {
        return { err: String(e && e.message ? e.message : e) };
      }
    })();
    `,
      20_000,
    ).catch((e) => ({ err: String(e?.message || e) }));

  const finalCode = String(apiRes?.code || existing?.code || '').trim();
  if (!finalCode) {
    throw new Error(
      apiRes?.state && apiRes.state !== 'ELIGIBLE'
        ? `该账号当前无可用邀约码 (${apiRes.state})`
        : apiRes?.err || '未能获取到账号专属邀约码',
    );
  }

  recordCollectedMuseInviteCode({
    email: account.email,
    code: finalCode,
    maxUses: apiRes?.maxUses,
    useCount: apiRes?.useCount,
  });
  renderLog(`[FirefoxTask] ${account.email} 已收集邀约码: ${finalCode}`, 'success');
  callbacks?.onSuccess?.();
  if (options?.autoCloseAfterCollect !== false) {
    await sleep(1000);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

async function runMuseConnectTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const { ffInstanceId, tabId } = await ensureMuseChatInContainer(account, callbacks, isAborted);
  await firefoxPoolManager.armLoginHelperForAccount(account.id, {
    noOpenTab: true,
    autoRedirectMuse: false,
  });

  // 打开设置 -> 连接器
  await execInTab(
    ffInstanceId,
    tabId,
    `
    const dock = document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]');
    if (dock) dock.click();
    `,
  );
  await sleep(500);
  await execInTab(
    ffInstanceId,
    tabId,
    `
    const item = document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]');
    if (item) item.click();
    `,
  );
  await sleep(1000);
  await execInTab(
    ffInstanceId,
    tabId,
    `
    const dlgs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return;
    const navBtns = Array.from(dlg.querySelectorAll('button')).filter((b) => b.className.includes('w-full') && b.className.includes('h-8'));
    if (navBtns[1]) navBtns[1].click();
    `,
  );
  await sleep(1200);

  // 自动尝试连接 Drive / Sheets / Docs 并处理同容器弹出 OAuth 页
  for (const spec of CONNECTOR_SPECS) {
    if (isAborted()) return;
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const imgs = Array.from(document.querySelectorAll('[role="dialog"] img'));
      const hitImg = imgs.find((img) => String(img.src || img.alt || '').includes('${spec.iconKey}'));
      const row = hitImg ? (hitImg.closest('[data-slot="list-cell"], button, div[role="button"]') || hitImg.parentElement) : null;
      if (row) row.click();
      `,
    ).catch(() => {});
    await sleep(1000);

    // 若弹出了「连接」确认按钮，点击触发 OAuth
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const btn = document.querySelector('button[data-pel-click="connector_consent_connect_click"]');
      if (btn && !btn.disabled) btn.click();
      `,
    ).catch(() => {});

    // 检查是否在新开的同容器 Google OAuth 标签里，需要选账号 / 全选权限 / 允许
    const oauthDeadline = Date.now() + 25_000;
    while (!isAborted() && Date.now() < oauthDeadline) {
      const tabs = await firefoxPoolManager.listTabsForAccount(account.id);
      const oauthTab = tabs.find(
        (t) => t.tabId !== tabId && /accounts\.google\.|gds\.google\.|consent\.google\./i.test(t.url || ''),
      );
      if (oauthTab) {
        await execInTab(
          ffInstanceId,
          oauthTab.tabId,
          `
          const target = ${JSON.stringify(account.email.toLowerCase())};
          const acct = Array.from(document.querySelectorAll('[data-identifier]')).find((el) => String(el.getAttribute('data-identifier') || '').toLowerCase() === target);
          if (acct) { acct.click(); return; }
          document.querySelectorAll('input[type="checkbox"]').forEach((cb) => { if (!cb.checked) cb.click(); });
          const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => b.offsetParent !== null);
          const hit = btns.find((b) => /^(继续|繼續|允许|允許|Continue|Allow|Select all|全选)$/i.test((b.innerText || '').trim()));
          if (hit) hit.click();
          `,
        ).catch(() => {});
      } else {
        // 如果已回到连接器详情页且开关渲染完成，跳出等待
        const backBtn = await execInTab<boolean>(
          ffInstanceId,
          tabId,
          `
          const back = document.querySelector('[role="dialog"] button.rotate-180[data-slot="button"]');
          if (back) { back.click(); return true; }
          return false;
          `,
        ).catch(() => false);
        if (backBtn) break;
      }
      await sleep(1300);
    }
  }

  renderLog(`[FirefoxTask] ${account.email} Muse 连接器流程已执行 (Firefox 容器)`, 'success');
  callbacks?.onSuccess?.();
  if (options?.autoCloseAfterConnect === true) {
    await sleep(1000);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

async function runMuseDisableAiImproveTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const { ffInstanceId, tabId } = await ensureMuseChatInContainer(account, callbacks, isAborted);

  const inspectSwitchCode = `(() => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return { inDataControls: false, foundSwitch: false, isOn: null };
    const dlgRect = dlg.getBoundingClientRect();
    const rightMinX = dlgRect.left + Math.min(200, dlgRect.width * 0.25);
    const rightText = Array.from(dlg.querySelectorAll('h1,h2,h3,p,span,div,button'))
      .filter((el) => isVis(el) && el.getBoundingClientRect().left >= rightMinX)
      .map((el) => (el.textContent || '').trim())
      .join(' ');
    const hasPanelSignal = /数据控制|資料控制|數據控制|Data controls?|帮助改进|協助改進|improve.*AI|AI\\s*at\\s*Meta|重置\\s*Muse|Reset\\s*Muse/i.test(rightText);
    const cands = Array.from(dlg.querySelectorAll('[role="switch"], button[aria-checked], input[type="checkbox"], [data-slot="switch"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= rightMinX;
      });
    const labelRe = /帮助改进|協助改進|improve.*AI|AI\\s*at\\s*Meta|AI\\s*模型|model|训练|訓練/i;
    let hit = cands.find((el) => {
      let cur = el.parentElement;
      for (let d = 0; d < 5 && cur && cur !== dlg; d++) {
        if (labelRe.test(cur.innerText || cur.textContent || '')) return true;
        cur = cur.parentElement;
      }
      return false;
    });
    if (!hit && hasPanelSignal && cands.length === 1) hit = cands[0];
    if (!hit) return { inDataControls: hasPanelSignal, foundSwitch: false, isOn: null };
    const aria = hit.getAttribute('aria-checked');
    let isOn = null;
    if (aria === 'true') isOn = true;
    else if (aria === 'false') isOn = false;
    else if (hit.getAttribute('data-state') === 'checked') isOn = true;
    else if (hit.getAttribute('data-state') === 'unchecked') isOn = false;
    else if (hit.tagName === 'INPUT') isOn = Boolean(hit.checked);
    else {
      const inp = hit.querySelector('input[type="checkbox"]');
      if (inp) isOn = Boolean(inp.checked);
    }
    return { inDataControls: true, foundSwitch: true, isOn };
  })()`;

  // 1) 打开设置弹窗并切到「数据控制」
  let panelReady = false;
  for (let attempt = 0; attempt < 4 && !panelReady; attempt++) {
    if (isAborted()) return;
    const snap = await execInTab<any>(ffInstanceId, tabId, `return ${inspectSwitchCode};`).catch(() => null);
    if (snap?.inDataControls && snap?.foundSwitch) {
      panelReady = true;
      break;
    }

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) {
        const promo = document.querySelector('button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]');
        if (promo) try { promo.click(); } catch {}
        const dock = document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]');
        if (dock) {
          const rect = dock.getBoundingClientRect();
          const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
          dock.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          dock.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          dock.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          dock.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          dock.click();
        }
      }
      `,
    ).catch(() => {});
    await sleep(450);

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const item = document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]') ||
        Array.from(document.querySelectorAll('[role="menuitem"]')).find((e) => /^(设置|設定|Settings)/i.test((e.innerText || '').trim()));
      if (item) item.click();
      `,
    ).catch(() => {});
    await sleep(750);

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
      const dlg = dlgs[dlgs.length - 1];
      if (!dlg) return;
      const dlgRect = dlg.getBoundingClientRect();
      const leftBtns = Array.from(dlg.querySelectorAll('button')).filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 50 && r.height >= 20 && r.height <= 48 && r.left < dlgRect.left + Math.min(260, dlgRect.width * 0.38);
      });
      const re = /^(数据控制|資料控制|數據控制|Data controls?|Contrôles? des données|Controles? de datos|Controlli (?:dei )?dati|Datenkontrollen?|Datensteuerung|Gegevensbeheer|データ(?:管理|コントロール)|데이터 제어|Управление данными|Kiểm soát dữ liệu|การควบคุมข้อมูล|Veri kontrolleri|Kontrola danych|Kontrol data|Controles de dados)$/i;
      let hit = leftBtns.find((b) => re.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
      if (!hit) {
        const logoutRe = /^(退出|登出|Log out|Sign out|Déconnexion|Cerrar sesión|Abmelden|Esci|ログアウト|로그아웃|Выйти)$/i;
        const navs = leftBtns.filter((b) => !logoutRe.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
        const offsets = [4, 3, 5, 2];
        const idx = navs.length - offsets[${attempt} % offsets.length];
        if (idx >= 0 && idx < navs.length) hit = navs[idx];
      }
      if (hit) {
        hit.scrollIntoView({ block: 'nearest' });
        hit.click();
      }
      `,
    ).catch(() => {});
    await sleep(700);

    const afterNav = await execInTab<any>(ffInstanceId, tabId, `return ${inspectSwitchCode};`).catch(() => null);
    if (afterNav?.inDataControls && afterNav?.foundSwitch) {
      panelReady = true;
    }
  }

  if (!panelReady) {
    throw new Error('未能打开 Muse「设置 → 数据控制」或未找到 AI 模型改进开关');
  }

  // 2) 检查当前开关状态：仅在开启时点击关闭，并二次校验确认已关闭
  const before = await execInTab<any>(ffInstanceId, tabId, `return ${inspectSwitchCode};`).catch(() => null);
  if (!before?.foundSwitch || before.isOn === null) {
    throw new Error('未能识别「帮助改进我们的 AI 模型」开关状态');
  }

  let finalLog = '「帮助改进我们的 AI 模型」原本已关闭';
  if (before.isOn === true) {
    let verifiedOff = false;
    for (let clickTry = 0; clickTry < 2 && !verifiedOff; clickTry++) {
      if (isAborted()) return;
      await execInTab(
        ffInstanceId,
        tabId,
        `
        const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
        const dlg = dlgs[dlgs.length - 1];
        if (!dlg) return;
        const dlgRect = dlg.getBoundingClientRect();
        const rightMinX = dlgRect.left + Math.min(200, dlgRect.width * 0.25);
        const cands = Array.from(dlg.querySelectorAll('[role="switch"], button[aria-checked], input[type="checkbox"], [data-slot="switch"]'))
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.left >= rightMinX;
          });
        const labelRe = /帮助改进|協助改進|improve.*AI|AI\\s*at\\s*Meta|AI\\s*模型|model|训练|訓練/i;
        let hit = cands.find((el) => {
          let cur = el.parentElement;
          for (let d = 0; d < 5 && cur && cur !== dlg; d++) {
            if (labelRe.test(cur.innerText || cur.textContent || '')) return true;
            cur = cur.parentElement;
          }
          return false;
        }) || cands[0];
        if (hit) {
          const r = hit.getBoundingClientRect();
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          hit.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          hit.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          hit.click();
        }
        `,
      ).catch(() => {});
      await sleep(600);

      // 若有二次确认框自动确认
      await execInTab(
        ffInstanceId,
        tabId,
        `
        const modals = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
        if (modals.length >= 2) {
          const top = modals[modals.length - 1];
          const btn = Array.from(top.querySelectorAll('button')).find((b) => /^(关闭|關閉|确认|確認|确定|確定|Turn off|Disable|Confirm|OK)$/i.test((b.innerText || '').trim()));
          if (btn) btn.click();
        }
        `,
      ).catch(() => {});

      for (let poll = 0; poll < 6; poll++) {
        await sleep(400);
        const after = await execInTab<any>(ffInstanceId, tabId, `return ${inspectSwitchCode};`).catch(() => null);
        if (after?.foundSwitch && after.isOn === false) {
          verifiedOff = true;
          break;
        }
      }
    }

    if (!verifiedOff) {
      throw new Error('点击关闭「帮助改进我们的 AI 模型」后未检测到开关变为关闭状态');
    }
    await sleep(800);
    finalLog = '已关闭「帮助改进我们的 AI 模型」';
  }

  // 关闭设置弹窗
  await execInTab(
    ffInstanceId,
    tabId,
    `
    const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return;
    const dlgRect = dlg.getBoundingClientRect();
    const cb = dlg.querySelector('button[aria-label="关闭"],button[aria-label="關閉"],button[aria-label="Close"]') ||
      Array.from(dlg.querySelectorAll('button')).find((b) => {
        const r = b.getBoundingClientRect();
        return Boolean(b.querySelector('svg')) && !(b.innerText || '').trim() && r.top < dlgRect.top + 80 && r.left > dlgRect.left + dlgRect.width * 0.7;
      });
    if (cb) cb.click();
    `,
  ).catch(() => {});

  renderLog(`[FirefoxTask] ${account.email} ${finalLog} (Firefox 容器)`, 'success');
  await db.Account.updateAccount(account.id, { logs: finalLog }).catch(() => {});
  await callbacks?.onSuccess?.();
  if (options?.autoCloseAfterPrivacy !== false) {
    await sleep(900);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

async function runMuseResetTask(
  account: Account,
  callbacks: LoginCallbacks | undefined,
  options: MuseRunOptions | undefined,
  isAborted: () => boolean,
) {
  const customAgentName = String(options?.resetAgentName || '').trim();
  const { ffInstanceId, tabId } = await ensureMuseChatInContainer(account, callbacks, isAborted);

  const inspectResetBtnCode = `(() => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return { inDataControls: false, foundResetBtn: false, detectedName: '' };
    const dlgRect = dlg.getBoundingClientRect();
    const rightMinX = dlgRect.left + Math.min(200, dlgRect.width * 0.25);

    for (const sc of Array.from(dlg.querySelectorAll('div, section, main'))) {
      if (!isVis(sc)) continue;
      const r = sc.getBoundingClientRect();
      if (r.left < rightMinX - 40) continue;
      const st = window.getComputedStyle(sc);
      if (/(auto|scroll)/.test(st.overflowY) && sc.scrollHeight > sc.clientHeight + 4) {
        try { sc.scrollTop = sc.scrollHeight; } catch {}
      }
    }

    const rightText = Array.from(dlg.querySelectorAll('h1,h2,h3,p,span,div,button'))
      .filter((el) => isVis(el) && el.getBoundingClientRect().left >= rightMinX)
      .map((el) => (el.textContent || '').trim())
      .join(' ');
    const hasPanelSignal = /数据控制|資料控制|數據控制|Data controls?|帮助改进|協助改進|improve.*AI|AI\\s*at\\s*Meta|重置\\s*Muse|Reset\\s*Muse|永久删除|永久刪除|permanently\\s+delete/i.test(rightText);

    const isRedColor = (colorStr) => {
      const m = String(colorStr || '').match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i);
      if (!m) return false;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return r >= 150 && g <= 115 && b <= 115 && r - g >= 50;
    };
    const resetBtnRe = /^(重置|重設|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)\\s*(.+)$/i;

    const cands = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter((el) => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect();
      return r.left >= rightMinX && r.width >= 60 && r.height >= 24 && r.height <= 120;
    });
    let hit = cands.find((el) => {
      const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      return resetBtnRe.test(t) && !/密码|密碼|password|默认|預設|default/i.test(t);
    });
    if (!hit && hasPanelSignal) {
      hit = cands.find((el) => {
        if (isRedColor(window.getComputedStyle(el).color)) return true;
        return Array.from(el.querySelectorAll('span, div, p')).some((c) => isVis(c) && isRedColor(window.getComputedStyle(c).color));
      });
    }
    if (!hit && hasPanelSignal) {
      const els = Array.from(dlg.querySelectorAll('span, div, p, a')).filter((el) => {
        if (!isVis(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.left < rightMinX || r.height > 80) return false;
        const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return Boolean(t && t.length <= 40 && (resetBtnRe.test(t) || isRedColor(window.getComputedStyle(el).color)));
      });
      const leaf = els.find((el) => el.children.length === 0) || els[0];
      if (leaf) hit = leaf.closest('button, [role="button"]') || leaf;
    }
    if (!hit) return { inDataControls: hasPanelSignal, foundResetBtn: false, detectedName: '' };
    const label = (hit.innerText || hit.textContent || '').replace(/\\s+/g, ' ').trim();
    let detectedName = '';
    const m = label.match(resetBtnRe);
    if (m && m[2]) {
      const cleaned = m[2].replace(/^[\\s"'“”‘’]+|[\\s"'“”‘’?.!？。！]+$/g, '').trim();
      if (cleaned && cleaned.length <= 40 && !/^(数据|資料|數據|data)$/i.test(cleaned)) detectedName = cleaned;
    }
    return { inDataControls: true, foundResetBtn: true, detectedName };
  })()`;

  const inspectConfirmModalCode = `(() => {
    const isVis = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const modals = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).filter(isVis);
    const signalRe = /重置|重設|Reset|永久删除|永久刪除|permanently\\s+delete|智能体名称|智能體名稱|智能体的名字|智能體的名字|agent\\s*name|Réinitialiser|Restablecer|Zurücksetzen/i;
    let modal = null;
    let inp = null;
    for (let i = modals.length - 1; i >= 0; i--) {
      const m = modals[i];
      const txt = (m.innerText || m.textContent || '').trim();
      const inps = Array.from(m.querySelectorAll('input')).filter((el) => {
        if (!isVis(el)) return false;
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        return t !== 'checkbox' && t !== 'radio' && t !== 'hidden' && t !== 'submit' && t !== 'button';
      });
      if (inps.length > 0 && signalRe.test(txt)) {
        modal = m;
        inp = inps[0];
        break;
      }
    }
    if (!modal || !inp) return { found: false, detectedName: '', confirmDisabled: true, confirmFound: false };
    const mRect = modal.getBoundingClientRect();
    const inRect = inp.getBoundingClientRect();
    const fullText = (modal.innerText || modal.textContent || '').replace(/\\s+/g, ' ').trim();
    const cleanName = (raw) => {
      const s = String(raw || '').replace(/^[\\s"'“”‘’「」『』【】]+|[\\s"'“”‘’「」『』【】?.!？。！:：]+$/g, '').trim();
      if (!s || s.length > 40 || /^(数据|資料|數據|your\\s+data|data|智能体|智能體|agent)$/i.test(s)) return '';
      return s;
    };
    let detectedName = '';
    const headingRe = /^(?:重置|重設|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)\\s*(.+)$/i;
    for (const el of Array.from(modal.querySelectorAll('h1, h2, h3, [role="heading"], header, div, span'))) {
      if (!isVis(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.top > mRect.top + 90 || r.height > 60) continue;
      const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length > 50) continue;
      const m = t.match(headingRe);
      if (m && m[1]) {
        const c = cleanName(m[1]);
        if (c) { detectedName = c; break; }
      }
    }
    if (!detectedName) {
      for (const pat of [/这将重置\\s*([^\\s，。,.]+?)\\s*并永久删除/, /這將重設\\s*([^\\s，。,.]+?)\\s*並永久刪除/, /this\\s+will\\s+reset\\s+(.+?)\\s+and\\s+permanently\\s+delete/i]) {
        const m = fullText.match(pat);
        if (m && m[1]) {
          const c = cleanName(m[1]);
          if (c) { detectedName = c; break; }
        }
      }
    }
    const confirmTextRe = /^(重置|重設|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)(\\s+.*)?$/i;
    const cancelTextRe = /^(取消|关闭|關閉|Cancel|Close|Annuler|Abbrechen)$/i;
    const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVis(b)) return false;
      const r = b.getBoundingClientRect();
      const label = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
      const aria = (b.getAttribute('aria-label') || '').trim();
      if (!label && (r.top < mRect.top + 80 || /close|关闭|關閉/i.test(aria))) return false;
      if (cancelTextRe.test(label)) return false;
      return r.top >= inRect.top;
    });
    let confirmBtn = btns.find((b) => confirmTextRe.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
    if (!confirmBtn) {
      const wide = btns.filter((b) => b.getBoundingClientRect().width >= mRect.width * 0.35);
      confirmBtn = wide[wide.length - 1] || btns[btns.length - 1];
    }
    const confirmDisabled = !confirmBtn || Boolean(confirmBtn.disabled) || confirmBtn.getAttribute('aria-disabled') === 'true' || confirmBtn.hasAttribute('disabled') || window.getComputedStyle(confirmBtn).pointerEvents === 'none';
    return { found: true, detectedName, confirmFound: Boolean(confirmBtn), confirmDisabled };
  })()`;

  // 1) 打开设置弹窗并切到「数据控制」
  let panelReady = false;
  let btnDetectedName = '';
  for (let attempt = 0; attempt < 4 && !panelReady; attempt++) {
    if (isAborted()) return;
    const modalAlready = await execInTab<any>(ffInstanceId, tabId, `return ${inspectConfirmModalCode};`).catch(() => null);
    if (modalAlready?.found) {
      panelReady = true;
      break;
    }
    const snap = await execInTab<any>(ffInstanceId, tabId, `return ${inspectResetBtnCode};`).catch(() => null);
    if (snap?.inDataControls && snap?.foundResetBtn) {
      btnDetectedName = snap.detectedName || '';
      panelReady = true;
      break;
    }

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) {
        const promo = document.querySelector('button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]');
        if (promo) try { promo.click(); } catch {}
        const dock = document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"]');
        if (dock) {
          const rect = dock.getBoundingClientRect();
          const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
          dock.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          dock.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
          dock.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          dock.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
          dock.click();
        }
      }
      `,
    ).catch(() => {});
    await sleep(450);

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const item = document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"]') ||
        Array.from(document.querySelectorAll('[role="menuitem"]')).find((e) => /^(设置|設定|Settings)/i.test((e.innerText || '').trim()));
      if (item) item.click();
      `,
    ).catch(() => {});
    await sleep(750);

    await execInTab(
      ffInstanceId,
      tabId,
      `
      const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
      const dlg = dlgs[dlgs.length - 1];
      if (!dlg) return;
      const dlgRect = dlg.getBoundingClientRect();
      const leftBtns = Array.from(dlg.querySelectorAll('button')).filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 50 && r.height >= 20 && r.height <= 48 && r.left < dlgRect.left + Math.min(260, dlgRect.width * 0.38);
      });
      const re = /^(数据控制|資料控制|數據控制|Data controls?|Contrôles? des données|Controles? de datos|Controlli (?:dei )?dati|Datenkontrollen?|Datensteuerung|Gegevensbeheer|データ(?:管理|コントロール)|데이터 제어|Управление данными|Kiểm soát dữ liệu|การควบคุมข้อมูล|Veri kontrolleri|Kontrola danych|Kontrol data|Controles de dados)$/i;
      let hit = leftBtns.find((b) => re.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
      if (!hit) {
        const logoutRe = /^(退出|登出|Log out|Sign out|Déconnexion|Cerrar sesión|Abmelden|Esci|ログアウト|로그아웃|Выйти)$/i;
        const navs = leftBtns.filter((b) => !logoutRe.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
        const offsets = [4, 3, 5, 2];
        const idx = navs.length - offsets[${attempt} % offsets.length];
        if (idx >= 0 && idx < navs.length) hit = navs[idx];
      }
      if (hit) {
        hit.scrollIntoView({ block: 'nearest' });
        hit.click();
      }
      `,
    ).catch(() => {});
    await sleep(700);

    const afterNav = await execInTab<any>(ffInstanceId, tabId, `return ${inspectResetBtnCode};`).catch(() => null);
    if (afterNav?.inDataControls && afterNav?.foundResetBtn) {
      btnDetectedName = afterNav.detectedName || '';
      panelReady = true;
    }
  }

  if (!panelReady) {
    throw new Error('未能打开 Muse「设置 → 数据控制」或未找到「重置Muse」按钮');
  }

  // 2) 点击红色「重置Muse」打开确认弹窗
  let confirmSnap = await execInTab<any>(ffInstanceId, tabId, `return ${inspectConfirmModalCode};`).catch(() => null);
  for (let clickTry = 0; clickTry < 3 && !confirmSnap?.found; clickTry++) {
    if (isAborted()) return;
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const dlg = dlgs[dlgs.length - 1];
      if (!dlg) return;
      const dlgRect = dlg.getBoundingClientRect();
      const rightMinX = dlgRect.left + Math.min(200, dlgRect.width * 0.25);
      const isRedColor = (colorStr) => {
        const m = String(colorStr || '').match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/i);
        if (!m) return false;
        const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
        return r >= 150 && g <= 115 && b <= 115 && r - g >= 50;
      };
      const resetBtnRe = /^(重置|重設|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)\\s*(.+)$/i;
      const cands = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter((el) => {
        if (!isVis(el)) return false;
        const r = el.getBoundingClientRect();
        return r.left >= rightMinX && r.width >= 60 && r.height >= 24 && r.height <= 120;
      });
      let hit = cands.find((el) => {
        const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return resetBtnRe.test(t) && !/密码|密碼|password|默认|預設|default/i.test(t);
      }) || cands.find((el) => isRedColor(window.getComputedStyle(el).color) || Array.from(el.querySelectorAll('span, div, p')).some((c) => isVis(c) && isRedColor(window.getComputedStyle(c).color)));
      if (!hit) {
        const els = Array.from(dlg.querySelectorAll('span, div, p, a')).filter((el) => {
          if (!isVis(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.left < rightMinX || r.height > 80) return false;
          const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          return Boolean(t && t.length <= 40 && (resetBtnRe.test(t) || isRedColor(window.getComputedStyle(el).color)));
        });
        const leaf = els.find((el) => el.children.length === 0) || els[0];
        if (leaf) hit = leaf.closest('button, [role="button"]') || leaf;
      }
      if (hit) {
        hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        const cx = r.left + Math.min(r.width / 2, 120), cy = r.top + r.height / 2;
        hit.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
        hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
        hit.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
        hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
        hit.click();
      }
      `,
    ).catch(() => {});

    for (let poll = 0; poll < 8; poll++) {
      await sleep(350);
      confirmSnap = await execInTab<any>(ffInstanceId, tabId, `return ${inspectConfirmModalCode};`).catch(() => null);
      if (confirmSnap?.found) break;
    }
  }

  if (!confirmSnap?.found) {
    throw new Error('点击「重置Muse」后未弹出确认弹窗');
  }

  // 3) 依次尝试填入智能体名称直到红色「重置」按钮变为可点击
  const nameCandidates = Array.from(
    new Set(
      [customAgentName, confirmSnap.detectedName, btnDetectedName, 'Muse']
        .map((s) => String(s || '').trim())
        .filter(Boolean),
    ),
  );

  let usedName = '';
  let readyToSubmit = false;
  for (const candidate of nameCandidates) {
    if (isAborted()) return;
    const safeVal = JSON.stringify(candidate);
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const val = ${safeVal};
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const modals = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).filter(isVis);
      let inp = null;
      for (let i = modals.length - 1; i >= 0; i--) {
        const list = Array.from(modals[i].querySelectorAll('input')).filter((el) => {
          if (!isVis(el)) return false;
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          return t !== 'checkbox' && t !== 'radio' && t !== 'hidden' && t !== 'submit' && t !== 'button';
        });
        if (list.length) { inp = list[0]; break; }
      }
      if (!inp) return false;
      const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
      const rawWin = window.wrappedJSObject || window;
      const rawInp = inp.wrappedJSObject || inp;
      try { inp.focus(); } catch {}
      const prev = inp.value || '';
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(inp, val);
      else inp.value = val;
      try {
        if (rawInp && rawInp._valueTracker && typeof rawInp._valueTracker.setValue === 'function') {
          rawInp._valueTracker.setValue(prev === val ? '' : prev);
        }
      } catch {}
      let dispatchedPage = false;
      try {
        if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
          rawInp.dispatchEvent(new rawWin.InputEvent('input', toPage({ bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' })));
          rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
          dispatchedPage = true;
        }
      } catch {}
      if (!dispatchedPage) {
        inp.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, data: val, inputType: 'insertText' }));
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
      } catch {}
      return (inp.value || '').trim() === val;
      `,
    ).catch(() => false);

    for (let poll = 0; poll < 6; poll++) {
      await sleep(280);
      const check = await execInTab<any>(ffInstanceId, tabId, `return ${inspectConfirmModalCode};`).catch(() => null);
      if (check?.found && check.confirmFound && !check.confirmDisabled) {
        usedName = candidate;
        readyToSubmit = true;
        break;
      }
    }
    if (readyToSubmit) break;
  }

  if (!readyToSubmit) {
    throw new Error(`已尝试输入智能体名称（${nameCandidates.join(' / ')}），但红色「重置」按钮仍不可点击`);
  }

  // 4) 点击红色「重置」按钮提交并等待弹窗关闭
  let submitted = false;
  for (let submitTry = 0; submitTry < 2 && !submitted; submitTry++) {
    if (isAborted()) return;
    await execInTab(
      ffInstanceId,
      tabId,
      `
      const isVis = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const modals = Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).filter(isVis);
      const signalRe = /重置|重設|Reset|永久删除|永久刪除|permanently\\s+delete|智能体名称|智能體名稱|agent\\s*name/i;
      let modal = null, inp = null;
      for (let i = modals.length - 1; i >= 0; i--) {
        const m = modals[i];
        const inps = Array.from(m.querySelectorAll('input')).filter((el) => isVis(el) && !/checkbox|radio|hidden/i.test(el.type || ''));
        if (inps.length && signalRe.test(m.innerText || m.textContent || '')) { modal = m; inp = inps[0]; break; }
      }
      if (!modal || !inp) return;
      const mRect = modal.getBoundingClientRect();
      const inRect = inp.getBoundingClientRect();
      const confirmTextRe = /^(重置|重設|Reset|Réinitialiser|Restablecer|Zurücksetzen|Ripristina|Opnieuw instellen|Resetuj|Sıfırla|Atur ulang|รีเซ็ต|リセット|재설정|Сбросить|Đặt lại)(\\s+.*)?$/i;
      const cancelTextRe = /^(取消|关闭|關閉|Cancel|Close|Annuler|Abbrechen)$/i;
      const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter((b) => {
        if (!isVis(b)) return false;
        const r = b.getBoundingClientRect();
        const label = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!label || cancelTextRe.test(label)) return false;
        return r.top >= inRect.top;
      });
      let btn = btns.find((b) => confirmTextRe.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
      if (!btn) {
        const wide = btns.filter((b) => b.getBoundingClientRect().width >= mRect.width * 0.35);
        btn = wide[wide.length - 1] || btns[btns.length - 1];
      }
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        const r = btn.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
        btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
        btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
        btn.click();
      }
      `,
    ).catch(() => {});

    const deadline = Date.now() + (submitTry === 0 ? 12_000 : 8_000);
    while (Date.now() < deadline) {
      if (isAborted()) return;
      await sleep(500);
      const after = await execInTab<any>(ffInstanceId, tabId, `return ${inspectConfirmModalCode};`).catch(() => ({ found: false }));
      if (!after?.found) {
        submitted = true;
        break;
      }
    }
  }

  if (!submitted) {
    throw new Error('点击「重置」确认按钮后弹窗长时间未关闭，未能确认重置是否生效');
  }

  await sleep(1400);
  // 若设置弹窗仍停留则关闭
  await execInTab(
    ffInstanceId,
    tabId,
    `
    const dlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((el) => el.getBoundingClientRect().width > 0);
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return;
    const dlgRect = dlg.getBoundingClientRect();
    const cb = dlg.querySelector('button[aria-label="关闭"],button[aria-label="關閉"],button[aria-label="Close"]') ||
      Array.from(dlg.querySelectorAll('button')).find((b) => {
        const r = b.getBoundingClientRect();
        return Boolean(b.querySelector('svg')) && !(b.innerText || '').trim() && r.top < dlgRect.top + 80 && r.left > dlgRect.left + dlgRect.width * 0.7;
      });
    if (cb) cb.click();
    `,
  ).catch(() => {});

  const finalLog = `已重置 Muse（输入智能体：${usedName || 'Muse'}）`;
  renderLog(`[FirefoxTask] ${account.email} ${finalLog} (Firefox 容器)`, 'success');
  await db.Account.updateAccount(account.id, { logs: finalLog }).catch(() => {});
  await callbacks?.onSuccess?.();
  if (options?.autoCloseAfterReset !== false) {
    await sleep(900);
    await firefoxPoolManager.closeAccountTabs([account.id]);
  }
}

export function launchFirefoxContainerTask(
  account: Account,
  type: FirefoxTaskType,
  callbacks?: LoginCallbacks,
  options?: MuseRunOptions,
): FirefoxVirtualBrowserSession {
  let aborted = false;
  let closedManually = false;
  let taskDone = false;
  let everConnected = false;
  let gmailTabRef: { ffInstanceId: string; tabId: number } | null = null;
  const startedAt = Date.now();

  const isAborted = () => aborted || closedManually;

  void (async () => {
    try {
      if (type === 'gmail') {
        await runGmailTask(account, callbacks, isAborted, (ffInstId, tabId) => {
          if (tabId) gmailTabRef = { ffInstanceId: ffInstId, tabId };
        });
      } else if (type === 'muse') {
        await runMuseSignupTask(account, callbacks, options, isAborted);
      } else if (type === 'muse_invite') {
        await runMuseInviteTask(account, callbacks, options, isAborted);
      } else if (type === 'muse_collect') {
        await runMuseCollectTask(account, callbacks, options, isAborted);
      } else if (type === 'muse_connect') {
        await runMuseConnectTask(account, callbacks, options, isAborted);
      } else if (type === 'muse_privacy') {
        await runMuseDisableAiImproveTask(account, callbacks, options, isAborted);
      } else if (type === 'muse_reset') {
        await runMuseResetTask(account, callbacks, options, isAborted);
      }
      taskDone = true;
    } catch (err: any) {
      if (!isAborted()) {
        const msg = err instanceof Error ? err.message : String(err);
        renderLog(`[FirefoxTask] ${account.email} (${type}) 失败: ${msg}`, 'error');
        await callbacks?.onError?.(err instanceof Error ? err : new Error(msg));
      }
      taskDone = true;
    }
  })();

  return {
    isFirefoxVirtualSession: true,
    browser: null as any,
    page: null as any,
    port: 0,
    profilePath: '',
    process: undefined as any,
    isAlive: () => {
      if (isAborted()) return false;
      if (taskDone) return true;
      const online = firefoxPoolManager.isAccountControllerOnline(account.id);
      if (online) {
        everConnected = true;
        return true;
      }
      // 首次拉起 Firefox 实例/安装扩展期间最多容忍 45 秒握手窗口
      return !everConnected && Date.now() - startedAt < 45_000;
    },
    detachSession: async () => {
      aborted = true;
    },
    closeBrowser: async () => {
      closedManually = true;
      if (type === 'gmail' && gmailTabRef) {
        await firefoxPoolManager
          .closeTabInInstance(gmailTabRef.ffInstanceId, gmailTabRef.tabId)
          .catch(() => false);
        return;
      }
      await firefoxPoolManager.closeAccountTabs([account.id]).catch(() => 0);
    },
  };
}

interface SyncAbortHandle {
  aborted: boolean;
  cleanups: Array<() => void>;
}

const activeSyncAborts = new Map<number, SyncAbortHandle>();

/** 立即中止正在执行的「Chrome 取码同步登录 Firefox Muse」任务（不传 accountIds 则中止全部在跑同步） */
export function cancelFirefoxMuseSyncLogin(accountIds?: number[]): { ok: boolean; cancelled: number } {
  const targets =
    Array.isArray(accountIds) && accountIds.length > 0
      ? accountIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : Array.from(activeSyncAborts.keys());

  let cancelled = 0;
  for (const accId of targets) {
    const h = activeSyncAborts.get(accId);
    if (h && !h.aborted) {
      h.aborted = true;
      cancelled += 1;
      for (const fn of h.cleanups.splice(0)) {
        try {
          fn();
        } catch {}
      }
    }
  }
  if (cancelled > 0) {
    renderLog(`[FirefoxSync] 已收到停止信号，立即中止 ${cancelled} 个正在进行的同步任务并释放临时 Chrome`, 'warn');
  }
  return { ok: true, cancelled };
}

/**
 * 一键同步登录到 Firefox 容器 Muse：
 * 1) Firefox 对应容器打开 https://muse.ai/（窗口内激活标签页确保 React 水合，若已登录则秒回）；
 * 2) 检测到登录页立即预填邮箱（抑制密码框遮挡），同时后台静默唤醒原 Chrome 快照旧邮件；
 * 3) 点击「继续」并严格校验进入 6 位验证码页（支持失败重试与过期重刷）；
 * 4) 读取最新 6 位验证码后立即关闭临时 Chrome 释放内存，自动填入火狐完成登录落座。
 */
export async function syncFirefoxMuseLoginFromChrome(
  accountId: number,
  opts?: { focusWindow?: boolean; closeTabAfterLogin?: boolean; otpTimeoutSec?: number; sessionRetryCount?: number },
): Promise<{ ok: boolean; alreadyLoggedIn?: boolean; aborted?: boolean; gmailNotLoggedIn?: boolean; error?: string }> {
  const binding = firefoxPoolManager.getBinding(accountId);
  if (!binding) {
    return { ok: false, error: '该账号尚未分配到 Firefox 容器' };
  }
  const acc = await db.Account.getAccountById(accountId).catch(() => null);
  if (!acc?.email) {
    return { ok: false, error: '未在账号库中找到该账号信息' };
  }

  // 若同一账号已有残留同步在跑，先停掉旧任务
  if (activeSyncAborts.has(accountId)) {
    cancelFirefoxMuseSyncLogin([accountId]);
  }
  const abortHandle: SyncAbortHandle = { aborted: false, cleanups: [] };
  activeSyncAborts.set(accountId, abortHandle);

  const isAborted = () => abortHandle.aborted;
  const sleepIfAlive = async (ms: number) => {
    const end = Date.now() + ms;
    while (!isAborted() && Date.now() < end) {
      await sleep(Math.min(200, end - Date.now()));
    }
  };

  let syncTab: { ffInstanceId: string; tabId: number } | null = null;
  let succeeded = false;
  try {
    const focusWin = Boolean(opts?.focusWindow);

    // 1. 先检查容器是否已有打开的 Muse 标签且已处于登录聊天页（不提前新开标签，避免未开始验证就堆一堆过期 Muse 页）
    const existingMuseTab = await findTabByHost(accountId, /(^|\.)muse\.ai$/i).catch(() => undefined);
    if (existingMuseTab?.tabId) {
      const existingStage = await detectMuseStageInTab(binding.ffInstanceId, existingMuseTab.tabId);
      if (existingStage === 'chat') {
        firefoxPoolManager.markAccountMuseSynced(accountId, true);
        succeeded = true;
        await sleepIfAlive(800);
        if (opts?.closeTabAfterLogin && !isAborted()) {
          await firefoxPoolManager.closeAccountTabs([accountId]).catch(() => 0);
        }
        return { ok: true, alreadyLoggedIn: true };
      }
    }

    if (isAborted()) {
      return { ok: false, aborted: true, error: '已停止同步' };
    }

    const ensureMuseTabOpened = async (): Promise<{ ffInstanceId: string; tabId: number }> => {
      if (syncTab) return syncTab;
      // 关键修复：active 设为 true 使火狐窗口内部渲染该标签页（防后台空白未水合），focusWin 控制是否抢系统焦点
      const openRes = await firefoxPoolManager.openAccountTab(accountId, 'https://muse.ai/', true, focusWin);
      if (!openRes.ok || !openRes.ffInstanceId || !openRes.tabId) {
        throw new Error(openRes.error || '打开 Firefox 容器失败');
      }
      if (isAborted()) {
        throw new Error('__SYNC_ABORTED__');
      }
      syncTab = { ffInstanceId: openRes.ffInstanceId, tabId: openRes.tabId };
      return syncTab;
    };

    const waitStageInMuseTab = async (ffId: string, tabId: number, maxWaitMs = 20_000) => {
      let stage: Awaited<ReturnType<typeof detectMuseStageInTab>> = 'unknown';
      const stageStartedAt = Date.now();
      const stageDeadline = stageStartedAt + maxWaitMs;
      let reloadedUnknownOnce = false;
      while (!isAborted() && Date.now() < stageDeadline) {
        stage = await detectMuseStageInTab(ffId, tabId);
        if (stage !== 'unknown') break;
        if (!reloadedUnknownOnce && Date.now() - stageStartedAt > 9_000) {
          reloadedUnknownOnce = true;
          await firefoxPoolManager.pulseTabInInstance(ffId, tabId, binding.containerName).catch(() => {});
          await reloadMuseLoginTab(ffId, tabId, isAborted, true).catch(() => {});
        }
        await sleepIfAlive(500);
      }
      return stage;
    };

    // 2. 先唤醒原 Chrome 并就绪 Gmail 快照，再打开 Firefox Muse 页发起登录，防止 Muse 登录页久等过期
    renderLog(`[FirefoxSync] ${acc.email} 正在唤醒原 Chrome 准备接收验证码…`, 'info');
    const otpRes = await fetchMetaOtpViaChromeGmail(
      {
        email: acc.email,
        password: acc.password || '',
        twoFactorCode: acc.twoFactorCode || '',
      },
      {
        timeoutSec: Math.min(1800, Math.max(15, Number(opts?.otpTimeoutSec) || 600)),
        failIfGmailNotLoggedIn: true,
        onWaitingForOtp: async () => {
          if (!syncTab) return;
          if (await detectMuseStageInTab(syncTab.ffInstanceId, syncTab.tabId) === 'session_expired') {
            throw new Error('__MUSE_SESSION_EXPIRED__');
          }
        },
        onOtpReceived: async (otp) => {
          if (!syncTab) throw new Error('Muse 登录标签页尚未打开');
          try {
            await submitOtpAndConfirmLeaveTab(syncTab.ffInstanceId, syncTab.tabId, otp, isAborted, binding.containerName);
            return !isAborted();
          } catch (e: any) {
            if (/验证码无效|验证码.*过期|仍停留在验证码页/.test(String(e?.message || e))) return false;
            throw e;
          }
        },
        shouldAbort: isAborted,
        registerAbortCleanup: (fn) => {
          if (isAborted()) {
            fn();
          } else {
            abortHandle.cleanups.push(fn);
          }
        },
        onReadyToTriggerOtp: async () => {
          if (isAborted()) throw new Error('__SYNC_ABORTED__');
          const { ffInstanceId, tabId: museTabId } = await ensureMuseTabOpened();
          await sleepIfAlive(1200);

          let lastAlertMsg = '';
          let sessionResetCount = 0;
          for (let attempt = 0; attempt < 4 && !isAborted(); attempt++) {
            await firefoxPoolManager.pulseTabInInstance(ffInstanceId, museTabId, binding.containerName).catch(() => {});
            let cur = await waitStageInMuseTab(ffInstanceId, museTabId, attempt === 0 ? 20_000 : 18_000);

            if (cur === 'session_expired') {
              sessionResetCount += 1;
              if (sessionResetCount > 2) throw new Error('__MUSE_SESSION_EXPIRED__');
              renderLog(`[FirefoxSync] ${acc.email} 登录会话已过期，正在回到 muse.ai 重建全新会话…`, 'info');
              await withFirefoxUiLock(ffInstanceId, () => reloadMuseLoginTab(ffInstanceId, museTabId, isAborted, true));
              continue;
            }
            if (cur === 'checkpoint') {
              throw new Error('Muse 触发安全检查点（checkpoint），需人工处理');
            }
            if (cur === 'chat') return 'already_logged_in';
            if (cur === 'birthday' || cur === 'disclosure') return 'post_otp';
            if (cur === 'otp') {
              await withFirefoxUiLock(ffInstanceId, async () => {
                await firefoxPoolManager.pulseTabInInstance(ffInstanceId, museTabId, binding.containerName).catch(() => {});
                await clickMuseResendCodeInTab(ffInstanceId, museTabId);
              });
              return 'otp_needed';
            }

            if (cur === 'muse_landing') {
              await withFirefoxUiLock(ffInstanceId, async () => {
                await firefoxPoolManager.pulseTabInInstance(ffInstanceId, museTabId, binding.containerName).catch(() => {});
                await clickMuseLandingInTab(ffInstanceId, museTabId);
              });
              const leaveLandingEnd = Date.now() + 12_000;
              while (!isAborted() && Date.now() < leaveLandingEnd) {
                await sleepIfAlive(400);
                cur = await detectMuseStageInTab(ffInstanceId, museTabId);
                if (cur !== 'muse_landing' && cur !== 'unknown') break;
              }
              if (cur === 'chat') return 'already_logged_in';
              if (cur === 'birthday' || cur === 'disclosure') return 'post_otp';
              if (cur === 'otp') return 'otp_needed';
              if (cur === 'session_expired') {
                await withFirefoxUiLock(ffInstanceId, () => reloadMuseLoginTab(ffInstanceId, museTabId, isAborted, true));
                continue;
              }
            }

            if (cur === 'saved_login') {
              await withFirefoxUiLock(ffInstanceId, async () => {
                await firefoxPoolManager.pulseTabInInstance(ffInstanceId, museTabId, binding.containerName).catch(() => {});
                await clickSavedLoginInTab(ffInstanceId, museTabId);
              });
              const leaveSavedEnd = Date.now() + 8_000;
              while (!isAborted() && Date.now() < leaveSavedEnd) {
                await sleepIfAlive(350);
                cur = await detectMuseStageInTab(ffInstanceId, museTabId);
                if (cur !== 'saved_login') break;
              }
              if (cur === 'chat') return 'already_logged_in';
              if (cur === 'birthday' || cur === 'disclosure') return 'post_otp';
              if (cur === 'otp') return 'otp_needed';
              if (cur === 'session_expired') {
                await withFirefoxUiLock(ffInstanceId, () => reloadMuseLoginTab(ffInstanceId, museTabId, isAborted, true));
                continue;
              }
            }

            // 当前在 email 或 unknown：若上次失败重试则先回到 muse.ai 重建页面，否则直接填邮箱提交
            if (cur === 'unknown' || attempt > 0) {
              await withFirefoxUiLock(ffInstanceId, () => reloadMuseLoginTab(ffInstanceId, museTabId, isAborted, true));
              const waitFormEnd = Date.now() + 18_000;
              while (!isAborted() && Date.now() < waitFormEnd) {
                await sleepIfAlive(450);
                cur = await detectMuseStageInTab(ffInstanceId, museTabId);
                if (cur !== 'unknown') break;
              }
              if (cur === 'chat') return 'already_logged_in';
              if (cur === 'birthday' || cur === 'disclosure') return 'post_otp';
              if (cur === 'otp') return 'otp_needed';
              if (cur === 'session_expired') continue;
              if (cur === 'muse_landing' || cur === 'saved_login') continue;
            }

            if (cur === 'email') {
              await preFillMuseEmailInTab(ffInstanceId, museTabId, acc.email).catch(() => false);
            }

            // 轮询等待输入框出现并提交邮箱 + 点击「继续」
            let submitted = false;
            const waitInputDeadline = Date.now() + 12_000;
            while (!isAborted() && Date.now() < waitInputDeadline) {
              submitted = await withFirefoxUiLock(ffInstanceId, () => submitMuseEmailInTab(ffInstanceId, museTabId, acc.email));
              if (submitted) break;
              const checkSt = await detectMuseStageInTab(ffInstanceId, museTabId);
              if (checkSt === 'session_expired') break;
              if (checkSt === 'otp') return 'otp_needed';
              if (checkSt === 'chat') return 'already_logged_in';
              if (checkSt === 'birthday' || checkSt === 'disclosure') return 'post_otp';
              await sleepIfAlive(450);
            }

            if (!submitted) {
              continue;
            }

            // 严格校验点击「继续」后是否真正进入 otp / chat / birthday 阶段
            const waitTransitionEnd = Date.now() + 60_000;
            while (!isAborted() && Date.now() < waitTransitionEnd) {
              await sleepIfAlive(350);
              const st = await detectMuseStageInTab(ffInstanceId, museTabId);
              if (st === 'session_expired') {
                lastAlertMsg = '登录会话已过期';
                await withFirefoxUiLock(ffInstanceId, () => reloadMuseLoginTab(ffInstanceId, museTabId, isAborted, true));
                break;
              }
              if (st === 'chat') return 'already_logged_in';
              if (st === 'birthday' || st === 'disclosure') return 'post_otp';
              if (st === 'otp') return 'otp_needed';

              const pageAlert = await execInTab<string>(
                ffInstanceId,
                museTabId,
                `
                const el = document.querySelector('[role="alert"], [data-sonner-toast]');
                const invalid = document.querySelector('form input[aria-invalid="true"]');
                const txt = el ? (el.innerText || '').trim() : '';
                return txt || (invalid ? '邮箱校验未通过或会话过期' : '');
                `,
              ).catch(() => '');
              if (pageAlert) {
                lastAlertMsg = pageAlert;
                break;
              }
            }
          }

          if (isAborted()) throw new Error('__SYNC_ABORTED__');
          throw new Error(
            lastAlertMsg
              ? `Muse 提交邮箱未通过：${lastAlertMsg.slice(0, 60)}`
              : 'Muse 页面提交邮箱后未进入验证码页，请点「打开 Muse」查看页面提示',
          );
        },
        onResendOtp: async () => {
          if (isAborted() || !syncTab) return;
          if (await detectMuseStageInTab(syncTab.ffInstanceId, syncTab.tabId) === 'session_expired') {
            throw new Error('__MUSE_SESSION_EXPIRED__');
          }
          await withFirefoxUiLock(syncTab.ffInstanceId, async () => {
            await firefoxPoolManager.pulseTabInInstance(syncTab!.ffInstanceId, syncTab!.tabId, binding.containerName).catch(() => {});
            await clickMuseResendCodeInTab(syncTab!.ffInstanceId, syncTab!.tabId);
          });
        },
      },
    );

    if (otpRes.aborted || isAborted()) {
      return { ok: false, aborted: true, error: '已停止同步' };
    }

    if (!syncTab) {
      await ensureMuseTabOpened();
    }
    const { ffInstanceId, tabId: museTabId } = syncTab!;

    if (otpRes.alreadyLoggedIn) {
      firefoxPoolManager.markAccountMuseSynced(accountId, true);
      succeeded = true;
      await sleepIfAlive(1200);
      if (opts?.closeTabAfterLogin && !isAborted()) {
        await firefoxPoolManager.closeAccountTabs([accountId]).catch(() => 0);
      }
      return { ok: true, alreadyLoggedIn: true };
    }

    if (!otpRes.skipOtp) {
      if (!otpRes.otp) {
        return { ok: false, error: '未获取到有效的 6 位验证码' };
      }

      await firefoxPoolManager.pulseTabInInstance(ffInstanceId, museTabId, binding.containerName).catch(() => {});
      await fillPinInputInTab(
        ffInstanceId,
        museTabId,
        'form input[autocomplete="one-time-code"], input[autocomplete="one-time-code"]',
        otpRes.otp,
      );

      const otpLeaveEnd = Date.now() + 8_000;
      let clickedConfirm = false;
      while (!isAborted() && Date.now() < otpLeaveEnd) {
        await sleepIfAlive(250);
        const curSt = await detectMuseStageInTab(ffInstanceId, museTabId);
        if (curSt !== 'otp') break;
        if (!clickedConfirm) {
          clickedConfirm = await execInTab<boolean>(
            ffInstanceId,
            museTabId,
            `
            const btn = Array.from(document.querySelectorAll('button[data-pel-click="login_otp_confirm_click"], form button[type="submit"]')).find((el) => {
                const cs = window.getComputedStyle(el);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0 && el.getBoundingClientRect().width > 0;
              })
              || Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).find((b) => {
                const cs = window.getComputedStyle(b);
                if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0 || b.getBoundingClientRect().width <= 0) return false;
                return /^(确认|確認|继续|繼續|下一步|提交|confirm|continue|verify|next|submit)$/i.test((b.innerText || b.value || b.getAttribute('aria-label') || '').trim());
              });
            if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
              const r = btn.getBoundingClientRect();
              const opts = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
              try {
                btn.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerType: 'mouse', isPrimary: true }));
                btn.dispatchEvent(new MouseEvent('mousedown', opts));
                btn.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerType: 'mouse', isPrimary: true }));
                btn.dispatchEvent(new MouseEvent('mouseup', opts));
              } catch (_) {}
              try { (btn.wrappedJSObject || btn).click(); } catch (_) { btn.click(); }
              return true;
            }
            return false;
            `,
          ).catch(() => false);
        }
      }
    }

    if (isAborted()) {
      return { ok: false, aborted: true, error: '已停止同步' };
    }

    await finishPostOtpStepsInTab(ffInstanceId, museTabId, isAborted);
    if (isAborted()) {
      return { ok: false, aborted: true, error: '已停止同步' };
    }

    if (await detectMuseStageInTab(ffInstanceId, museTabId) !== 'chat') {
      firefoxPoolManager.markAccountMuseSynced(accountId, false);
      throw new Error('尚未进入 Muse 聊天页面，不能确认同步登录成功；请完成验证码验证后重试');
    }
    firefoxPoolManager.markAccountMuseSynced(accountId, true);
    succeeded = true;
    // 停留片刻让容器内的 content-muse.js 完成 WebSocket 快照上报并同步工号
    await sleepIfAlive(2200);
    if (opts?.closeTabAfterLogin && !isAborted()) {
      await firefoxPoolManager.closeAccountTabs([accountId]).catch(() => 0);
    }
    renderLog(`[FirefoxSync] ${acc.email} 已同步登录到 Firefox 容器 (${binding.ffInstanceId}/${binding.containerName})`, 'success');
    return { ok: true };
  } catch (e: any) {
    if (isAborted() || String(e?.message || '').includes('__SYNC_ABORTED__')) {
      return { ok: false, aborted: true, error: '已停止同步' };
    }
    const errMsg = String(e?.message || e || '同步登录 Muse 失败');
    if (errMsg.includes('__GMAIL_NOT_LOGGED_IN__')) {
      const cleanMsg = errMsg.replace('__GMAIL_NOT_LOGGED_IN__', '').trim() || '原 Chrome 邮箱未登录或需谷歌验证，已跳过';
      renderLog(`[FirefoxSync] ${acc.email} ${cleanMsg}`, 'warn');
      return { ok: false, gmailNotLoggedIn: true, error: cleanMsg };
    }
    if (errMsg.includes('__MUSE_SESSION_EXPIRED__')) {
      firefoxPoolManager.markAccountMuseSynced(accountId, false);
      if ((opts?.sessionRetryCount || 0) < 2 && !isAborted()) {
        renderLog(`[FirefoxSync] ${acc.email} 登录会话过期，正在重置回 muse.ai 并重新获取验证码…`, 'info');
        const currentTab = syncTab as { ffInstanceId: string; tabId: number } | null;
        if (currentTab) {
          try {
            await withFirefoxUiLock(currentTab.ffInstanceId, () => reloadMuseLoginTab(currentTab.ffInstanceId, currentTab.tabId, isAborted, true));
          } catch (refreshError: any) {
            return { ok: false, error: String(refreshError?.message || refreshError) };
          }
        }
        if (isAborted()) return { ok: false, aborted: true, error: '已停止同步' };
        // 旧取码流程已退出且清理完成，新任务不应再取消自身的旧句柄。
        if (activeSyncAborts.get(accountId) === abortHandle) activeSyncAborts.delete(accountId);
        return syncFirefoxMuseLoginFromChrome(accountId, { ...opts, sessionRetryCount: (opts?.sessionRetryCount || 0) + 1 });
      }
      return { ok: false, error: '登录会话反复过期，已自动刷新重试两次，请稍后重新登录' };
    }
    renderLog(`[FirefoxSync] ${acc.email} 同步登录失败: ${errMsg}`, 'error');
    return { ok: false, error: errMsg };
  } finally {
    if (activeSyncAborts.get(accountId) === abortHandle) {
      activeSyncAborts.delete(accountId);
    }
    if (!succeeded && syncTab && (opts?.closeTabAfterLogin || isAborted())) {
      await firefoxPoolManager.closeAccountTabs([accountId]).catch(() => 0);
    }
  }
}

const activeGoogleLoginAborts = new Map<number, { aborted: boolean }>();

export function cancelFirefoxGoogleLogin(accountIds?: number[]): { ok: boolean; cancelled: number } {
  const targets =
    Array.isArray(accountIds) && accountIds.length > 0
      ? accountIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : Array.from(activeGoogleLoginAborts.keys());

  let cancelled = 0;
  for (const accId of targets) {
    const h = activeGoogleLoginAborts.get(accId);
    if (h && !h.aborted) {
      h.aborted = true;
      cancelled += 1;
    }
  }
  return { ok: true, cancelled };
}

/**
 * 在指定账号的 Firefox 专属容器内自动登录 Google / Gmail 邮箱（自动填邮箱、密码、实时 2FA，独立于 Muse 同步登录）
 */
export async function loginFirefoxGoogleAccount(
  accountId: number,
  opts?: { focusWindow?: boolean; closeTabAfterLogin?: boolean; timeoutSec?: number },
): Promise<{ ok: boolean; alreadyLoggedIn?: boolean; aborted?: boolean; error?: string }> {
  const acc = await db.Account.getAccountById(accountId).catch(() => null);
  if (!acc?.email) {
    return { ok: false, error: '未在账号库中找到该账号' };
  }
  if (!firefoxPoolManager.getBinding(accountId)) {
    await firefoxPoolManager.assignAccounts([{ accountId, email: acc.email }]);
  }

  const prevAbort = activeGoogleLoginAborts.get(accountId);
  if (prevAbort) prevAbort.aborted = true;
  const abortHandle = { aborted: false };
  activeGoogleLoginAborts.set(accountId, abortHandle);
  const isAborted = () => abortHandle.aborted;

  let openedTab: { ffInstanceId: string; tabId?: number } | null = null;
  let succeeded = false;
  const timeoutMs = Math.max(30, Math.min(600, Number(opts?.timeoutSec) || 180)) * 1000;

  try {
    // 若容器内已存在已登录 Google 的页面，直接标记成功
    if (await isGoogleLoggedInByTabs(accountId)) {
      firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'logged_in');
      succeeded = true;
      return { ok: true, alreadyLoggedIn: true };
    }

    const openRes = await firefoxPoolManager.armLoginHelperForAccount(accountId, {
      url: FIREFOX_GOOGLE_LOGIN_URL,
      active: true,
      focusWindow: Boolean(opts?.focusWindow),
      autoRedirectMuse: false,
      reuseOnlySameHost: true,
    });
    if (!openRes.ok || !openRes.ffInstanceId) {
      return { ok: false, error: openRes.error || '打开 Firefox Google 登录容器失败' };
    }
    openedTab = { ffInstanceId: openRes.ffInstanceId, tabId: openRes.tabId };

    const settings = await db.Settings.getSettings().catch(() => null);
    const blockerOpts = {
      allowManualRecaptcha: Boolean((settings as any)?.allowManualGoogleRecaptcha),
      hasTotp: Boolean(String(acc.twoFactorCode || '').trim()),
    };

    const deadline = Date.now() + timeoutMs;
    let blockerReason = '';
    let blockerSince = 0;
    let focusedForCaptcha = false;

    while (!isAborted() && Date.now() < deadline) {
      if (await isGoogleLoggedInByTabs(accountId)) {
        firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'logged_in');
        succeeded = true;
        await sleep(900);
        if (opts?.closeTabAfterLogin && openedTab?.tabId && !isAborted()) {
          await firefoxPoolManager
            .closeTabInInstance(openedTab.ffInstanceId, openedTab.tabId)
            .catch(() => false);
        }
        renderLog(`[FirefoxGoogle] ${acc.email} 火狐容器 Google 邮箱登录成功`, 'success');
        return { ok: true };
      }

      const hit = await inspectAccountGoogleBlockers(accountId, openRes.ffInstanceId, blockerOpts);
      if (hit === '__WAIT_MANUAL_RECAPTCHA__') {
        blockerReason = '';
        blockerSince = 0;
        if (!focusedForCaptcha) {
          focusedForCaptcha = true;
          renderLog(`[FirefoxGoogle] ${acc.email} 检测到人机验证，已置前窗口等待手动勾选验证…`, 'warn');
          await firefoxPoolManager.focusSpecificTab(openRes.ffInstanceId, openRes.tabId).catch(() => {});
        }
      } else if (hit) {
        if (blockerReason !== hit) {
          blockerReason = hit;
          blockerSince = Date.now();
        } else if (Date.now() - blockerSince >= 2500) {
          firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'login_required');
          return { ok: false, error: hit };
        }
      } else {
        blockerReason = '';
        blockerSince = 0;
      }

      await sleep(1100);
    }

    if (isAborted()) {
      return { ok: false, aborted: true, error: '已停止登录' };
    }
    firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'login_required');
    return { ok: false, error: '等待 Google 邮箱登录超时（可能卡在验证码或人工确认页）' };
  } catch (e: any) {
    if (isAborted()) return { ok: false, aborted: true, error: '已停止登录' };
    const errMsg = String(e?.message || e || '火狐登录谷歌失败');
    renderLog(`[FirefoxGoogle] ${acc.email} 登录失败: ${errMsg}`, 'error');
    return { ok: false, error: errMsg };
  } finally {
    if (activeGoogleLoginAborts.get(accountId) === abortHandle) {
      activeGoogleLoginAborts.delete(accountId);
    }
    if (!succeeded && openedTab?.tabId && (isAborted() || opts?.closeTabAfterLogin)) {
      await firefoxPoolManager
        .closeTabInInstance(openedTab.ffInstanceId, openedTab.tabId)
        .catch(() => false);
    }
  }
}

/**
 * 核验指定账号的 Firefox 容器当前是否真正处于 Google 邮箱登录态（独立于 Muse 检测，不影响 Muse 标签页）
 */
export async function checkFirefoxGoogleLogin(
  accountId: number,
  opts?: { closeTabAfterCheck?: boolean },
): Promise<{ status: 'logged_in' | 'login_required' | 'unknown'; error?: string }> {
  const binding = firefoxPoolManager.getBinding(accountId);
  if (!binding) {
    return { status: 'unknown', error: '该账号尚未绑定 Firefox 容器' };
  }
  try {
    if (await isGoogleLoggedInByTabs(accountId)) {
      firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'logged_in');
      return { status: 'logged_in' };
    }
    const opened = await firefoxPoolManager.openSecondTabInContainer(accountId, FIREFOX_GOOGLE_CHECK_URL, {
      active: false,
      focusWindow: false,
      reuseOnlySameHost: true,
    });
    if (!opened.ok || !opened.ffInstanceId || !opened.tabId) {
      firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'unknown');
      return { status: 'unknown', error: opened.error || '无法打开检测标签页' };
    }

    const deadline = Date.now() + 24_000;
    let status: 'logged_in' | 'login_required' | 'unknown' = 'unknown';
    let myAccountStableAt = 0;

    while (Date.now() < deadline) {
      const tabs = await firefoxPoolManager.listTabsForAccount(accountId);
      const cur = tabs.find((t) => t.tabId === opened.tabId);
      const u = String(cur?.url || '');
      if (/^https?:\/\/accounts\.google\.com/i.test(u) || /^https?:\/\/myaccount\.google\.com\/intro/i.test(u)) {
        status = 'login_required';
        break;
      }
      if (/^https?:\/\/myaccount\.google\.com\/personal-info/i.test(u)) {
        if (!myAccountStableAt) {
          myAccountStableAt = Date.now();
        } else if (Date.now() - myAccountStableAt >= 1800) {
          status = 'logged_in';
          break;
        }
      } else {
        myAccountStableAt = 0;
      }
      await sleep(800);
    }

    firefoxPoolManager.setAccountGoogleLoginCheck(accountId, status);
    if (opts?.closeTabAfterCheck !== false) {
      await firefoxPoolManager.closeTabInInstance(opened.ffInstanceId, opened.tabId).catch(() => false);
    }
    return { status };
  } catch (e: any) {
    firefoxPoolManager.setAccountGoogleLoginCheck(accountId, 'unknown');
    return { status: 'unknown', error: String(e?.message || e) };
  }
}
