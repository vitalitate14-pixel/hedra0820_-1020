import { firefoxPoolManager } from './manager';
import { withFirefoxUiLock } from './taskRunner';
import { computeSafeTotp, OUTLOOK_DIRECT_SIGNIN_URL, OUTLOOK_OWA_LOGIN_URL } from '@main/modules/OutlookMailHelper';
import { renderLog } from '@main/helpers/LogsHelper';

export interface OutlookAccountInput {
  email: string;
  password: string;
  twoFactorCode?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const XRAY_HELPERS = `
  const pw = window.wrappedJSObject || window;
  const toP = (o) => (typeof cloneInto === 'function' ? cloneInto(o, window) : o);
  const isVis = (el) => {
    if (!el) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    if (el.classList && el.classList.contains('moveOffScreen')) return false;
    if (el.closest && el.closest('[aria-hidden="true"], .moveOffScreen')) return false;
    if (el.tagName === 'INPUT' && (el.disabled || el.tabIndex === -1)) return false;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none') return false;
    if (parseFloat(st.opacity || '1') <= 0.05) return false;
    if (st.position !== 'fixed' && el.offsetParent === null) return false;
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4 && r.right > 0 && r.bottom > 0;
  };
  const setVal = (el, val) => {
    const raw = el.wrappedJSObject || el;
    raw.focus();
    const setter = Object.getOwnPropertyDescriptor(pw.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(raw, val);
    else raw.value = val;
    raw.dispatchEvent(new pw.Event('input', toP({ bubbles: true })));
    raw.dispatchEvent(new pw.Event('change', toP({ bubbles: true })));
  };
  const clickEl = (el) => {
    const raw = el.wrappedJSObject || el;
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      try {
        raw.dispatchEvent(new (t.startsWith('pointer') ? pw.PointerEvent : pw.MouseEvent)(t, toP({ bubbles: true, cancelable: true, button: 0 })));
      } catch {}
    }
    raw.click();
  };
`;

export async function isOutlookTabInMailbox(ffInstanceId: string, tabId: number): Promise<boolean> {
  const url = await firefoxPoolManager
    .execInSpecificTab(ffInstanceId, tabId, `(() => String(location.href || ''))()`, 8_000)
    .catch(() => '');
  return /^https?:\/\/outlook\.(live|office|office365)\.com\/mail(\/|$|\?)/i.test(String(url || ''));
}

export async function snapshotOutlookBaselineInFirefoxTab(
  ffInstanceId: string,
  tabId: number,
): Promise<Set<string>> {
  const arr = await firefoxPoolManager
    .execInSpecificTab(
      ffInstanceId,
      tabId,
      `(() => {
        const text = document.body?.innerText || '';
        return Array.from(new Set(text.match(/\\b\\d{6}\\b/g) || []));
      })()`,
      12_000,
    )
    .catch(() => [] as string[]);
  return new Set(Array.isArray(arr) ? arr.filter((c) => /^\d{6}$/.test(c)) : []);
}

/**
 * 在指定火狐容器标签页中自动登录 Outlook（邮箱 → 切密码 → 密码 → 2FA TOTP → 自动点过微软弹窗）。
 * 遇到真人验证 / 锁定 / 缺 2FA 时返回 { ok: false, needsManual: true, reason } 交由人工接力。
 */
export async function loginOutlookInFirefoxTab(opts: {
  ffInstanceId: string;
  tabId: number;
  account: OutlookAccountInput;
  isAborted: () => boolean;
  onStage?: (stage: string) => void;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; needsManual: boolean; reason: string }> {
  const { ffInstanceId, tabId, account, isAborted, onStage } = opts;
  const email = String(account.email || '').trim();
  const password = String(account.password || '');
  const twoFactorCode = String(account.twoFactorCode || '').trim();
  const deadline = Date.now() + (opts.timeoutMs ?? 95_000);

  let emailSubmitted = false;
  let passwordSubmitted = false;
  let totpSubmittedCount = 0;

  // 确保页面正在 Outlook 登录或邮箱页
  const curUrl = await firefoxPoolManager
    .execInSpecificTab(ffInstanceId, tabId, `(() => String(location.href || ''))()`, 8_000)
    .catch(() => '');
  if (!/outlook\.(live|office|office365)\.com|login\.(live|microsoftonline)\.com/i.test(String(curUrl || ''))) {
    await firefoxPoolManager
      .execInSpecificTab(ffInstanceId, tabId, `(() => { location.href = ${JSON.stringify(OUTLOOK_OWA_LOGIN_URL)}; return true; })()`, 8_000)
      .catch(() => {});
    await sleep(1800);
  }

  while (Date.now() < deadline) {
    if (isAborted()) return { ok: false, needsManual: false, reason: '任务已停止' };

    const inspect = await firefoxPoolManager
      .execInSpecificTab(
        ffInstanceId,
        tabId,
        `(() => {
          ${XRAY_HELPERS}
          const url = String(location.href || '');
          const inMailbox = /^https?:\\/\\/outlook\\.(live|office|office365)\\.com\\/mail(\\/|$|\\?)/i.test(url);
          const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
          const emailInput = Array.from(document.querySelectorAll('input[name="loginfmt"], input#i0116, input[type="email"]')).find(isVis);
          const pwdInput = Array.from(document.querySelectorAll('input[name="passwd"], input#i0118, input[type="password"]')).find(isVis);
          const otcInput = Array.from(document.querySelectorAll('input[name="otc"], input#idTxtBx_SAOTCC_OTC, input[autocomplete="one-time-code"], input[data-testid="otcInput"]')).find(isVis);
          const hasCaptcha = Boolean(
            document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="captcha"], #hipTemplateContainer, #enforcementFrame') ||
            /拼图|puzzle|press and hold|按住|解决此难题|证明你不是机器人|human verification/i.test(bodyText)
          );
          const isLocked = /帐户已被锁定|account has been locked|已被暂停|temporarily suspended|帐户存在异常|unusual activity/i.test(bodyText);
          const wrongPassword = /帐户或密码不正确|password is incorrect|输入正确的密码|your account or password is incorrect/i.test(bodyText);
          const noSuchAccount = /该\\s*Microsoft\\s*帐户不存在|account doesn.?t exist|we couldn.?t find an account/i.test(bodyText);
          const wrongTotp = /输入的代码无效|code didn.?t work|验证码不正确|please enter the 6-digit code/i.test(bodyText);
          return {
            url,
            inMailbox,
            hasEmailInput: Boolean(emailInput),
            hasPwdInput: Boolean(pwdInput),
            hasOtcInput: Boolean(otcInput),
            hasCaptcha,
            isLocked,
            wrongPassword,
            noSuchAccount,
            wrongTotp,
          };
        })()`,
        12_000,
      )
      .catch(() => null);

    if (!inspect) {
      await sleep(900);
      continue;
    }

    if (inspect.inMailbox) {
      await sleep(2000);
      return { ok: true };
    }
    if (/^https?:\/\/(www\.)?microsoft\.com\/[^?#]*\/outlook/i.test(String(inspect.url || ''))) {
      onStage?.('Outlook · 跳过宣传页进入登录…');
      await firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          tabId,
          `(() => { location.href = ${JSON.stringify(OUTLOOK_DIRECT_SIGNIN_URL)}; return true; })()`,
          8_000,
        )
        .catch(() => {});
      await sleep(2000);
      continue;
    }
    if (inspect.noSuchAccount) {
      return { ok: false, needsManual: false, reason: `Outlook 账号不存在：${email}` };
    }
    if (inspect.wrongPassword) {
      return { ok: false, needsManual: false, reason: `Outlook 密码错误（已停止重试防锁号）` };
    }
    if (inspect.isLocked) {
      return { ok: false, needsManual: true, reason: `Outlook 账号被锁定/异常，需人工解锁` };
    }
    if (inspect.hasCaptcha) {
      return { ok: false, needsManual: true, reason: `Outlook 出现真人验证，请点「📬邮箱页」手动通过` };
    }

    // 1. 填邮箱
    if (inspect.hasEmailInput && !inspect.hasPwdInput && !inspect.hasOtcInput && !emailSubmitted) {
      onStage?.('Outlook · 填入邮箱…');
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager
          .execInSpecificTab(
            ffInstanceId,
            tabId,
            `(() => {
              ${XRAY_HELPERS}
              const inp = Array.from(document.querySelectorAll('input[name="loginfmt"], input#i0116, input[type="email"]')).find(isVis);
              if (!inp) return false;
              setVal(inp, ${JSON.stringify(email)});
              const btn = Array.from(document.querySelectorAll('#idSIButton9, button[type="submit"], button[data-testid="primaryButton"]')).find(isVis);
              if (btn) clickEl(btn);
              return true;
            })()`,
            10_000,
          )
          .catch(() => false);
      });
      emailSubmitted = true;
      await sleep(1800);
      continue;
    }

    // 2. 填密码
    if (inspect.hasPwdInput && !passwordSubmitted) {
      if (!password) {
        return { ok: false, needsManual: true, reason: `Outlook 需要密码，但未提供密码` };
      }
      onStage?.('Outlook · 填入密码…');
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager
          .execInSpecificTab(
            ffInstanceId,
            tabId,
            `(() => {
              ${XRAY_HELPERS}
              const inp = Array.from(document.querySelectorAll('input[name="passwd"], input#i0118, input[type="password"]')).find(isVis);
              if (!inp) return false;
              setVal(inp, ${JSON.stringify(password)});
              const btn = Array.from(document.querySelectorAll('#idSIButton9, button[type="submit"], button[data-testid="primaryButton"]')).find(isVis);
              if (btn) clickEl(btn);
              return true;
            })()`,
            10_000,
          )
          .catch(() => false);
      });
      passwordSubmitted = true;
      await sleep(2000);
      continue;
    }

    // 3. 2FA 验证码
    if (inspect.hasOtcInput) {
      if (!twoFactorCode) {
        return { ok: false, needsManual: true, reason: `Outlook 要求二步验证，但未提供 2FA 密钥` };
      }
      if (totpSubmittedCount === 0 || (inspect.wrongTotp && totpSubmittedCount < 2)) {
        if (totpSubmittedCount > 0) await sleep(3000);
        let code: string;
        try {
          code = await computeSafeTotp(twoFactorCode);
        } catch (err: any) {
          return { ok: false, needsManual: true, reason: String(err?.message || err) };
        }
        onStage?.(`Outlook · 填入 2FA (${code})…`);
        await withFirefoxUiLock(ffInstanceId, async () => {
          await firefoxPoolManager
            .execInSpecificTab(
              ffInstanceId,
              tabId,
              `(() => {
                ${XRAY_HELPERS}
                const inp = Array.from(document.querySelectorAll('input[name="otc"], input#idTxtBx_SAOTCC_OTC, input[autocomplete="one-time-code"], input[data-testid="otcInput"]')).find(isVis);
                if (!inp) return false;
                setVal(inp, ${JSON.stringify(code)});
                const chk = Array.from(document.querySelectorAll('#idChkBx_SAOTCC_TD, input[name="DontShowAgain"], input[type="checkbox"]')).find(isVis);
                if (chk && !chk.checked) clickEl(chk);
                const btn =
                  Array.from(document.querySelectorAll('#idSubmit_SAOTCC_Continue, #idSIButton9, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]')).find(isVis) ||
                  Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis).find((el) => /^(下一步|验证|登录|继续|提交|Next|Verify|Sign in|Continue|Submit)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
                if (btn) clickEl(btn);
                return true;
              })()`,
              10_000,
            )
            .catch(() => false);
        });
        totpSubmittedCount += 1;
        await sleep(2200);
        continue;
      }
    }

    // 4. 自动切密码/切验证器代码/点过微软弹窗
    const clicked = await withFirefoxUiLock(ffInstanceId, async () =>
      firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          tabId,
          `(() => {
            ${XRAY_HELPERS}
            const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ');
            const clickables = Array.from(document.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"], [role="link"]')).filter(isVis);
            const findByRe = (re) => clickables.find((el) => {
              const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
              return re.test(t);
            });

            const phoneAppOtp = document.querySelector('[data-value="PhoneAppOTP"]');
            if (isVis(phoneAppOtp)) { clickEl(phoneAppOtp); return 'select_PhoneAppOTP'; }

            if (/使用密码|Use your password|改用密码/i.test(bodyText)) {
              const btn = findByRe(/^(改用密码|使用密码|使用密码登录|Use your password|Sign in with password)$/i) || findByRe(/改用密码|Use your password/i);
              if (btn) { clickEl(btn); return 'switch_to_password'; }
            }
            if (/验证器应用.*代码|verification code from|使用验证代码|Use a verification code/i.test(bodyText)) {
              const btn = findByRe(/验证器应用.*代码|使用验证代码|Use a verification code|Enter a code/i);
              if (btn) { clickEl(btn); return 'switch_to_totp'; }
            }
            if (/其他登录方式|Other ways to sign in|我目前无法使用|I can.?t use my Microsoft Authenticator|使用其他验证选项/i.test(bodyText)) {
              const btn = findByRe(/其他登录方式|Other ways to sign in|我目前无法使用|I can.?t use my|使用其他验证选项|Sign in another way/i);
              if (btn) { clickEl(btn); return 'other_signin_way'; }
            }

            const skipEl = document.querySelector('#iShowSkip');
            if (isVis(skipEl)) { clickEl(skipEl); return 'skip_protect'; }
            if (/保护你的帐户|protect your account|安全信息|security info/i.test(bodyText)) {
              const btn = findByRe(/暂时跳过|以后再说|Skip for now|Ask later|稍后/i);
              if (btn) { clickEl(btn); return 'skip_protect_text'; }
            }

            if (/通行密钥|passkey|人脸、指纹或\\s*PIN|faster way to sign in|更快地登录/i.test(bodyText)) {
              const btn = findByRe(/^(取消|跳过|以后再说|暂不|不，谢谢|Cancel|Skip|Not now|No thanks)$/i);
              if (btn) { clickEl(btn); return 'dismiss_passkey'; }
            }

            if (/保持登录状态|Stay signed in/i.test(bodyText)) {
              const yesBtn = Array.from(document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"]')).find(isVis) || findByRe(/^(是|Yes|继续|Continue)$/i);
              if (yesBtn) { clickEl(yesBtn); return 'stay_signed_in_yes'; }
            }

            if (/隐私|privacy|条款|terms|Microsoft 帐户的新功能/i.test(bodyText)) {
              const btn = findByRe(/^(继续|下一步|确定|接受|Continue|Next|OK|Accept)$/i);
              if (btn) { clickEl(btn); return 'accept_privacy'; }
            }
            return '';
          })()`,
          10_000,
        )
        .catch(() => ''),
    );

    if (clicked) {
      onStage?.(`Outlook · ${clicked}`);
      await sleep(1600);
      continue;
    }

    await sleep(1000);
  }

  return { ok: false, needsManual: true, reason: `Outlook 登录超时（未进入收件箱），可点「📬邮箱页」手动登录` };
}

