import type { Browser, Page } from 'playwright-core';
import totp from 'totp-generator';
import {
  AccountInfo,
  BrowserDisconnectedError,
  LoginCallbacks,
  addHighlightBorder,
  isBrowserConnected,
  removeHighlightBorder,
  sleep,
} from './LoginCommon';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import { renderLog } from '@main/helpers/LogsHelper';

export const OUTLOOK_OWA_LOGIN_URL = 'https://outlook.live.com/owa/?nlp=1';
export const OUTLOOK_DIRECT_SIGNIN_URL = 'https://go.microsoft.com/fwlink/p/?linkid=2125442';
export const OUTLOOK_MAIL_URL = 'https://outlook.live.com/mail/0/';

const OUTLOOK_DOMAIN_RE = /@(outlook|hotmail|live|msn)\.[a-z0-9.-]+$/i;

export function isOutlookEmail(email: string): boolean {
  return OUTLOOK_DOMAIN_RE.test(String(email || '').trim());
}

/** 清理 2FA 密钥（支持 otpauth:// 链接、空格、连字符、小写） */
export function normalizeTotpSecret(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const uriMatch = s.match(/[?&]secret=([A-Za-z2-7=]+)/i);
  const base = uriMatch ? uriMatch[1] : s;
  return base.replace(/[\s-]+/g, '').toUpperCase();
}

/** 计算当前 6 位 TOTP；若距 30 秒周期结束不足 2.2 秒则自动等待切换下一周期，防止卡秒失效 */
export async function computeSafeTotp(rawSecret: string): Promise<string> {
  const secret = normalizeTotpSecret(rawSecret);
  if (!secret) throw new Error('未提供有效的 2FA 密钥');
  const secInStep = Math.floor(Date.now() / 1000) % 30;
  const remaining = 30 - secInStep;
  if (remaining <= 2) {
    await sleep(remaining + 0.5);
  }
  const code = String(totp(secret) || '').replace(/\D/g, '').padStart(6, '0');
  if (!/^\d{6}$/.test(code)) {
    throw new Error('2FA 密钥格式无效，无法计算 6 位动态验证码');
  }
  return code;
}

export interface OutlookOtpBaseline {
  baselineCodes: Set<string>;
}

function isOutlookLandingPageUrl(url: string): boolean {
  return (
    /^https?:\/\/(www\.)?microsoft\.com\/[^?#]*\/outlook/i.test(url) ||
    /^https?:\/\/outlook\.(live|office|office365)\.com\/mail\/about(\/|$|\?)/i.test(url)
  );
}

function isOutlookMailboxUrl(url: string): boolean {
  // 排除 marketing/about 页面（如 /mail/about/）以及未登录重定向过渡页（如 ?prompt=select_account）
  if (/\/mail\/about(\/|$|\?)/i.test(url)) return false;
  if (/\/mail\/(?:0\/)?login(\/|$|\?)/i.test(url)) return false;
  if (/[?&]prompt=(select_account|login|consent)\b/i.test(url)) return false;
  return /^https?:\/\/outlook\.(live|office|office365)\.com\/mail(\/|$|\?)|^https?:\/\/outlook\.cloud\.microsoft\/mail(\/|$|\?)/i.test(
    url,
  );
}

/**
 * 校验当前页面是否真正进入了已登录的 Outlook Web 收件箱界面，
 * 避免未登录访问 outlook.live.com/mail/ 或 ?prompt=select_account 时，
 * 在微软前端 JS 跳转至宣传页/登录页之前的空壳引导页被误判为“已进入收件箱”。
 */
export async function isOutlookMailboxReadyInPage(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  const curUrl = page.url();
  if (!isOutlookMailboxUrl(curUrl)) return false;

  return await page
    .evaluate(() => {
      const href = String(location.href || '');
      if (/\/mail\/about(\/|$|\?)/i.test(href)) return false;
      if (/\/mail\/(?:0\/)?login(\/|$|\?)/i.test(href)) return false;
      if (/[?&]prompt=(select_account|login|consent)\b/i.test(href)) return false;
      if (
        !/^https?:\/\/outlook\.(live|office|office365)\.com\/mail(\/|$|\?)|^https?:\/\/outlook\.cloud\.microsoft\/mail(\/|$|\?)/i.test(
          href,
        )
      ) {
        return false;
      }

      const isVis = (el: Element | null): boolean => {
        if (!el) return false;
        const h = el as HTMLElement;
        if (h.getAttribute('aria-hidden') === 'true' || h.closest('[aria-hidden="true"], .moveOffScreen')) return false;
        const st = getComputedStyle(h);
        if (st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity || '1') <= 0.05) return false;
        const r = h.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      };

      // 若页面仍有可见登录框或宣传页登录链接，绝不是已登录收件箱
      const hasLoginInput = Array.from(
        document.querySelectorAll(
          'input[name="loginfmt"], input#i0116, input#usernameEntry, input[name="passwd"], input#i0118, input#passwordEntry, input[name="otc"], input#idTxtBx_SAOTCC_OTC',
        ),
      ).some(isVis);
      if (hasLoginInput) return false;

      if (document.querySelector('a[href*="linkid=2125442" i]')) return false;

      const textLen = (document.body?.innerText || '').trim().length;
      if (textLen < 12) return false;

      // 必须出现至少一个真实 Outlook Web 邮箱界面元素（空引导页 textLen=0 且无这些元素）
      const mailboxMarkers = document.querySelectorAll(
        [
          '#MailList',
          '[data-app-section="MailModule"]',
          '[data-app-section="NavigationPane"]',
          '[role="treeitem"]',
          '[data-folder-name]',
          '#O365_MainLink_Me',
          '#mectrl_main_trigger',
          'button[aria-label*="新邮件" i]',
          'button[aria-label*="新郵件" i]',
          'button[aria-label*="New mail" i]',
          '[aria-label*="邮件列表" i]',
          '[aria-label*="郵件清單" i]',
          '[aria-label*="Message list" i]',
          '[aria-label*="阅读窗格" i]',
          '[aria-label*="讀取窗格" i]',
          '[aria-label*="Reading Pane" i]',
        ].join(', '),
      );
      return Array.from(mailboxMarkers).some(isVis);
    })
    .catch(() => false);
}

/**
 * 提取页面里现有的 6 位数字基线（含列表 aria-label 与当前/最新一封旧 Meta/Muse 邮件正文），
 * 避免把旧邮件或 CSS 里的 6 位数字误判成新验证码。
 */
