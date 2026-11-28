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

const OUTLOOK_MAILBOX_READY_FN = `
  const isMailboxReady = () => {
    const u = String(location.href || '');
    if (/\\/mail\\/about(\\/|$|\\?)/i.test(u)) return false;
    if (/\\/mail\\/(?:0\\/)?login(\\/|$|\\?)/i.test(u)) return false;
    if (/[?&]prompt=(select_account|login|consent)\\b/i.test(u)) return false;
    if (!/^https?:\\/\\/outlook\\.(live|office|office365)\\.com\\/mail(\\/|$|\\?)|^https?:\\/\\/outlook\\.cloud\\.microsoft\\/mail(\\/|$|\\?)/i.test(u)) return false;
    const hasLoginInput = Array.from(
      document.querySelectorAll('input[name="loginfmt"], input#i0116, input#usernameEntry, input[name="passwd"], input#i0118, input#passwordEntry, input[name="otc"], input#idTxtBx_SAOTCC_OTC')
    ).some(isVis);
    if (hasLoginInput) return false;
    if (document.querySelector('a[href*="linkid=2125442" i]')) return false;
    if ((document.body?.innerText || '').trim().length < 12) return false;
    const markers = document.querySelectorAll(
      '#MailList, [data-app-section="MailModule"], [data-app-section="NavigationPane"], [role="treeitem"], [data-folder-name], #O365_MainLink_Me, #mectrl_main_trigger, button[aria-label*="新邮件" i], button[aria-label*="新郵件" i], button[aria-label*="New mail" i], [aria-label*="邮件列表" i], [aria-label*="郵件清單" i], [aria-label*="Message list" i], [aria-label*="阅读窗格" i], [aria-label*="讀取窗格" i], [aria-label*="Reading Pane" i]'
    );
    return Array.from(markers).some(isVis);
  };
`;

export async function isOutlookTabInMailbox(ffInstanceId: string, tabId: number): Promise<boolean> {
  const ready = await firefoxPoolManager
    .execInSpecificTab(
      ffInstanceId,
      tabId,
      `(() => {
        ${XRAY_HELPERS}
        ${OUTLOOK_MAILBOX_READY_FN}
        return isMailboxReady();
      })()`,
      8_000,
    )
    .catch(() => false);
  return Boolean(ready);
}

