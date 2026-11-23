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
  return /^https?:\/\/(www\.)?microsoft\.com\/[^?#]*\/outlook/i.test(url);
}

function isOutlookMailboxUrl(url: string): boolean {
  // 排除 marketing/about 页面（如 /mail/about/）
  if (/\/mail\/about(\/|$|\?)/i.test(url)) return false;
  return /^https?:\/\/outlook\.(live|office|office365)\.com\/mail(\/|$|\?)|^https?:\/\/outlook\.cloud\.microsoft\/mail(\/|$|\?)/i.test(
    url,
  );
}

/** 提取页面里现有的 6 位数字基线，避免把旧邮件里的验证码误判成新验证码 */
async function collectOutlookCodesInPage(page: Page): Promise<string[]> {
  try {
    const res = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      const matches = text.match(/\b\d{6}\b/g) || [];
      return Array.from(new Set(matches));
    });
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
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

  onStatus?.('正在打开 Outlook 邮箱登录…');
  await outlookPage.goto(OUTLOOK_OWA_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await sleep(1.5);

  let deadline = Date.now() + 95_000;
  let landingRedirected = false;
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
    if (isOutlookMailboxUrl(url)) {
      // 等待邮件列表初步渲染
      await sleep(2.0);
      const baseline = new Set(await collectOutlookCodesInPage(outlookPage));
      renderLog(`[Outlook] ${email} 已进入收件箱，基线数字 ${baseline.size} 个`, 'info');
      return { baselineCodes: baseline };
    }

    // 微软未登录访问 outlook.live.com/owa/?nlp=1 时会先跳到 microsoft.com 的 Outlook 产品宣传页，
    // 需直接跳转到官方登录入口（go.microsoft.com/fwlink/p/?linkid=2125442 → login.microsoftonline.com）
    if (isOutlookLandingPageUrl(url) && !landingRedirected) {
      landingRedirected = true;
      onStatus?.('检测到 Outlook 宣传页，正在直达微软登录页…');
      await outlookPage.goto(OUTLOOK_DIRECT_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(1.8);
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
        const otcInput = Array.from(
          document.querySelectorAll(
            'input[name="otc"], input#idTxtBx_SAOTCC_OTC, input#otc-confirmation-input, input[autocomplete="one-time-code"], input[data-testid="otcInput"]',
          ),
        ).find(isVis) as HTMLInputElement | undefined;

        const hasCaptcha = Boolean(
          document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="captcha"], #hipTemplateContainer, #enforcementFrame') ||
            /拼图|puzzle|press and hold|按住|解决此难题|证明你不是机器人|human verification/i.test(bodyText),
        );
        const isLocked =
          /帐户已被锁定|account has been locked|已被暂停|temporarily suspended|帐户存在异常|unusual activity/i.test(
            bodyText,
          );
        const wrongPassword =
          /帐户或密码不正确|password is incorrect|输入正确的密码|your account or password is incorrect/i.test(bodyText);
        const noSuchAccount =
          /该\s*Microsoft\s*帐户不存在|account doesn.?t exist|we couldn.?t find an account/i.test(bodyText);
        const wrongTotp =
          /输入的代码无效|code didn.?t work|验证码不正确|please enter the 6-digit code/i.test(bodyText);
        const hasSignInPromoLink = Boolean(
          document.querySelector('a[href*="linkid=2125442"]'),
        );

        return {
          bodyText: bodyText.slice(0, 1200),
          hasEmailInput: Boolean(emailInput),
          emailValue: emailInput ? String(emailInput.value || '').trim() : '',
          hasPwdInput: Boolean(pwdInput),
          hasOtcInput: Boolean(otcInput),
          otcValue: otcInput ? String(otcInput.value || '').trim() : '',
          hasCaptcha,
          isLocked,
          wrongPassword,
          noSuchAccount,
          wrongTotp,
          hasSignInPromoLink,
        };
      })
      .catch(() => null);

    if (!state) {
      await sleep(0.8);
      continue;
    }

    if (state.hasSignInPromoLink && !state.hasEmailInput && !state.hasPwdInput && !landingRedirected) {
      landingRedirected = true;
      onStatus?.('检测到 Outlook 宣传页登录按钮，正在进入微软登录页…');
      await outlookPage.goto(OUTLOOK_DIRECT_SIGNIN_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(1.8);
      continue;
    }

    if (state.noSuchAccount) {
      throw new Error(`Outlook 账号不存在：${email}`);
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
        if (isOutlookMailboxUrl(outlookPage.url())) {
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
        (emailSubmitCount < 2 && Date.now() - lastEmailSubmitAt > 6_000 && !state.emailValue);
      if (canSubmitEmail) {
        const emailLoc = outlookPage
          .locator(
            'input[name="loginfmt"]:not(.moveOffScreen):not([aria-hidden="true"]), input#i0116:not(.moveOffScreen):not([aria-hidden="true"]), input#usernameEntry:not(.moveOffScreen), input[type="email"]:not(.moveOffScreen):not([aria-hidden="true"])',
          )
          .first();
        await emailLoc.fill(email).catch(() => {});
        await sleep(0.35);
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
        await pwdLoc.fill(password).catch(() => {});
        await sleep(0.35);
        await clickMicrosoftPrimaryButton(outlookPage, pwdLoc);
        passwordSubmitted = true;
        onStatus?.('Outlook 已提交密码…');
        await sleep(2.0);
        continue;
      }
    }

    // 3. 2FA 验证码输入页
    if (state.hasOtcInput) {
      if (!twoFactorCode) {
        throw new Error(`Outlook 需要二步验证，但该账号未填写 2FA 密钥：${email}`);
      }
      if (totpSubmittedCount === 0 || (state.wrongTotp && totpSubmittedCount < 2)) {
        if (totpSubmittedCount > 0) {
          // 防止连续用同一个 30s 窗口的码
          await sleep(3.0);
        }
        const code = await computeSafeTotp(twoFactorCode);
        const otcLoc = outlookPage
          .locator(
            'input[name="otc"]:not(.moveOffScreen), input#idTxtBx_SAOTCC_OTC:not(.moveOffScreen), input#otc-confirmation-input:not(.moveOffScreen), input[autocomplete="one-time-code"]:not(.moveOffScreen), input[data-testid="otcInput"]:not(.moveOffScreen)',
          )
          .first();
        await otcLoc.fill(code).catch(() => {});
        await sleep(0.35);
        // 顺手勾选“不再在此设备上询问”
        const trustChk = outlookPage
          .locator('#idChkBx_SAOTCC_TD:visible, input[name="DontShowAgain"]:visible, input[type="checkbox"]:visible')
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
        if (/通行密钥|passkey|人脸、指纹或\s*PIN|faster way to sign in|更快地登录/i.test(bodyText)) {
          const btn = findByRe(/^(取消|跳过|以后再说|暂不|不，谢谢|Cancel|Skip|Not now|No thanks)$/i);
          if (btn) return clickEl(btn, 'dismiss_passkey');
        }

        // E. 保持登录状态？ -> 是
        if (/保持登录状态|Stay signed in/i.test(bodyText)) {
          const yesBtn =
            Array.from(
              document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"]'),
            ).find(isVis) || findByRe(/^(是|Yes|继续|Continue)$/i);
          if (yesBtn && isVis(yesBtn)) return clickEl(yesBtn, 'stay_signed_in_yes');
        }

        // F. 隐私声明 / 欢迎弹窗 -> 继续 / 确定（仅在没有登录输入框时触发，避免误点登录页底部“隐私与Cookie”附近的“下一步”）
        const hasAnyFormInput = Array.from(
          document.querySelectorAll('input[type="email"], input[type="password"], input[name="loginfmt"], input[name="passwd"], input[name="otc"]'),
        ).some(isVis);
        if (!hasAnyFormInput && /你的隐私|your privacy|Microsoft 帐户的新功能|更新了我们的条款|updated our terms|帮助改进/i.test(bodyText)) {
          const btn = findByRe(/^(继续|下一步|确定|接受|Continue|Next|OK|Accept)$/i);
          if (btn) return clickEl(btn, 'accept_privacy');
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
}

/**
 * 在已进入的 Outlook Web 收件箱中轮询提取最新 Meta/Muse 6 位验证码。
 * 自动优先读列表预览，再点开阅读窗格；约 10 秒未收到时自动切「垃圾邮件 / Junk Email」巡检，并在收件箱与垃圾箱间轮换。
 */
export async function pollLatestMetaOtpFromOutlook(
  outlookPage: Page,
  musePage: Page,
  browser: Browser,
  baseline: OutlookOtpBaseline,
  timeoutSec = 95,
): Promise<string> {
  const deadline = Date.now() + timeoutSec * 1000;
  let inJunk = false;
  let lastFolderSwitchAt = Date.now();
  let resendAttempted = false;
  const startedAt = Date.now();

  while (Date.now() < deadline) {
    if (!isBrowserConnected(browser) || outlookPage.isClosed()) {
      throw new BrowserDisconnectedError();
    }

    const code = await outlookPage
      .evaluate(async (baseArr: string[]) => {
        const baseSet = new Set(baseArr);
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const pickCode = (txt: string): string => {
          const matches = String(txt || '').match(/\b\d{6}\b/g) || [];
          return matches.find((c) => !baseSet.has(c)) || '';
        };

        // 1. 扫邮件列表行（优先匹配 Meta / Muse / Verify / 验证码）
        const rows = Array.from(
          document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'),
        ) as HTMLElement[];

        const relevantRows = rows.filter((el) => {
          const txt = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
          return /muse|meta|facebook|verify|verification|security code|验证码|代码/i.test(txt);
        });

        // 先从预览摘要秒提
        for (const row of relevantRows.slice(0, 6)) {
          const txt = `${row.getAttribute('aria-label') || ''} ${row.innerText || ''}`;
          const c = pickCode(txt);
          if (c) return c;
        }

        // 点开最新匹配邮件读正文窗格
        for (const row of relevantRows.slice(0, 3)) {
          try {
            row.click();
            await wait(800);
            const readingPane =
              document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="Reading Pane" i], [role="main"]') ||
              document.body;
            const c = pickCode(readingPane?.textContent || '');
            if (c) return c;
          } catch {}
        }

        // 兜底：若当前阅读窗格里已经有 Meta/Muse 文本且含新 6 位码
        const mainText = (document.querySelector('[role="main"]')?.textContent || '').trim();
        if (/muse|meta|verification|验证码/i.test(mainText)) {
          const c = pickCode(mainText);
          if (c) return c;
        }

        return '';
      }, Array.from(baseline.baselineCodes))
      .catch(() => '');

    if (code && /^\d{6}$/.test(code)) {
      renderLog(`[Outlook] 成功提取 6 位验证码：${code}${inJunk ? '（来自垃圾邮件）' : ''}`, 'success');
      return code;
    }

    // 每 10 秒在「收件箱 ↔ 垃圾邮件」之间切换巡检一次（新号极易进垃圾箱）
    if (Date.now() - lastFolderSwitchAt >= 10_000) {
      const targetJunk = !inJunk;
      const switched = await outlookPage
        .evaluate((wantJunk: boolean) => {
          const items = Array.from(document.querySelectorAll('[role="treeitem"], [data-folder-name], span, div')) as HTMLElement[];
          const re = wantJunk ? /^(垃圾邮件|垃圾电子邮件|Junk Email|Spam)$/i : /^(收件箱|Inbox)$/i;
          const hit = items.find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.left > 340) return false;
            const t = (el.innerText || el.getAttribute('title') || el.getAttribute('data-folder-name') || '').trim().split('\n')[0].trim();
            return re.test(t);
          });
          if (hit) {
            hit.click();
            return true;
          }
          return false;
        }, targetJunk)
        .catch(() => false);
      if (switched) {
        inJunk = targetJunk;
        lastFolderSwitchAt = Date.now();
        await sleep(1.5);
        continue;
      }
      lastFolderSwitchAt = Date.now();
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