async function collectOutlookCodesInPage(page: Page): Promise<string[]> {
  try {
    const res = await page.evaluate(async () => {
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const found = new Set<string>();
      const addCodes = (txt: string) => {
        const s = String(txt || '');
        const re = /(^|[^#\d])(\d{6})(?!\d)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(s)) !== null) {
          found.add(m[2]);
        }
      };

      addCodes(document.body?.innerText || '');

      const rows = Array.from(
        document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'),
      ) as HTMLElement[];
      for (const row of rows.slice(0, 20)) {
        addCodes(`${row.getAttribute('aria-label') || ''} ${row.innerText || ''}`);
      }

      // 若收件箱里原本就有旧的 Meta/Muse 邮件，提前点开最新 1 封把它的旧验证码记入基线，防止后续误拿旧码
      const existingMetaRow = rows.find((el) => {
        const txt = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
        return /muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test(txt);
      });
      if (existingMetaRow) {
        try {
          existingMetaRow.click();
          await wait(700);
          const pane =
            (document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="讀取窗格" i], [aria-label*="Reading Pane" i], [role="main"]') as HTMLElement | null) ||
            document.body;
          addCodes(pane?.innerText || '');
        } catch {}
      }

      return Array.from(found);
    });
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

export async function snapshotOutlookBaselineInPage(page: Page): Promise<OutlookOtpBaseline> {
  const baseline = new Set(await collectOutlookCodesInPage(page));
  return { baselineCodes: baseline };
}

/** 点击微软新旧登录页的主提交按钮（先按常见选择器找可见元素，再按“下一步/验证/登录”按钮文案兜底，避免 .first() 命中隐藏元素或新版 Fluent 按钮非 type="submit"） */
async function clickMicrosoftPrimaryButton(page: Page, fallbackInput?: ReturnType<Page['locator']>): Promise<boolean> {
  const selectors = [
    '#idSubmit_SAOTCC_Continue:visible',
    '#idSIButton9:visible',
    'button[data-testid="primaryButton"]:visible',
    'button[type="submit"]:visible',
    'input[type="submit"]:visible',
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      const disabled = await loc.isDisabled().catch(() => false);
      if (!disabled) {
        await loc.click({ timeout: 5_000 }).catch(() => {});
        return true;
      }
    }
  }
  const roleBtn = page
    .getByRole('button', { name: /^(下一步|验证|登录|继续|提交|确定|Next|Verify|Sign in|Continue|Submit)$/i })
    .first();
  if (await roleBtn.isVisible().catch(() => false)) {
    const disabled = await roleBtn.isDisabled().catch(() => false);
    if (!disabled) {
      await roleBtn.click({ timeout: 5_000 }).catch(() => {});
      return true;
    }
  }
  // DOM 兜底：匹配任意可见 button / [role="button"] / input[type="submit"]
  const domClicked = await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el) return false;
        const h = el as HTMLElement;
        if (h.getAttribute('aria-hidden') === 'true' || h.closest('[aria-hidden="true"], .moveOffScreen')) return false;
        if ((h as HTMLButtonElement).disabled) return false;
        const st = getComputedStyle(h);
        if (st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity || '1') <= 0.05) return false;
        const r = h.getBoundingClientRect();
        return r.width > 20 && r.height > 20 && r.right > 0 && r.bottom > 0;
      };
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')).filter(isVis);
      const hit = btns.find((el) => {
        const t = (el.innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim();
        return /^(下一步|验证|登录|继续|提交|确定|Next|Verify|Sign in|Continue|Submit)$/i.test(t);
      });
      if (hit) {
        hit.click();
        return true;
      }
      return false;
    })
    .catch(() => false);
  if (domClicked) return true;

  if (fallbackInput) {
    await fallbackInput.press('Enter').catch(() => {});
  }
  return false;
}

export interface OutlookLoginOptions {
  /** 遇到人机验证/需人工交互时暂停等待人工完成，而不是立即抛错终止（独立 Chrome 登录模式启用） */
  waitForManualOnCaptcha?: boolean;
  callbacks?: LoginCallbacks;
}

const MICROSOFT_PASSKEY_BLOCK_INIT_SCRIPT = () => {
  const host = String(location.hostname || '').toLowerCase();
  if (!/(^|\.)(live\.com|microsoftonline\.com|microsoft\.com)$/i.test(host)) return;
  try {
    const pkc = (window as any).PublicKeyCredential;
    if (pkc) {
      Object.defineProperty(pkc, 'isUserVerifyingPlatformAuthenticatorAvailable', {
        configurable: true,
        value: () => Promise.resolve(false),
      });
      Object.defineProperty(pkc, 'isConditionalMediationAvailable', {
        configurable: true,
        value: () => Promise.resolve(false),
      });
    }
  } catch {}
  try {
    const creds = navigator.credentials as any;
    if (creds && !creds.__hedraPasskeyBlocked) {
      creds.__hedraPasskeyBlocked = true;
      if (typeof creds.create === 'function') {
        const origCreate = creds.create.bind(creds);
        creds.create = function (options: any) {
          if (options && options.publicKey) {
            return Promise.reject(
              new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'),
            );
          }
          return origCreate(options);
        };
      }
      if (typeof creds.get === 'function') {
        const origGet = creds.get.bind(creds);
        creds.get = function (options: any) {
          if (options && options.publicKey) {
            return Promise.reject(
              new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'),
            );
          }
          return origGet(options);
        };
      }
    }
  } catch {}
};

const passkeyInitInstalledPages = new WeakSet<Page>();

/**
 * Chrome(Playwright) 自动登录 Outlook 并就绪收件箱，返回已有 6 位数字基线。
 * 支持微软新旧两套登录页、自动切密码登录、TOTP 2FA、自动跳过“保持登录/保护账户/通行密钥/隐私”弹窗。
 * 默认遇到真人验证/账号锁定/必须绑定手机时立即抛错；传 waitForManualOnCaptcha 时会暂停高亮等待人工完成验证。
 */