/**
 * 在火狐容器的 Outlook 标签页中轮询提取 Muse 6 位验证码（自动巡检收件箱 ↔ 垃圾邮件）。
 */
export async function pollOutlookOtpInFirefoxTab(opts: {
  ffInstanceId: string;
  mailTabId: number;
  museTabId: number;
  baselineCodes: Set<string>;
  usedOtpCodes: Set<string>;
  isAborted: () => boolean;
  onStage?: (stage: string) => void;
  timeoutMs?: number;
  resendDelayMs?: number;
}): Promise<string> {
  const {
    ffInstanceId,
    mailTabId,
    museTabId,
    baselineCodes,
    usedOtpCodes,
    isAborted,
    onStage,
  } = opts;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const resendDelayMs = opts.resendDelayMs ?? 70_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let inJunk = false;
  let lastFolderSwitchAt = Date.now();
  let resendAttempted = false;

  while (Date.now() < deadline) {
    if (isAborted()) throw new Error('任务已停止');

    const excludeList = Array.from(new Set([...baselineCodes, ...usedOtpCodes]));
    const code = await firefoxPoolManager
      .execInSpecificTab(
        ffInstanceId,
        mailTabId,
        `(async () => {
          ${XRAY_HELPERS}
          const exclude = new Set(${JSON.stringify(excludeList)});
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const pick = (txt) => {
            const ms = String(txt || '').match(/\\b\\d{6}\\b/g) || [];
            return ms.find((c) => !exclude.has(c)) || '';
          };
          const rows = Array.from(document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'));
          const relevant = rows.filter((el) => {
            const t = (el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '');
            return /muse|meta|facebook|verify|verification|security code|验证码|代码/i.test(t);
          });
          for (const row of relevant.slice(0, 6)) {
            const c = pick((row.getAttribute('aria-label') || '') + ' ' + (row.innerText || ''));
            if (c) return c;
          }
          for (const row of relevant.slice(0, 3)) {
            try {
              clickEl(row);
              await wait(800);
              const pane = document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="Reading Pane" i], [role="main"]') || document.body;
              const c = pick(pane?.innerText || pane?.textContent || '');
              if (c) return c;
            } catch {}
          }
          const mainTxt = document.querySelector('[role="main"]')?.innerText || '';
          if (/muse|meta|verification|验证码/i.test(mainTxt)) {
            const c = pick(mainTxt);
            if (c) return c;
          }
          return '';
        })()`,
        18_000,
      )
      .catch(() => '');

    if (typeof code === 'string' && /^\d{6}$/.test(code) && !baselineCodes.has(code) && !usedOtpCodes.has(code)) {
      renderLog(`[FirefoxOutlook] ${ffInstanceId} 成功提取验证码 ${code}${inJunk ? '（垃圾邮件）' : ''}`, 'success');
      return code;
    }

    // 每 10 秒切换一次 收件箱 ↔ 垃圾邮件 巡检
    if (Date.now() - lastFolderSwitchAt >= 10_000) {
      const targetJunk = !inJunk;
      const switched = await firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          mailTabId,
          `(() => {
            ${XRAY_HELPERS}
            const wantJunk = ${JSON.stringify(targetJunk)};
            const re = wantJunk ? /^(垃圾邮件|垃圾电子邮件|Junk Email|Spam)$/i : /^(收件箱|Inbox)$/i;
            const items = Array.from(document.querySelectorAll('[role="treeitem"], [data-folder-name], span, div'));
            const hit = items.find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0 || r.left > 340) return false;
              const t = (el.innerText || el.getAttribute('title') || el.getAttribute('data-folder-name') || '').trim().split('\\n')[0].trim();
              return re.test(t);
            });
            if (hit) { clickEl(hit); return true; }
            return false;
          })()`,
          8_000,
        )
        .catch(() => false);
      if (switched) {
        inJunk = targetJunk;
        onStage?.(inJunk ? 'Outlook · 巡检垃圾邮件等码…' : 'Outlook · 巡检收件箱等码…');
      }
      lastFolderSwitchAt = Date.now();
    }

    // 超时触发 Muse 重发一次验证码
    if (!resendAttempted && resendDelayMs > 0 && Date.now() - startedAt >= resendDelayMs) {
      resendAttempted = true;
      onStage?.('Outlook · 触发 Muse 重发验证码…');
      await firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          museTabId,
          `(() => {
            ${XRAY_HELPERS}
            const btns = Array.from(document.querySelectorAll('button, a')).filter(isVis);
            const hit = btns.find((b) => /resend|重新发送|重发/i.test((b.innerText || '').trim()));
            if (hit && !hit.disabled) { clickEl(hit); return true; }
            return false;
          })()`,
          8_000,
        )
        .catch(() => false);
    }

    await sleep(1800);
  }

  throw new Error('等待 Outlook 验证码超时（已巡检收件箱与垃圾邮件）');
}