export async function snapshotOutlookBaselineInFirefoxTab(
  ffInstanceId: string,
  tabId: number,
): Promise<Set<string>> {
  const arr = await firefoxPoolManager
    .execInSpecificTab(
      ffInstanceId,
      tabId,
      `(async () => {
        ${XRAY_HELPERS}
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const found = new Set();
        const addCodes = (txt) => {
          const s = String(txt || '');
          const re = /(^|[^#\\d])(\\d{6})(?!\\d)/g;
          let m;
          while ((m = re.exec(s)) !== null) found.add(m[2]);
        };
        addCodes(document.body?.innerText || '');
        const rows = Array.from(document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'));
        for (const row of rows.slice(0, 20)) {
          addCodes((row.getAttribute('aria-label') || '') + ' ' + (row.innerText || ''));
        }
        const existingMetaRow = rows.find((el) => /muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')));
        if (existingMetaRow) {
          try {
            clickEl(existingMetaRow);
            await wait(700);
            const pane = document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="讀取窗格" i], [aria-label*="Reading Pane" i], [role="main"]') || document.body;
            addCodes(pane?.innerText || '');
          } catch {}
        }
        return Array.from(found);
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

  let landingRedirectCount = 0;
  let lastLandingRedirectAt = 0;
  let emailSubmitCount = 0;
  let lastEmailSubmitAt = 0;
  let passwordSubmitted = false;
  let totpSubmittedCount = 0;

  // 确保页面正在 Outlook 登录或邮箱页
  const curUrl = await firefoxPoolManager
    .execInSpecificTab(ffInstanceId, tabId, `(() => String(location.href || ''))()`, 8_000)
    .catch(() => '');
  if (!/outlook\.(live|office|office365)\.com|outlook\.cloud\.microsoft|login\.(live|microsoftonline)\.com/i.test(String(curUrl || ''))) {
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
          ${OUTLOOK_MAILBOX_READY_FN}
          const url = String(location.href || '');
          const inMailbox = isMailboxReady();
          const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
          const emailInput = Array.from(document.querySelectorAll('input[name="loginfmt"], input#i0116, input#usernameEntry, input[type="email"]')).find(isVis);
          const pwdInput = Array.from(document.querySelectorAll('input[name="passwd"], input#i0118, input#passwordEntry, input[type="password"]')).find(isVis);
          let otcInput = Array.from(document.querySelectorAll('input[name="otc"]:not([type="hidden"]), input#idTxtBx_SAOTCC_OTC:not([type="hidden"]), input#otc-confirmation-input:not([type="hidden"]), input[autocomplete="one-time-code"]:not([type="hidden"]), input[data-testid="otcInput"]:not([type="hidden"])')).find(isVis);
          if (!otcInput && !emailInput && !pwdInput) {
            const hasHiddenOtc = Boolean(document.querySelector('input[name="otc"][type="hidden"], input#otc-confirmation-input[type="hidden"]'));
            const isOtcPromptText = /输入验证器应用生成的代码|验证器应用.*代码|输入.*验证.*代码|code from your authenticator|authenticator app.*code|enter.*verification code|enter code/i.test((document.title || '') + ' ' + bodyText);
            if (hasHiddenOtc || isOtcPromptText) {
              otcInput = Array.from(document.querySelectorAll('input[id^="floatingLabelInput"], input.fui-Input__input, input[type="text"], input[type="tel"], input[type="number"]')).find(isVis);
            }
          }
          const hasCaptcha = Boolean(
            document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="captcha"], #hipTemplateContainer, #enforcementFrame') ||
            /拼图|puzzle|press and hold|按住|解决此难题|证明你不是机器人|human verification/i.test(bodyText)
          );
          const isLocked = /帐户已被锁定|account has been locked|已被暂停|temporarily suspended|帐户存在异常|unusual activity/i.test(bodyText);
          const tooManyAttempts = /尝试登录的次数过多|嘗試登入的次數過多|尝试次数过多|too many times with an incorrect|too many sign-in attempts/i.test(bodyText);
          const wrongPassword = !tooManyAttempts && /帐户或密码不正确|帳戶或密碼不正確|password is incorrect|输入正确的密码|輸入正確的密碼|your account or password is incorrect/i.test(bodyText);
          const noSuchAccount = /该\\s*Microsoft\\s*帐户不存在|account doesn.?t exist|we couldn.?t find an account/i.test(bodyText);
          const wrongTotp = /输入的代码无效|code didn.?t work|验证码不正确|代码不正确|incorrect code|please enter the 6-digit code/i.test(bodyText);
          const hasSignInPromoLink = Boolean(document.querySelector('a[href*="linkid=2125442" i]'));
          const hasSwitchToPassword = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"]'))
            .filter(isVis)
            .some((el) => /改用密码|使用密码登录|Use your password|Sign in with password/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
          return {
            url,
            inMailbox,
            hasEmailInput: Boolean(emailInput),
            emailValue: emailInput ? String(emailInput.value || '').trim() : '',
            hasPwdInput: Boolean(pwdInput),
            hasOtcInput: Boolean(otcInput),
            hasCaptcha,
            isLocked,
            tooManyAttempts,
            wrongPassword,
            noSuchAccount,
            wrongTotp,
            hasSignInPromoLink,
            hasSwitchToPassword,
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
      await sleep(1500);
      if (await isOutlookTabInMailbox(ffInstanceId, tabId)) {
        return { ok: true };
      }
      continue;
    }
    const isLanding =
      /^https?:\/\/(www\.)?microsoft\.com\/[^?#]*\/outlook/i.test(String(inspect.url || '')) ||
      /^https?:\/\/outlook\.(live|office|office365)\.com\/mail\/about(\/|$|\?)/i.test(String(inspect.url || '')) ||
      (inspect.hasSignInPromoLink && !inspect.hasEmailInput && !inspect.hasPwdInput);
    if (isLanding && landingRedirectCount < 3 && Date.now() - lastLandingRedirectAt > 8_000) {
      landingRedirectCount += 1;
      lastLandingRedirectAt = Date.now();
      onStage?.('Outlook · 跳过宣传页进入登录…');
      await firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          tabId,
          `(() => { location.href = ${JSON.stringify(OUTLOOK_DIRECT_SIGNIN_URL)}; return true; })()`,
          8_000,
        )
        .catch(() => {});
      await sleep(2400);
      continue;
    }
    if (inspect.noSuchAccount) {
      return { ok: false, needsManual: false, reason: `Outlook 账号不存在：${email}` };
    }
    if (inspect.tooManyAttempts) {
      return { ok: false, needsManual: true, reason: `Outlook 登录尝试次数过多（微软临时风控限流，建议稍等或换 IP）` };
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
    if (
      inspect.hasEmailInput &&
      !inspect.hasPwdInput &&
      !inspect.hasOtcInput &&
      (emailSubmitCount === 0 || (emailSubmitCount < 3 && Date.now() - lastEmailSubmitAt > 6_000))
    ) {
      onStage?.('Outlook · 填入邮箱…');
      await withFirefoxUiLock(ffInstanceId, async () => {
        await firefoxPoolManager
          .execInSpecificTab(
            ffInstanceId,
            tabId,
            `(() => {
              ${XRAY_HELPERS}
              const inp = Array.from(document.querySelectorAll('input[name="loginfmt"], input#i0116, input#usernameEntry, input[type="email"]')).find(isVis);
              if (!inp) return false;
              if (String(inp.value || '').trim().toLowerCase() !== ${JSON.stringify(email.toLowerCase())}) {
                setVal(inp, ${JSON.stringify(email)});
              }
              const btn = Array.from(document.querySelectorAll('#idSIButton9, button[type="submit"], button[data-testid="primaryButton"], input[type="submit"]')).find(isVis) ||
                Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis).find((el) => /^(下一步|继续|Next|Continue)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
              if (btn) clickEl(btn);
              return true;
            })()`,
            10_000,
          )
          .catch(() => false);
      });
      emailSubmitCount += 1;
      lastEmailSubmitAt = Date.now();
      await sleep(1800);
      continue;
    }

    // 2. 填密码
    if (inspect.hasPwdInput && !passwordSubmitted) {
      if (!password) {
        return { ok: false, needsManual: true, reason: `Outlook 需要密码，但未提供密码` };
      }
      onStage?.('Outlook · 填入密码…');
      const submittedPwd = await withFirefoxUiLock(ffInstanceId, async () =>
        firefoxPoolManager
          .execInSpecificTab(
            ffInstanceId,
            tabId,
            `(() => {
              ${XRAY_HELPERS}
              const inp = Array.from(document.querySelectorAll('input[name="passwd"], input#i0118, input#passwordEntry, input[type="password"]')).find(isVis);
              if (!inp) return false;
              setVal(inp, ${JSON.stringify(password)});
              const btn = Array.from(document.querySelectorAll('#idSIButton9, button[type="submit"], button[data-testid="primaryButton"], input[type="submit"]')).find(isVis) ||
                Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis).find((el) => /^(下一步|登录|继续|Next|Sign in|Continue)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
              if (btn) clickEl(btn);
              return true;
            })()`,
            10_000,
          )
          .catch(() => false),
      );
      if (submittedPwd) {
        passwordSubmitted = true;
        await sleep(2000);
        continue;
      }
    }

    // 3. 2FA 验证码（若尚未提交密码且页面提供“改用密码”，优先走下方步骤 4 切换密码登录）
    if (inspect.hasOtcInput && (!inspect.hasSwitchToPassword || passwordSubmitted)) {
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
        const submittedOtc = await withFirefoxUiLock(ffInstanceId, async () =>
          firefoxPoolManager
            .execInSpecificTab(
              ffInstanceId,
              tabId,
              `(() => {
                ${XRAY_HELPERS}
                const inp =
                  Array.from(document.querySelectorAll('input[name="otc"]:not([type="hidden"]), input#idTxtBx_SAOTCC_OTC:not([type="hidden"]), input#otc-confirmation-input:not([type="hidden"]), input[autocomplete="one-time-code"]:not([type="hidden"]), input[data-testid="otcInput"]:not([type="hidden"])')).find(isVis) ||
                  Array.from(document.querySelectorAll('input[id^="floatingLabelInput"], input.fui-Input__input, input[type="text"], input[type="tel"], input[type="number"]')).find(isVis);
                if (!inp) return false;
                setVal(inp, ${JSON.stringify(code)});
                const chk = Array.from(document.querySelectorAll('#idChkBx_SAOTCC_TD, #trusted-device-checkbox, input[name="AddTD"], input[name="DontShowAgain"], input[type="checkbox"]')).find(isVis);
                if (chk && !chk.checked) clickEl(chk);
                const btn =
                  Array.from(document.querySelectorAll('#idSubmit_SAOTCC_Continue, #idSIButton9, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]')).find(isVis) ||
                  Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis).find((el) => /^(下一步|验证|登录|继续|提交|Next|Verify|Sign in|Continue|Submit)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
                if (btn) clickEl(btn);
                return true;
              })()`,
              10_000,
            )
            .catch(() => false),
        );
        if (submittedOtc) {
          totpSubmittedCount += 1;
          await sleep(2200);
          continue;
        }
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
            const targetEmail = ${JSON.stringify(email)};
            const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ');
            const clickables = Array.from(document.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"], [role="link"]')).filter(isVis);
            const findByRe = (re) => clickables.find((el) => {
              const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
              return re.test(t);
            });

            if (/选择帐户|选择一个帐户|Pick an account|Choose an account/i.test(bodyText)) {
              const emailLower = targetEmail.toLowerCase();
              const tiles = Array.from(document.querySelectorAll('#tilesHolder [role="button"], .table[role="button"], [data-test-id]')).filter(isVis);
              const matchingTile = tiles.find((el) => {
                const dt = (el.getAttribute('data-test-id') || '').trim().toLowerCase();
                const txt = (el.innerText || '').trim().toLowerCase();
                return dt === emailLower || txt.includes(emailLower);
              });
              if (matchingTile) { clickEl(matchingTile); return 'pick_account_tile'; }
              const otherTile = document.querySelector('#otherTile');
              if (isVis(otherTile)) { clickEl(otherTile); return 'pick_other_account'; }
            }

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

            if (/通行密钥|通行金鑰|passkey|人脸、指纹或\\s*PIN|臉部、指紋或\\s*PIN|faster way to sign in|更快地登录|更快速地登入|使用你的面容|face, fingerprint|安全密钥|安全金鑰/i.test(bodyText)) {
              const btn = findByRe(/^(取消|跳过|跳過|以后再说|以後再說|暂不|暫不|暂时跳过|暫時跳過|不，谢谢|不，謝謝|稍后|稍後|Cancel|Skip|Skip for now|Not now|No thanks)$/i);
              if (btn) { clickEl(btn); return 'dismiss_passkey'; }
            }

            if (/保持登录状态|保持登入狀態|Stay signed in|Keep me signed in|无需每次都登录|無需每次都登入/i.test(bodyText)) {
              const yesBtn = Array.from(document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]')).find(isVis) || findByRe(/^(是|Yes|继续|繼續|Continue)$/i);
              if (yesBtn) { clickEl(yesBtn); return 'stay_signed_in_yes'; }
            }

            const isTouPage = /\\/tou\\/accrue/i.test(String(location.href || ''));
            const hasAnyFormInput = Array.from(
              document.querySelectorAll('input[type="email"], input[type="password"], input[name="loginfmt"], input[name="passwd"], input[name="otc"]:not([type="hidden"]), input#usernameEntry, input#passwordEntry, input[id^="floatingLabelInput"], input.fui-Input__input')
            ).some(isVis);
            if (
              !hasAnyFormInput &&
              (isTouPage ||
                /你的隐私|您的隱私|your privacy|Microsoft 帐户的新功能|Microsoft 帳戶的新功能|我们即将更新|我們即將更新|更新了.*Microsoft\\s*服务协议|更新了.*Microsoft\\s*服務合約|Microsoft\\s*Services\\s*Agreement|更新了我们的条款|updated our terms|updating our terms|服务协议|服務合約|帮助改进/i.test(bodyText))
            ) {
              const btn =
                Array.from(document.querySelectorAll('#idSIButton9, #acceptButton, button[data-testid="primaryButton"], button[type="submit"], input[type="submit"]')).find(isVis) ||
                findByRe(/^(下一步|继续|繼續|确定|確定|接受|同意|Next|Continue|OK|Accept|Agree)$/i);
              if (btn) { clickEl(btn); return isTouPage ? 'accept_tou_next' : 'accept_privacy'; }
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
  targetEmail?: string;
}): Promise<string> {
  const {
    ffInstanceId,
    mailTabId,
    museTabId,
    baselineCodes,
    usedOtpCodes,
    isAborted,
    onStage,
    targetEmail,
  } = opts;
  const normalizedTargetEmail = String(targetEmail || '').trim().toLowerCase();
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const resendDelayMs = opts.resendDelayMs ?? 70_000;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let viewPhase = 0; // 0 = 收件箱(焦点), 1 = 收件箱(其他/Other), 2 = 垃圾邮件(Junk)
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
          const now = new Date();
          const curY = now.getFullYear();
          const curM = now.getMonth() + 1;
          const curD = now.getDate();
          const todayEpochDay = Math.floor(Date.UTC(curY, curM - 1, curD) / 86400000);
          const monthMap = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
          const parseDateDiffDays = (str) => {
            const s = String(str || '').trim();
            if (!s) return null;
            let y = curY, m = 0, d = 0;
            const ymd = s.match(/(\\d{4})[\\/\\-年](\\d{1,2})[\\/\\-月](\\d{1,2})/);
            if (ymd) { y = Number(ymd[1]); m = Number(ymd[2]); d = Number(ymd[3]); }
            else {
              const mdy = s.match(/\\b(\\d{1,2})[\\/\\-](\\d{1,2})[\\/\\-](\\d{4})\\b/);
              if (mdy) {
                const a = Number(mdy[1]), b = Number(mdy[2]); y = Number(mdy[3]);
                if (a === curM && b === curD) { m = a; d = b; }
                else if (a === curD && b === curM) { m = b; d = a; }
                else if (a > 12) { d = a; m = b; } else { m = a; d = b; }
              } else {
                const en1 = s.match(/\\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+(\\d{1,2})(?:,?\\s*(\\d{4}))?/i);
                const en2 = s.match(/\\b(\\d{1,2})\\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?(?:,?\\s*(\\d{4}))?/i);
                if (en1) { m = monthMap[en1[1].toLowerCase().slice(0, 3)]; d = Number(en1[2]); y = en1[3] ? Number(en1[3]) : curY; }
                else if (en2) { d = Number(en2[1]); m = monthMap[en2[2].toLowerCase().slice(0, 3)]; y = en2[3] ? Number(en2[3]) : curY; }
                else {
                  const md = s.match(/(?:^|\\s)(\\d{1,2})[\\/月](\\d{1,2})(?:日|\\b)/);
                  if (!md) return null;
                  const a = Number(md[1]), b = Number(md[2]);
                  if (a === curM && b === curD) { m = a; d = b; }
                  else if (a === curD && b === curM) { m = b; d = a; }
                  else if (a > 12) { d = a; m = b; } else { m = a; d = b; }
                }
              }
            }
            if (!m || !d || m > 12 || d > 31) return null;
            return Math.abs(todayEpochDay - Math.floor(Date.UTC(y, m - 1, d) / 86400000));
          };
          const isPureTimeText = (txt) => {
            const t = String(txt || '').trim();
            if (!t || /周|週|星期|mon|tue|wed|thu|fri|sat|sun|yesterday|昨天|昨日|\\d+[\\/\\-月]\\d+/i.test(t)) return false;
            return /^(?:(?:上午|下午|凌晨|中午|晚上|AM|PM)\\s*)?\\d{1,2}:\\d{2}(?:\\s*(?:AM|PM))?$/i.test(t);
          };
          const isRowFromToday = (row) => {
            const timeEls = Array.from(row.querySelectorAll('span[title], time'));
            let parsedDiff = null;
            let hasPureTime = false;
            for (const el of timeEls) {
              if (isPureTimeText(el.innerText || '')) hasPureTime = true;
              const diff = parseDateDiffDays(el.getAttribute('title') || '');
              if (diff !== null) { parsedDiff = diff; break; }
            }
            if (parsedDiff !== null) {
              if (parsedDiff === 0) return true;
              if (parsedDiff === 1 && hasPureTime) return true;
              return false;
            }
            if (hasPureTime) return true;
            const aria = row.getAttribute('aria-label') || '';
            const ariaDiff = parseDateDiffDays(aria);
            if (ariaDiff !== null) return ariaDiff === 0;
            if (/(?:周|週|星期)[一二三四五六日天]|\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Yesterday)\\b|昨天|昨日/i.test(aria)) return false;
            return false;
          };
          const pick = (txt) => {
            const s = String(txt || '');
            const cands = [];
            const re = /(^|[^#\\d])(\\d{6})(?!\\d)/g;
            let m;
            while ((m = re.exec(s)) !== null) {
              if (!exclude.has(m[2])) cands.push(m[2]);
            }
            if (cands.length === 0) return '';
            const ctx = s.match(/(?:code|verification|verify|otp|验证码|驗證碼|代码|代碼)[^0-9]{0,40}(\\d{6})(?!\\d)/i);
            if (ctx && !exclude.has(ctx[1])) return ctx[1];
            return cands[0];
          };
          const targetEmailLower = ${JSON.stringify(normalizedTargetEmail)};
          const targetLocal = targetEmailLower.includes('@') ? targetEmailLower.split('@')[0] : '';
          const targetPrefix = targetLocal.slice(0, Math.min(targetLocal.length, 8));
          const checkPreviewRecipient = (txt) => {
            if (!targetEmailLower) return 'match';
            const low = String(txt || '').toLowerCase();
            if (low.includes(targetEmailLower)) return 'match';
            const sentToMatch = low.match(/(?:此邮件发给|此電子郵件已傳送給|此邮件发送给|sent to)\\s+([a-z0-9._%+-]{4,}(?:@[a-z0-9.-]+)?)/i);
            if (sentToMatch) {
              const rec = sentToMatch[1].trim();
              if (rec === targetEmailLower) return 'match';
              if (!rec.includes('@') && targetLocal && (targetLocal.startsWith(rec) || (targetPrefix.length >= 5 && rec.startsWith(targetPrefix)))) return 'match';
              return 'mismatch';
            }
            const otherEmails = low.match(/[a-z0-9._%+-]+@(?:outlook|hotmail|live|msn)\\.[a-z0-9.-]+/gi) || [];
            if (otherEmails.length > 0) return otherEmails.some((e) => e.toLowerCase() === targetEmailLower) ? 'match' : 'mismatch';
            return 'unknown';
          };
          const checkPaneRecipient = (paneText) => {
            if (!targetEmailLower) return true;
            const low = String(paneText || '').toLowerCase();
            if (low.includes(targetEmailLower)) return true;
            const sentToMatch = low.match(/(?:此邮件发给|此電子郵件已傳送給|此邮件发送给|sent to)\\s+([a-z0-9._%+-]{4,}(?:@[a-z0-9.-]+)?)/i);
            if (sentToMatch) {
              const rec = sentToMatch[1].trim();
              return rec === targetEmailLower || (!rec.includes('@') && targetLocal.startsWith(rec));
            }
            const otherEmails = low.match(/[a-z0-9._%+-]+@(?:outlook|hotmail|live|msn)\\.[a-z0-9.-]+/gi) || [];
            if (otherEmails.length > 0) return otherEmails.some((e) => e.toLowerCase() === targetEmailLower);
            return false;
          };
          const rows = Array.from(document.querySelectorAll('[role="option"], [data-convid], [aria-label*="Muse" i], [aria-label*="Meta" i]'));
          const relevant = rows.filter((el) => {
            const t = (el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '');
            if (!/muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test(t)) return false;
            return isRowFromToday(el);
          });
          const rowsToOpen = [];
          for (const row of relevant.slice(0, 12)) {
            const txt = (row.getAttribute('aria-label') || '') + ' ' + (row.innerText || '');
            const recStatus = checkPreviewRecipient(txt);
            if (recStatus === 'mismatch') continue;
            if (recStatus === 'match') {
              const c = pick(txt);
              if (c) return c;
            }
            rowsToOpen.push(row);
          }
          for (const row of rowsToOpen.slice(0, 6)) {
            try {
              clickEl(row);
              await wait(800);
              const pane = document.querySelector('[aria-label*="阅读窗格" i], [aria-label*="讀取窗格" i], [aria-label*="Reading Pane" i], [role="main"]') || document.body;
              const ptxt = pane?.innerText || '';
              if (/muse|meta|facebook|verify|verification|security code|验证码|驗證碼|代码|代碼/i.test(ptxt) && checkPaneRecipient(ptxt)) {
                const c = pick(ptxt);
                if (c) return c;
              }
            } catch {}
          }
          const mainTxt = document.querySelector('[role="main"]')?.innerText || '';
          const mainDateDiff = parseDateDiffDays(mainTxt.slice(0, 500));
          if ((rowsToOpen.length > 0 || mainDateDiff === 0) && /muse|meta|verification|验证码|驗證碼/i.test(mainTxt) && checkPaneRecipient(mainTxt)) {
            const c = pick(mainTxt);
            if (c) return c;
          }
          return '';
        })()`,
        18_000,
      )
      .catch(() => '');

    if (typeof code === 'string' && /^\d{6}$/.test(code) && !baselineCodes.has(code) && !usedOtpCodes.has(code)) {
      const locLabel = viewPhase === 2 ? '（垃圾邮件）' : viewPhase === 1 ? '（收件箱·其他）' : '';
      renderLog(`[FirefoxOutlook] ${ffInstanceId} 成功提取验证码 ${code}${locLabel}`, 'success');
      return code;
    }

    // 每 7 秒切换一次 收件箱(焦点) → 收件箱(其他/Other) → 垃圾邮件 巡检
    if (Date.now() - lastFolderSwitchAt >= 7_000) {
      const nextPhase = (viewPhase + 1) % 3;
      const switched = await firefoxPoolManager
        .execInSpecificTab(
          ffInstanceId,
          mailTabId,
          `(() => {
            ${XRAY_HELPERS}
            const phase = ${JSON.stringify(nextPhase)};
            const findTabBtn = (re, bannerRe) => {
              const btns = Array.from(document.querySelectorAll('button, [role="tab"]'));
              return btns.find((el) => {
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || r.top > 360) return false;
                const t = (el.innerText || el.getAttribute('aria-label') || '').trim().split('\\n')[0].trim();
                return re.test(t) || (bannerRe ? bannerRe.test(t) : false);
              });
            };
            const findFolderItem = (re) => {
              const items = Array.from(document.querySelectorAll('[role="treeitem"], [data-folder-name], span, div'));
              return items.find((el) => {
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || r.left > 340) return false;
                const t = (el.innerText || el.getAttribute('title') || el.getAttribute('data-folder-name') || '').trim().split('\\n')[0].trim();
                return re.test(t);
              });
            };
            if (phase === 1) {
              const otherTab = findTabBtn(/^(其他|Other)$/i, /^其他(?:电子|電子)?(?:邮件|郵件)/i);
              if (otherTab) { clickEl(otherTab); return true; }
              return false;
            }
            if (phase === 0) {
              const focusTab = findTabBtn(/^(焦点|焦點|Focused)$/i, /^(?:焦点|焦點)(?:电子|電子)?(?:邮件|郵件)/i);
              if (focusTab) { clickEl(focusTab); return true; }
              const inboxItem = findFolderItem(/^(收件箱|收件匣|Inbox)$/i);
              if (inboxItem) { clickEl(inboxItem); return true; }
              return false;
            }
            const junkItem = findFolderItem(/^(垃圾邮件|垃圾电子邮件|垃圾郵件|垃圾電子郵件|Junk Email|Spam)$/i);
            if (junkItem) { clickEl(junkItem); return true; }
            const focusFallback = findTabBtn(/^(焦点|焦點|Focused)$/i, /^(?:焦点|焦點)(?:电子|電子)?(?:邮件|郵件)/i);
            if (focusFallback) { clickEl(focusFallback); return true; }
            return false;
          })()`,
          8_000,
        )
        .catch(() => false);
      viewPhase = nextPhase;
      if (switched) {
        onStage?.(
          viewPhase === 2
            ? 'Outlook · 巡检垃圾邮件等码…'
            : viewPhase === 1
              ? 'Outlook · 巡检收件箱「其他」等码…'
              : 'Outlook · 巡检收件箱等码…',
        );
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