export async function ensureOutlookReadyAndSnapshot(
  outlookPage: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  onStatus?: (msg: string) => void,
  options?: OutlookLoginOptions,
): Promise<OutlookOtpBaseline> {
  const email = String(accountInfo.email || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  const password = String(accountInfo.password || '');
  const twoFactorCode = String(accountInfo.twoFactorCode || '').trim();
  const waitForManualOnCaptcha = Boolean(options?.waitForManualOnCaptcha);
  const callbacks = options?.callbacks;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Outlook 账号邮箱格式无效：请检查是否含有隐藏字符或缺少 @');
  }

  // 屏蔽微软登录页触发 Chrome 原生「选择保存通行密钥的位置」及 macOS 原生「保存通行密钥?」系统弹窗（等效于自动点取消）
  if (!passkeyInitInstalledPages.has(outlookPage)) {
    passkeyInitInstalledPages.add(outlookPage);
    await outlookPage.addInitScript(MICROSOFT_PASSKEY_BLOCK_INIT_SCRIPT).catch(() => {});
  }
  await outlookPage.evaluate(MICROSOFT_PASSKEY_BLOCK_INIT_SCRIPT).catch(() => {});
  const webAuthnCdp = await outlookPage.context().newCDPSession(outlookPage).catch(() => null);
  if (webAuthnCdp) {
    await webAuthnCdp.send('WebAuthn.enable', { enableUI: false } as any).catch(() => {});
  }

  try {
  onStatus?.('正在打开 Outlook 邮箱登录…');
  await outlookPage.goto(OUTLOOK_OWA_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await sleep(1.5);

  let deadline = Date.now() + 95_000;
  let landingRedirectCount = 0;
  let lastLandingRedirectAt = 0;
  let emailSubmitCount = 0;
  let lastEmailSubmitAt = 0;
  let passwordSubmitted = false;
  let totpSubmittedCount = 0;
  let lastTotpSubmitAt = 0;

  while (Date.now() < deadline) {
    if (!isBrowserConnected(browser) || outlookPage.isClosed()) {
      throw new BrowserDisconnectedError();
    }

    const url = outlookPage.url();
    if (await isOutlookMailboxReadyInPage(outlookPage)) {
      // 等待邮件列表初步渲染后再次校验，防止页面在跳转前被误判
      await sleep(1.5);
      if (await isOutlookMailboxReadyInPage(outlookPage)) {
        const baseline = new Set(await collectOutlookCodesInPage(outlookPage));
        renderLog(`[Outlook] ${email} 已进入收件箱，基线数字 ${baseline.size} 个`, 'info');
        return { baselineCodes: baseline };
      }
    }

    // 微软未登录访问 outlook.live.com/owa/?nlp=1 时会先经过 outlook.live.com/mail/ 空壳页，
    // 再跳到 microsoft.com 的 Outlook 产品宣传页；需直接跳转到官方登录入口（go.microsoft.com/fwlink/p/?linkid=2125442 → login.microsoftonline.com）
    if (isOutlookLandingPageUrl(url) && landingRedirectCount < 3 && Date.now() - lastLandingRedirectAt > 8_000) {
      landingRedirectCount += 1;
      lastLandingRedirectAt = Date.now();
      onStatus?.('检测到 Outlook 宣传页，正在直达微软登录页…');
      await outlookPage.goto(OUTLOOK_DIRECT_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(2.2);
      continue;
    }

    const state = await outlookPage
      .evaluate(() => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el) return false;
          const h = el as HTMLElement;
          if (h.getAttribute('aria-hidden') === 'true') return false;
          if (h.classList.contains('moveOffScreen')) return false;
          if (h.closest('[aria-hidden="true"], .moveOffScreen')) return false;
          if (h.tagName === 'INPUT' && ((h as HTMLInputElement).disabled || h.tabIndex === -1)) return false;
          const st = getComputedStyle(h);
          if (st.visibility === 'hidden' || st.display === 'none') return false;
          if (parseFloat(st.opacity || '1') <= 0.05) return false;
          if (st.position !== 'fixed' && h.offsetParent === null) return false;
          const r = h.getBoundingClientRect();
          return r.width > 4 && r.height > 4 && r.right > 0 && r.bottom > 0;
        };
        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
        const emailInput = Array.from(
          document.querySelectorAll('input[name="loginfmt"], input#i0116, input#usernameEntry, input[type="email"]'),
        ).find(isVis) as HTMLInputElement | undefined;
        const pwdInput = Array.from(
          document.querySelectorAll('input[name="passwd"], input#i0118, input#passwordEntry, input[type="password"]'),
        ).find(isVis) as HTMLInputElement | undefined;
        let otcInput = Array.from(
          document.querySelectorAll(
            'input[name="otc"]:not([type="hidden"]), input#idTxtBx_SAOTCC_OTC:not([type="hidden"]), input#otc-confirmation-input:not([type="hidden"]), input[autocomplete="one-time-code"]:not([type="hidden"]), input[data-testid="otcInput"]:not([type="hidden"])',
          ),
        ).find(isVis) as HTMLInputElement | undefined;
        // 微软新版 Fluent UI 的 2FA 页面把 name="otc" / #otc-confirmation-input 设为 type="hidden"，
        // 真正可见的输入框是动态 id（如 floatingLabelInput5、class="fui-Input__input"、type="text"）
        if (!otcInput && !emailInput && !pwdInput) {
          const hasHiddenOtc = Boolean(
            document.querySelector('input[name="otc"][type="hidden"], input#otc-confirmation-input[type="hidden"]'),
          );
          const isOtcPromptText =
            /输入验证器应用生成的代码|验证器应用.*代码|输入.*验证.*代码|code from your authenticator|authenticator app.*code|enter.*verification code|enter code/i.test(
              `${document.title || ''} ${bodyText}`,
            );
          if (hasHiddenOtc || isOtcPromptText) {
            otcInput = Array.from(
              document.querySelectorAll(
                'input[id^="floatingLabelInput"], input.fui-Input__input, input[type="text"], input[type="tel"], input[type="number"]',
              ),
            ).find(isVis) as HTMLInputElement | undefined;
          }
        }

        const hasCaptcha = Boolean(
          document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="captcha"], #hipTemplateContainer, #enforcementFrame') ||
            /拼图|puzzle|press and hold|按住|解决此难题|证明你不是机器人|human verification/i.test(bodyText),
        );
        const isLocked =
          /帐户已被锁定|account has been locked|已被暂停|temporarily suspended|帐户存在异常|unusual activity/i.test(
            bodyText,
          );
        const tooManyAttempts =
          /尝试登录的次数过多|嘗試登入的次數過多|尝试次数过多|too many times with an incorrect|too many sign-in attempts/i.test(
            bodyText,
          );
        const wrongPassword =
          !tooManyAttempts &&
          /帐户或密码不正确|帳戶或密碼不正確|password is incorrect|输入正确的密码|輸入正確的密碼|your account or password is incorrect/i.test(
            bodyText,
          );
        const noSuchAccount =
          /该\s*Microsoft\s*帐户不存在|account doesn.?t exist|we couldn.?t find an account/i.test(bodyText);
        const wrongTotp =
          /输入的代码无效|code didn.?t work|验证码不正确|代码不正确|incorrect code|please enter the 6-digit code/i.test(bodyText);
        const hasSignInPromoLink = Boolean(
          document.querySelector('a[href*="linkid=2125442" i]'),
        );
        const hasSwitchToPassword = Array.from(
          document.querySelectorAll('button, a, [role="button"], [role="link"]'),
        )
          .filter(isVis)
          .some((el) => /改用密码|使用密码登录|Use your password|Sign in with password/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));

        return {
          bodyText: bodyText.slice(0, 1200),
          hasEmailInput: Boolean(emailInput),
          emailValue: emailInput ? String(emailInput.value || '').trim() : '',
          hasPwdInput: Boolean(pwdInput),
          hasOtcInput: Boolean(otcInput),
          otcValue: otcInput ? String(otcInput.value || '').trim() : '',
          hasCaptcha,
          isLocked,
          tooManyAttempts,
          wrongPassword,
          noSuchAccount,
          wrongTotp,
          hasSignInPromoLink,
          hasSwitchToPassword,
        };
      })
      .catch(() => null);

    if (!state) {
      await sleep(0.8);
      continue;
    }

    if (
      state.hasSignInPromoLink &&
      !state.hasEmailInput &&
      !state.hasPwdInput &&
      landingRedirectCount < 3 &&
      Date.now() - lastLandingRedirectAt > 8_000
    ) {
      landingRedirectCount += 1;
      lastLandingRedirectAt = Date.now();
      onStatus?.('检测到 Outlook 宣传页登录按钮，正在进入微软登录页…');
      await outlookPage.goto(OUTLOOK_DIRECT_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(2.2);
      continue;
    }

    if (state.noSuchAccount) {
      throw new Error(`Outlook 账号不存在：${email}`);
    }
    if (state.tooManyAttempts) {
      throw new Error(`Outlook 登录尝试次数过多（微软临时风控限流，建议稍等或换 IP 后重试）：${email}`);
    }
    if (state.wrongPassword) {
      throw new Error(`Outlook 密码不正确（已停止重试防锁号）：${email}`);
    }
    if (state.isLocked) {
      throw new Error(`Outlook 账号被锁定或风控，需要人工处理：${email}`);
    }
    if (state.hasCaptcha) {
      if (!waitForManualOnCaptcha) {
        throw new Error(`Outlook 出现真人验证，请手动完成后继续：${email}`);
      }
      onStatus?.('Outlook 出现真人验证，等待人工完成…');
      await callbacks?.onWaitingForActions?.('Outlook 出现真人验证，请在浏览器窗口手动完成验证');
      try {
        await bringToFront(outlookPage, email);
        await addHighlightBorder(outlookPage);
      } catch {
        // 忽略窗口置顶或边框注入异常
      }
      while (true) {
        if (!isBrowserConnected(browser) || outlookPage.isClosed()) {
          throw new BrowserDisconnectedError();
        }
        if (await isOutlookMailboxReadyInPage(outlookPage)) {
          break;
        }
        const stillCaptcha = await outlookPage
          .evaluate(() => {
            const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
            return Boolean(
              document.querySelector(
                'iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="captcha"], #hipTemplateContainer, #enforcementFrame',
              ) || /拼图|puzzle|press and hold|按住|解决此难题|证明你不是机器人|human verification/i.test(bodyText),
            );
          })
          .catch(() => false);
        if (!stillCaptcha) {
          break;
        }
        await sleep(1.2);
      }
      try {
        await removeHighlightBorder(outlookPage);
      } catch {
        // 忽略页面已跳转导致的清理失败
      }
      await callbacks?.onResumed?.('真人验证已通过，继续登录 Outlook…');
      deadline = Date.now() + 95_000;
      await sleep(1.0);
      continue;
    }

    // 1. 邮箱输入页
    if (state.hasEmailInput && !state.hasPwdInput && !state.hasOtcInput) {
      const canSubmitEmail =
        emailSubmitCount === 0 ||
        (emailSubmitCount < 3 && Date.now() - lastEmailSubmitAt > 6_000);
      if (canSubmitEmail) {
        const emailLoc = outlookPage
          .locator(
            'input[name="loginfmt"]:not(.moveOffScreen):not([aria-hidden="true"]), input#i0116:not(.moveOffScreen):not([aria-hidden="true"]), input#usernameEntry:not(.moveOffScreen), input[type="email"]:not(.moveOffScreen):not([aria-hidden="true"])',
          )
          .first();
        if (state.emailValue.toLowerCase() !== email.toLowerCase()) {
          await emailLoc.fill(email).catch(() => {});
          await sleep(0.35);
        }
        await clickMicrosoftPrimaryButton(outlookPage, emailLoc);
        emailSubmitCount += 1;
        lastEmailSubmitAt = Date.now();
        onStatus?.('Outlook 已提交邮箱…');
        await sleep(1.8);
        continue;
      }
    }

    // 2. 密码输入页
    if (state.hasPwdInput) {
      if (!password) {
        throw new Error(`Outlook 需要密码登录，但账号未配置密码：${email}`);
      }
      if (!passwordSubmitted) {
        const pwdLoc = outlookPage
          .locator(
            'input[name="passwd"]:not(.moveOffScreen):not([aria-hidden="true"]), input#i0118:not(.moveOffScreen):not([aria-hidden="true"]), input#passwordEntry:not(.moveOffScreen), input[type="password"]:not(.moveOffScreen):not([aria-hidden="true"])',
          )
          .first();
        const filled = await pwdLoc
          .fill(password)
          .then(() => true)
          .catch(() => false);
        if (filled) {
          await sleep(0.35);
          await clickMicrosoftPrimaryButton(outlookPage, pwdLoc);
          passwordSubmitted = true;
          onStatus?.('Outlook 已提交密码…');
          await sleep(2.0);
          continue;
        }
      }
    }

    // 3. 2FA 验证码输入页（若尚未提交密码且页面提供“改用密码”，优先走下方步骤 4 切换密码登录）
    if (state.hasOtcInput && (!state.hasSwitchToPassword || passwordSubmitted)) {
      if (!twoFactorCode) {
        throw new Error(`Outlook 需要二步验证，但该账号未填写 2FA 密钥：${email}`);
      }
      if (totpSubmittedCount === 0 || (state.wrongTotp && totpSubmittedCount < 2)) {
        if (totpSubmittedCount > 0) {
          // 防止连续用同一个 30s 窗口的码
          await sleep(3.0);
        }
        const code = await computeSafeTotp(twoFactorCode);
        const explicitOtcLoc = outlookPage
          .locator(
            'input[name="otc"]:not([type="hidden"]):visible, input#idTxtBx_SAOTCC_OTC:not([type="hidden"]):visible, input#otc-confirmation-input:not([type="hidden"]):visible, input[autocomplete="one-time-code"]:not([type="hidden"]):visible, input[data-testid="otcInput"]:not([type="hidden"]):visible',
          )
          .first();
        const fluentOtcLoc = outlookPage
          .locator(
            'input[id^="floatingLabelInput"]:visible, input.fui-Input__input:visible, input[type="text"]:visible, input[type="tel"]:visible, input[type="number"]:visible',
          )
          .first();
        const otcLoc = (await explicitOtcLoc.isVisible().catch(() => false)) ? explicitOtcLoc : fluentOtcLoc;
        const filledOtc = await otcLoc
          .fill(code)
          .then(() => true)
          .catch(() => false);
        if (!filledOtc) {
          await sleep(0.8);
          continue;
        }
        await sleep(0.35);
        // 顺手勾选“不再在此设备上询问”
        const trustChk = outlookPage
          .locator('#idChkBx_SAOTCC_TD:visible, #trusted-device-checkbox:visible, input[name="AddTD"]:visible, input[name="DontShowAgain"]:visible, input[type="checkbox"]:visible')
          .first();
        if (await trustChk.isVisible().catch(() => false)) {
          const checked = await trustChk.isChecked().catch(() => true);
          if (!checked) await trustChk.click().catch(() => {});
        }
        await clickMicrosoftPrimaryButton(outlookPage, otcLoc);
        totpSubmittedCount += 1;
        lastTotpSubmitAt = Date.now();
        onStatus?.(`Outlook 已填入 2FA 动态码 (${code})…`);
        await sleep(2.2);
        continue;
      } else if (
        totpSubmittedCount > 0 &&
        !state.wrongTotp &&
        /^\d{6}$/.test(state.otcValue || '') &&
        Date.now() - lastTotpSubmitAt > 4_000 &&
        Date.now() - lastTotpSubmitAt < 20_000
      ) {
        // 已填入 6 位码但按钮未成功触发提交时，补点一次主提交按钮
        await clickMicrosoftPrimaryButton(outlookPage);
        lastTotpSubmitAt = Date.now();
        onStatus?.('Outlook 补点 2FA 下一步按钮…');
        await sleep(2.0);
        continue;
      }
    }

    // 4. 自动点击各类中间切换页与微软登录后连环弹窗
    const clickedAction = await outlookPage
      .evaluate((targetEmail: string) => {
        const isVis = (el: Element | null): el is HTMLElement => {
          if (!el) return false;
          const h = el as HTMLElement;
          if (h.getAttribute('aria-hidden') === 'true') return false;
          if (h.classList.contains('moveOffScreen')) return false;
          if (h.closest('[aria-hidden="true"], .moveOffScreen')) return false;
          const st = getComputedStyle(h);
          if (st.visibility === 'hidden' || st.display === 'none') return false;
          if (parseFloat(st.opacity || '1') <= 0.05) return false;
          if (st.position !== 'fixed' && h.offsetParent === null) return false;
          const r = h.getBoundingClientRect();
          return r.width > 4 && r.height > 4 && r.right > 0 && r.bottom > 0;
        };
        const clickEl = (el: HTMLElement | null | undefined, tag: string): string => {
          if (!el) return '';
          el.click();
          return tag;
        };
        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
        const clickables = Array.from(
          document.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"], [role="link"]'),
        ).filter(isVis);
        const findByRe = (re: RegExp) =>
          clickables.find((el) => {
            const t = (el.innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim();
            return re.test(t);
          });

        // 0. 微软账号选择器（Pick an account / 选择帐户）：优先点击目标邮箱卡片，其次点“使用其他帐户”
        if (/选择帐户|选择一个帐户|Pick an account|Choose an account/i.test(bodyText)) {
          const emailLower = targetEmail.toLowerCase();
          const tiles = Array.from(
            document.querySelectorAll('#tilesHolder [role="button"], .table[role="button"], [data-test-id]'),
          ).filter(isVis);
          const matchingTile = tiles.find((el) => {
            const dt = (el.getAttribute('data-test-id') || '').trim().toLowerCase();
            const txt = (el.innerText || '').trim().toLowerCase();
            return dt === emailLower || txt.includes(emailLower);
          });
          if (matchingTile) return clickEl(matchingTile, 'pick_account_tile');
          const otherTile = document.querySelector('#otherTile');
          if (isVis(otherTile)) return clickEl(otherTile, 'pick_other_account');
        }

        // A. 选择验证器 6 位动态码（PhoneAppOTP）
        const phoneAppOtp = document.querySelector('[data-value="PhoneAppOTP"]');
        if (isVis(phoneAppOtp)) return clickEl(phoneAppOtp, 'select_PhoneAppOTP');

        // B. 微软默认推 Passkey / 备用邮箱代码 / Authenticator 推送 -> 切回“改用密码”或“使用验证器代码”
        if (/使用密码|Use your password|改用密码/i.test(bodyText)) {
          const btn = findByRe(/^(改用密码|使用密码|使用密码登录|Use your password|Sign in with password)$/i) ||
            findByRe(/改用密码|Use your password/i);
          if (btn) return clickEl(btn, 'switch_to_password');
        }
        if (/验证器应用.*代码|verification code from|使用验证代码|Use a verification code/i.test(bodyText)) {
          const btn = findByRe(/验证器应用.*代码|使用验证代码|Use a verification code|Enter a code/i);
          if (btn) return clickEl(btn, 'switch_to_totp');
        }
        if (/其他登录方式|Other ways to sign in|我目前无法使用|I can.?t use my Microsoft Authenticator|使用其他验证选项/i.test(bodyText)) {
          const btn = findByRe(/其他登录方式|Other ways to sign in|我目前无法使用|I can.?t use my|使用其他验证选项|Sign in another way/i);
          if (btn) return clickEl(btn, 'other_signin_way');
        }

        // C. “帮助我们保护你的帐户” -> 暂时跳过
        const skipEl = document.querySelector('#iShowSkip');
        if (isVis(skipEl)) return clickEl(skipEl, 'skip_protect');
        if (/保护你的帐户|protect your account|安全信息|security info/i.test(bodyText)) {
          const btn = findByRe(/暂时跳过|以后再说|Skip for now|Ask later|稍后/i);
          if (btn) return clickEl(btn, 'skip_protect_text');
        }

        // D. 通行密钥 / Passkey 推广弹窗 -> 取消/跳过
        if (/通行密钥|通行金鑰|passkey|人脸、指纹或\s*PIN|臉部、指紋或\s*PIN|faster way to sign in|更快地登录|更快速地登入|使用你的面容|face, fingerprint|安全密钥|安全金鑰/i.test(bodyText)) {
          const btn = findByRe(/^(取消|跳过|跳過|以后再说|以後再說|暂不|暫不|暂时跳过|暫時跳過|不，谢谢|不，謝謝|稍后|稍後|Cancel|Skip|Skip for now|Not now|No thanks)$/i);
          if (btn) return clickEl(btn, 'dismiss_passkey');
        }

        // E. 保持登录状态？ -> 是
        if (/保持登录状态|保持登入狀態|Stay signed in|Keep me signed in|无需每次都登录|無需每次都登入/i.test(bodyText)) {
          const yesBtn =
            Array.from(
              document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]'),
            ).find(isVis) || findByRe(/^(是|Yes|继续|繼續|Continue)$/i);
          if (yesBtn && isVis(yesBtn)) return clickEl(yesBtn, 'stay_signed_in_yes');
        }

        // F. 服务协议更新（/tou/accrue）/ 隐私声明 / 欢迎弹窗 -> 下一步 / 继续 / 确定（仅在没有登录输入框时触发，避免误点登录页底部“隐私与Cookie”附近的“下一步”）
        const isTouPage = /\/tou\/accrue/i.test(String(location.href || ''));
        const hasAnyFormInput = Array.from(
          document.querySelectorAll('input[type="email"], input[type="password"], input[name="loginfmt"], input[name="passwd"], input[name="otc"]:not([type="hidden"]), input[id^="floatingLabelInput"], input.fui-Input__input'),
        ).some(isVis);
        if (
          !hasAnyFormInput &&
          (isTouPage ||
            /你的隐私|您的隱私|your privacy|Microsoft 帐户的新功能|Microsoft 帳戶的新功能|我们即将更新|我們即將更新|更新了.*Microsoft\s*服务协议|更新了.*Microsoft\s*服務合約|Microsoft\s*Services\s*Agreement|更新了我们的条款|updated our terms|updating our terms|服务协议|服務合約|帮助改进/i.test(
              bodyText,
            ))
        ) {
          const btn =
            Array.from(
              document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]'),
            ).find(isVis) || findByRe(/^(下一步|继续|繼續|确定|確定|接受|同意|Next|Continue|OK|Accept|Agree)$/i);
          if (btn) return clickEl(btn, isTouPage ? 'accept_tou_next' : 'accept_privacy');
        }

        return '';
      }, email)
      .catch(() => '');

    if (clickedAction) {
      onStatus?.(`Outlook 自动处理步骤：${clickedAction}`);
      await sleep(1.6);
      continue;
    }

    await sleep(1.0);
  }

  throw new Error(`Outlook 登录超时（95秒未进入收件箱），请手动检查：${email}`);
  } finally {
    if (webAuthnCdp) {
      await webAuthnCdp.send('WebAuthn.disable').catch(() => {});
      await webAuthnCdp.detach().catch(() => {});
    }
  }
}

/**
 * 尝试自动点过微软登录后的常见中间提示页（服务协议更新 / 保持登录状态「是」/ 通行密钥跳过 / 保护账户跳过 / 隐私提示）。
 * 既供主登录循环调用，也供人工接力等待期间复用（人工过完验证后自动帮点后续「下一步 / 是」）。
 */
export async function tryClickOutlookPostLoginPrompt(page: Page): Promise<string> {
  if (page.isClosed()) return '';
  const url = page.url();
  if (!/^https?:\/\/([^/]*\.)?(live\.com|microsoftonline\.com|microsoft\.com)\//i.test(url)) {
    return '';
  }

  return await page
    .evaluate(() => {
      const isVis = (el: Element | null): el is HTMLElement => {
        if (!el) return false;
        const h = el as HTMLElement;
        if (h.getAttribute('aria-hidden') === 'true') return false;
        if (h.classList.contains('moveOffScreen')) return false;
        if (h.closest('[aria-hidden="true"], .moveOffScreen')) return false;
        if ((h as HTMLButtonElement).disabled) return false;
        const st = getComputedStyle(h);
        if (st.visibility === 'hidden' || st.display === 'none') return false;
        if (parseFloat(st.opacity || '1') <= 0.05) return false;
        if (st.position !== 'fixed' && h.offsetParent === null) return false;
        const r = h.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && r.right > 0 && r.bottom > 0;
      };
      const clickEl = (el: HTMLElement | null | undefined, tag: string): string => {
        if (!el) return '';
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
          try {
            el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }));
          } catch {}
        }
        el.click();
        return tag;
      };
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
      const clickables = Array.from(
        document.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"], [role="link"]'),
      ).filter(isVis);
      const findByRe = (re: RegExp) =>
        clickables.find((el) => {
          const t = (el.innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim();
          return re.test(t);
        });

      const hasAnyFormInput = Array.from(
        document.querySelectorAll(
          'input[type="email"], input[type="password"], input[name="loginfmt"], input[name="passwd"], input[name="otc"]:not([type="hidden"]), input[id^="floatingLabelInput"], input.fui-Input__input',
        ),
      ).some(isVis);
      if (hasAnyFormInput) return '';

      // 保护你的帐户 -> 暂时跳过
      const skipEl = document.querySelector('#iShowSkip');
      if (isVis(skipEl)) return clickEl(skipEl, 'skip_protect');
      if (/保护你的帐户|保護您的帳戶|protect your account|安全信息|安全資訊|security info/i.test(bodyText)) {
        const btn = findByRe(/暂时跳过|暫時跳過|以后再说|以後再說|Skip for now|Ask later|稍后|稍後/i);
        if (btn) return clickEl(btn, 'skip_protect_text');
      }

      // 通行密钥 -> 取消/跳过
      if (/通行密钥|通行金鑰|passkey|人脸、指纹或\s*PIN|臉部、指紋或\s*PIN|faster way to sign in|更快地登录|更快速地登入|使用你的面容|face, fingerprint|安全密钥|安全金鑰/i.test(bodyText)) {
        const btn = findByRe(/^(取消|跳过|跳過|以后再说|以後再說|暂不|暫不|暂时跳过|暫時跳過|不，谢谢|不，謝謝|稍后|稍後|Cancel|Skip|Skip for now|Not now|No thanks)$/i);
        if (btn) return clickEl(btn, 'dismiss_passkey');
      }

      // 保持登录状态？ -> 是
      if (/保持登录状态|保持登入狀態|Stay signed in|Keep me signed in|无需每次都登录|無需每次都登入/i.test(bodyText)) {
        const yesBtn =
          Array.from(
            document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]'),
          ).find(isVis) || findByRe(/^(是|Yes|继续|繼續|Continue)$/i);
        if (yesBtn && isVis(yesBtn)) return clickEl(yesBtn, 'stay_signed_in_yes');
      }

      // 服务协议更新（/tou/accrue）/ 隐私声明 -> 下一步
      const isTouPage = /\/tou\/accrue/i.test(String(location.href || ''));
      if (
        isTouPage ||
        /你的隐私|您的隱私|your privacy|Microsoft 帐户的新功能|Microsoft 帳戶的新功能|我们即将更新|我們即將更新|更新了.*Microsoft\s*服务协议|更新了.*Microsoft\s*服務合約|Microsoft\s*Services\s*Agreement|更新了我们的条款|updated our terms|updating our terms|服务协议|服務合約|帮助改进/i.test(
          bodyText,
        )
      ) {
        const btn =
          Array.from(
            document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]'),
          ).find(isVis) || findByRe(/^(下一步|继续|繼續|确定|確定|接受|同意|Next|Continue|OK|Accept|Agree)$/i);
        if (btn) return clickEl(btn, isTouPage ? 'accept_tou_next' : 'accept_privacy');
      }

      return '';
    })
    .catch(() => '');
}

/**
 * 在已进入的 Outlook Web 收件箱中轮询提取最新 Meta/Muse 6 位验证码。
 * 自动优先读列表预览，再点开阅读窗格；定时在「收件箱(焦点) ↔ 收件箱(其他) ↔ 垃圾邮件」之间轮换巡检。
 */
export async function pollLatestMetaOtpFromOutlook(
  outlookPage: Page,
  musePage: Page,
  browser: Browser,
  baseline: OutlookOtpBaseline,
  timeoutSec = 95,
  targetEmail?: string,
): Promise<string> {
  const deadline = Date.now() + timeoutSec * 1000;
  // 0 = 收件箱(焦点), 1 = 收件箱(其他 / Other), 2 = 垃圾邮件(Junk)
  let viewPhase = 0;
  let lastFolderSwitchAt = Date.now();
  let resendAttempted = false;
  const startedAt = Date.now();
  const normalizedTargetEmail = String(targetEmail || '').trim().toLowerCase();

  while (Date.now() < deadline) {
    if (!isBrowserConnected(browser) || outlookPage.isClosed()) {
      throw new BrowserDisconnectedError();
    }

    const code = await outlookPage
      .evaluate(async ({ baseArr, targetEmailLower }: { baseArr: string[]; targetEmailLower: string }) => {
        const baseSet = new Set(baseArr);
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const targetLocal = targetEmailLower.includes('@') ? targetEmailLower.split('@')[0] : '';
        const targetPrefix = targetLocal.slice(0, Math.min(targetLocal.length, 8));
        // 多别名共享同一 Outlook 收件箱时，必须核对收件人（如「此邮件发给 xxx@outlook.com」）防止不同别名互相串码
        const checkPreviewRecipient = (txt: string): 'match' | 'mismatch' | 'unknown' => {
          if (!targetEmailLower) return 'match';
          const low = String(txt || '').toLowerCase();
          if (low.includes(targetEmailLower)) return 'match';
          const sentToMatch = low.match(/(?:此邮件发给|此電子郵件已傳送給|此邮件发送给|sent to)\s+([a-z0-9._%+-]{4,}(?:@[a-z0-9.-]+)?)/i);
          if (sentToMatch) {
            const rec = sentToMatch[1].trim();
            if (rec === targetEmailLower) return 'match';
            if (!rec.includes('@') && targetLocal && (targetLocal.startsWith(rec) || (targetPrefix.length >= 5 && rec.startsWith(targetPrefix)))) {
              return 'match';
            }
            return 'mismatch';
          }
          const otherEmails = low.match(/[a-z0-9._%+-]+@(?:outlook|hotmail|live|msn)\.[a-z0-9.-]+/gi) || [];
          if (otherEmails.length > 0) {
            return otherEmails.some((e) => e.toLowerCase() === targetEmailLower) ? 'match' : 'mismatch';
          }
          return 'unknown';
        };
        const checkPaneRecipient = (paneText: string): boolean => {
          if (!targetEmailLower) return true;
          const low = String(paneText || '').toLowerCase();
          if (low.includes(targetEmailLower)) return true;
          // 阅读窗格里出现了其他邮箱或“此邮件发给 其他人”，明确拒绝
          const sentToMatch = low.match(/(?:此邮件发给|此電子郵件已傳送給|此邮件发送给|sent to)\s+([a-z0-9._%+-]{4,}(?:@[a-z0-9.-]+)?)/i);
          if (sentToMatch) {
            const rec = sentToMatch[1].trim();
            return rec === targetEmailLower || (!rec.includes('@') && targetLocal.startsWith(rec));
          }
          const otherEmails = low.match(/[a-z0-9._%+-]+@(?:outlook|hotmail|live|msn)\.[a-z0-9.-]+/gi) || [];
          if (otherEmails.length > 0) {
            return otherEmails.some((e) => e.toLowerCase() === targetEmailLower);
          }
          return false;
        };
        const now = new Date();
        const curY = now.getFullYear();
        const curM = now.getMonth() + 1;
        const curD = now.getDate();
        const todayEpochDay = Math.floor(Date.UTC(curY, curM - 1, curD) / 86400000);
        const monthMap: Record<string, number> = {
          jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
          jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
        };
        const parseDateDiffDays = (str: string): number | null => {
          const s = String(str || '').trim();
          if (!s) return null;
          let y = curY;
          let m = 0;
          let d = 0;
          const ymd = s.match(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})/);
          if (ymd) {
            y = Number(ymd[1]); m = Number(ymd[2]); d = Number(ymd[3]);
          } else {
            const mdy = s.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
            if (mdy) {
              const a = Number(mdy[1]); const b = Number(mdy[2]); y = Number(mdy[3]);
              if (a === curM && b === curD) { m = a; d = b; }
              else if (a === curD && b === curM) { m = b; d = a; }
              else if (a > 12) { d = a; m = b; }
              else { m = a; d = b; }
            } else {
              const en1 = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?/i);
              const en2 = s.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,?\s*(\d{4}))?/i);
              if (en1) {
                m = monthMap[en1[1].toLowerCase().slice(0, 3)];
                d = Number(en1[2]);
                y = en1[3] ? Number(en1[3]) : curY;
              } else if (en2) {
                d = Number(en2[1]);
                m = monthMap[en2[2].toLowerCase().slice(0, 3)];
                y = en2[3] ? Number(en2[3]) : curY;
              } else {
                const md = s.match(/(?:^|\s)(\d{1,2})[\/月](\d{1,2})(?:日|\b)/);
                if (!md) return null;
                const a = Number(md[1]); const b = Number(md[2]);
                if (a === curM && b === curD) { m = a; d = b; }
                else if (a === curD && b === curM) { m = b; d = a; }
                else if (a > 12) { d = a; m = b; }
                else { m = a; d = b; }
              }
            }
          }
          if (!m || !d || m > 12 || d > 31) return null;
          const rowEpochDay = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
          return Math.abs(todayEpochDay - rowEpochDay);
        };
        const isPureTimeText = (txt: string): boolean => {
          const t = String(txt || '').trim();
          if (!t || /周|週|星期|mon|tue|wed|thu|fri|sat|sun|yesterday|昨天|昨日|\d+[\/\-月]\d+/i.test(t)) {
            return false;
          }
          return /^(?:(?:上午|下午|凌晨|中午|晚上|AM|PM)\s*)?\d{1,2}:\d{2}(?:\s*(?:AM|PM))?$/i.test(t);
        };
        // 严格校验：只抓今天的邮件（优先读 span[title]/time 完整日期，兼容邮箱时区与本机跨午夜 1 小时误差）
        const isRowFromToday = (row: HTMLElement): boolean => {
          const timeEls = Array.from(row.querySelectorAll('span[title], time')) as HTMLElement[];
          let parsedDiff: number | null = null;
          let hasPureTime = false;
          for (const el of timeEls) {
            const txt = (el.innerText || '').trim();
            if (isPureTimeText(txt)) hasPureTime = true;
            const title = el.getAttribute('title') || '';
            const diff = parseDateDiffDays(title);
            if (diff !== null) {
              parsedDiff = diff;
              break;
            }
          }
          if (parsedDiff !== null) {
            if (parsedDiff === 0) return true;
            // 仅当 Outlook 自身仍按“今天纯时间”显示且日期相差不超过 1 天时（跨零点时区差）放行
            if (parsedDiff === 1 && hasPureTime) return true;
            return false;
          }
          if (hasPureTime) return true;
          // 若无 span[title]，检查行内是否仅显示纯时间文本且不含星期/历史日期
          const aria = row.getAttribute('aria-label') || '';
          const ariaDiff = parseDateDiffDays(aria);
          if (ariaDiff !== null) return ariaDiff === 0;
          if (/(?:周|週|星期)[一二三四五六日天]|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Yesterday)\b|昨天|昨日/i.test(aria)) {
            return false;
          }
          return false;
        };

        const pickCode = (txt: string): string => {
          const s = String(txt || '');
          // 排除以 # 开头的颜色值（如 #503043），且只匹配独立 6 位数字
          const candidates: string[] = [];
          const re = /(^|[^#\d])(\d{6})(?!\d)/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(s)) !== null) {
            const c = m[2];
            if (!baseSet.has(c)) candidates.push(c);
          }
          if (candidates.length === 0) return '';
          // 优先返回紧邻验证码关键词附近的 6 位码
          const contextual = s.match(/(?:code|verification|verify|otp|验证码|驗證碼|代码|代碼)[^0-9]{0,40}(\d{6})(?!\d)/i);
          if (contextual && !baseSet.has(contextual[1])) return contextual[1];
          return candidates[0];
        };

        // 1. 扫邮件列表行（优先匹配 Meta / Muse / Verify / 验证码，且必须是今天的邮件）
        const rows = Array.from(
          document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'),
        ) as HTMLElement[];

        const relevantRows = rows.filter((el) => {
          const txt = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
          if (!/muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test(txt)) {
            return false;
          }
          return isRowFromToday(el);
        });

        // 先从预览摘要秒提（多别名共享收件箱时只接受收件人明确匹配 targetEmail 的行，直接跳过发给其他别名的行）
        const rowsToOpen: HTMLElement[] = [];
        for (const row of relevantRows.slice(0, 12)) {
          const txt = `${row.getAttribute('aria-label') || ''} ${row.innerText || ''}`;
          const recStatus = checkPreviewRecipient(txt);
          if (recStatus === 'mismatch') continue;
          if (recStatus === 'match') {
            const c = pickCode(txt);
            if (c) return c;
          }
          rowsToOpen.push(row);
        }

        // 点开最新匹配邮件读正文窗格（用 innerText 避开 CSS 色号，并校验完整收件人邮箱一致）
        for (const row of rowsToOpen.slice(0, 6)) {
          try {
            row.click();
            await wait(800);
            const readingPane =
              (document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="讀取窗格" i], [aria-label*="Reading Pane" i], [role="main"]') as HTMLElement | null) ||
              document.body;
            const paneText = readingPane?.innerText || '';
            if (
              /muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test(paneText) &&
              checkPaneRecipient(paneText)
            ) {
              const c = pickCode(paneText);
              if (c) return c;
            }
          } catch {}
        }

        // 兜底：仅当存在今天的匹配邮件或阅读窗格明确显示今天日期，且收件人匹配目标邮箱时才读取
        const mainEl = document.querySelector('[role="main"]') as HTMLElement | null;
        const mainText = (mainEl?.innerText || '').trim();
        const mainDateDiff = parseDateDiffDays(mainText.slice(0, 500));
        if (
          (rowsToOpen.length > 0 || mainDateDiff === 0) &&
          /muse|meta|verification|验证码|驗證碼/i.test(mainText) &&
          checkPaneRecipient(mainText)
        ) {
          const c = pickCode(mainText);
          if (c) return c;
        }

        return '';
      }, { baseArr: Array.from(baseline.baselineCodes), targetEmailLower: normalizedTargetEmail })
      .catch(() => '');

    if (code && /^\d{6}$/.test(code)) {
      const locLabel = viewPhase === 2 ? '（来自垃圾邮件）' : viewPhase === 1 ? '（来自收件箱·其他）' : '';
      renderLog(`[Outlook] 成功提取 6 位验证码：${code}${locLabel}`, 'success');
      return code;
    }

    // 每 7 秒在「收件箱(焦点) → 收件箱(其他/Other) → 垃圾邮件」之间切换巡检一次（Meta/Facebook 邮件常被分到「其他」或垃圾箱）
    if (Date.now() - lastFolderSwitchAt >= 7_000) {
      const nextPhase = (viewPhase + 1) % 3;
      const switched = await outlookPage
        .evaluate((phase: number) => {
          const clickVis = (el: HTMLElement | null | undefined): boolean => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            el.click();
            return true;
          };
          const findTabBtn = (re: RegExp, bannerRe?: RegExp): HTMLElement | undefined => {
            const btns = Array.from(document.querySelectorAll('button, [role="tab"]')) as HTMLElement[];
            return btns.find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.top > 360) return false;
              const t = (el.innerText || el.getAttribute('aria-label') || '').trim().split('\n')[0].trim();
              return re.test(t) || (bannerRe ? bannerRe.test(t) : false);
            });
          };
          const findFolderItem = (re: RegExp): HTMLElement | undefined => {
            const items = Array.from(document.querySelectorAll('[role="treeitem"], [data-folder-name], span, div')) as HTMLElement[];
            return items.find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.left > 340) return false;
              const t = (el.innerText || el.getAttribute('title') || el.getAttribute('data-folder-name') || '').trim().split('\n')[0].trim();
              return re.test(t);
            });
          };

          if (phase === 1) {
            // 切换到收件箱内的「其他 / Other」标签页
            return clickVis(findTabBtn(/^(其他|Other)$/i, /^其他(?:电子|電子)?(?:邮件|郵件)/i));
          }

          if (phase === 0) {
            // 重要：窄窗口下左侧文件夹栏默认收起，不能依赖先找到左侧「收件箱」才点「焦点」；
            // 优先直接点顶部的「焦点 / 焦點 / Focused」标签（或「焦點電子郵件」横幅），不在收件箱时再点左侧「收件箱」
            const inboxItem = findFolderItem(/^(收件箱|收件匣|Inbox)$/i);
            const focusTab = findTabBtn(/^(焦点|焦點|Focused)$/i, /^(?:焦点|焦點)(?:电子|電子)?(?:邮件|郵件)/i);
            if (focusTab) {
              return clickVis(focusTab);
            }
            if (clickVis(inboxItem)) {
              return true;
            }
            return false;
          }

          // phase === 2：切「垃圾邮件 / Junk Email」；若左侧文件夹栏被收起找不到垃圾邮件，先点开「焦点」避免卡死在「其他」标签
          const junkItem = findFolderItem(/^(垃圾邮件|垃圾电子邮件|垃圾郵件|垃圾電子郵件|Junk Email|Spam)$/i);
          if (clickVis(junkItem)) return true;
          const focusFallback = findTabBtn(/^(焦点|焦點|Focused)$/i, /^(?:焦点|焦點)(?:电子|電子)?(?:邮件|郵件)/i);
          if (clickVis(focusFallback)) return true;
          return false;
        }, nextPhase)
        .catch(() => false);
      viewPhase = nextPhase;
      lastFolderSwitchAt = Date.now();
      if (switched) {
        await sleep(1.5);
        continue;
      }
    }

    // 超过 48 秒未收到时，在 Muse 页自动点一次重新发送
    if (!resendAttempted && Date.now() - startedAt >= 48_000 && !musePage.isClosed()) {
      resendAttempted = true;
      await musePage
        .evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button, a')) as HTMLElement[];
          const resend = btns.find((b) => /resend|重新发送|重发/i.test((b.innerText || '').trim()));
          if (resend && !(resend as HTMLButtonElement).disabled) resend.click();
        })
        .catch(() => {});
    }

    await sleep(2.0);
  }

  throw new Error(`等待 Outlook 验证码超时（${timeoutSec}秒，已巡检收件箱与垃圾邮件）`);
}
