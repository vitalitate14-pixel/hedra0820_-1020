/* eslint-disable no-undef */
(() => {
  if (window.__HEDRA_FF_LOGIN_HELPER__) return;
  window.__HEDRA_FF_LOGIN_HELPER__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let ctx = null;
  let barEl = null;
  let statusEl = null;
  let autoStepExecuted = new Set();
  let autoPaused = false;

  function setStatus(text, color = '#93c5fd') {
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.style.color = color;
    }
  }

  function isVisible(el) {
    if (!el || el.disabled) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isCaptchaActuallyVisible() {
    const els = Array.from(
      document.querySelectorAll(
        '#captchaimg, img[src*="/Captcha?"], input[name="ca"], iframe[src*="recaptcha"][src*="anchor"]:not([src*="size=invisible"]), iframe[src*="recaptcha"][src*="bframe"]',
      ),
    );
    return els.some((el) => {
      if (!isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 30 || r.height <= 30) return false;
      // Google SPA 过完人机验证后常把旧 bframe 移到视口外（如 top: -10000px），必须确认在当前可见视口内
      return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    });
  }

  function setInputValue(input, val) {
    if (!input) return false;
    const strVal = String(val ?? '');
    try { input.focus(); } catch (_) {}
    try {
      input.select?.();
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, strVal);
    } catch (_) {}

    if (input.value !== strVal) {
      try {
        const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) {
          setter.call(input, strVal);
        } else {
          input.value = strVal;
        }
      } catch (_) {
        input.value = strVal;
      }
    }

    const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
    const rawWin = window.wrappedJSObject || window;
    const rawInp = input.wrappedJSObject || input;
    let dispatchedPage = false;
    try {
      if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
        rawInp.dispatchEvent(
          new rawWin.InputEvent(
            'input',
            toPage({ bubbles: true, cancelable: true, composed: true, data: strVal, inputType: 'insertText' }),
          ),
        );
        rawInp.dispatchEvent(new rawWin.Event('change', toPage({ bubbles: true, cancelable: true })));
        rawInp.dispatchEvent(new rawWin.KeyboardEvent('keyup', toPage({ bubbles: true, key: strVal.slice(-1) || '0' })));
        dispatchedPage = true;
      }
    } catch (_) {}
    if (!dispatchedPage) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }

  function clickNextButton(selectors, fallbackInput) {
    const triggerClick = (el) => {
      try { el.scrollIntoView({ block: 'nearest' }); } catch (_) {}
      const rawEl = el.wrappedJSObject || el;
      try { rawEl.click(); } catch (_) { el.click(); }
    };
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isVisible(btn)) {
        triggerClick(btn);
        return true;
      }
    }
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
    const hit = buttons.find((b) => /^(下一步|继续|Next|Continue|验证|Verify)$/i.test((b.innerText || '').trim()));
    if (hit) {
      triggerClick(hit);
      return true;
    }
    if (fallbackInput) {
      try {
        const toPage = (obj) => (typeof cloneInto === 'function' ? cloneInto(obj, window) : obj);
        const rawWin = window.wrappedJSObject || window;
        const rawInp = fallbackInput.wrappedJSObject || fallbackInput;
        if (rawWin && rawWin !== window && typeof cloneInto === 'function') {
          rawInp.dispatchEvent(new rawWin.KeyboardEvent('keydown', toPage({ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })));
          rawInp.dispatchEvent(new rawWin.KeyboardEvent('keyup', toPage({ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })));
        } else {
          fallbackInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }
        return true;
      } catch (_) {}
    }
    return false;
  }

  async function copyText(val, label) {
    if (!val) {
      setStatus(`未配置${label}`, '#fca5a5');
      return;
    }
    try {
      await navigator.clipboard.writeText(val);
      setStatus(`已复制${label} ✓`, '#86efac');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = val;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setStatus(`已复制${label} ✓`, '#86efac');
    }
  }

  async function fillCurrentStep(manual = false) {
    if (!ctx) return;
    const url = location.href;
    const host = location.hostname;
    const path = location.pathname || '';

    const SKIP_RE =
      /^\s*(?:跳过|跳過|略過|暂不|暫不|暂时不要|暫時不要|以后再说|以後再說|稍后再说|稍後再說|稍后|稍後|不用了|不，谢谢|不，謝謝|以后提醒我|以後提醒我|取消|Skip|Not now|No thanks|No, thanks|Remind me later|Maybe later|Cancel|スキップ|後で|今はしない|キャンセル|건너뛰기|나중에|취소|Omitir|Saltar|Ahora no|No, gracias|Pular|Ignorar|Agora não|Passer|Pas maintenant|Non merci|Überspringen|Nicht jetzt|Nein danke|Salta|Non ora|No grazie|Overslaan|Niet nu|Pomiń|Nie teraz|Пропустить|Не сейчас|Bỏ qua|Để sau|Lewati|Atla|Şimdi değil|ข้าม)\s*$/i;
    const OPTIONAL_TEXT_RE =
      /住址|家庭地址|居住地址|添加辅助|添加輔助|辅助(?:邮箱|电子邮件|电话|手机)|輔助(?:電子郵件|電話)|(?:恢复|备用|找回)(?:邮箱|电子邮件|电话|手机)|新增備援|備援(?:電子郵件|電話)|简化登录|簡化登入|home address|recovery (?:phone|email)|add (?:a )?recovery|simplify your sign-in/i;

    const isPostLoginOptional =
      host === 'gds.google.com' ||
      (host === 'myaccount.google.com' &&
        /^\/(?:u\/\d+\/)?(?:interstitials|signinoptions\/recovery-options-collection|recovery-options-collection)(?:\/|$)/.test(path));

    // 0. 登录后可选资料补充页（住址 / 辅助邮箱 / 简化登录 / gds.google.com / interstitials / speedbump）
    if (!path.includes('/challenge/') && (isPostLoginOptional || path.includes('/speedbump') || (host === 'accounts.google.com' && OPTIONAL_TEXT_RE.test((document.body?.innerText || '').slice(0, 1200))))) {
      const skipBtn = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"]')).find(
        (el) => isVisible(el) && SKIP_RE.test((el.innerText || el.textContent || '').trim()),
      );
      if (skipBtn) {
        const key = 'skip_' + host + '_' + path;
        if (manual || !autoStepExecuted.has(key)) {
          autoStepExecuted.add(key);
          setStatus(`已自动跳过「${(skipBtn.innerText || skipBtn.textContent || '').trim()}」…`, '#86efac');
          skipBtn.click();
          return;
        }
      } else if (isPostLoginOptional) {
        setStatus('已跳过登录后资料补充页，前往账号中心…', '#86efac');
        location.href = 'https://myaccount.google.com/personal-info?hl=zh-CN';
        return;
      }
    }

    // 已经成功进入 Google 账户主页 -> 按配置决定是否自动跳转目标页（Flow 或 muse.ai）
    if (host === 'myaccount.google.com' && !path.startsWith('/intro') && !isPostLoginOptional) {
      autoPaused = true;
      await browser.runtime.sendMessage({ type: 'dismiss_login_helper' }).catch(() => {});
      if (ctx.targetRedirectUrl) {
        setStatus('Google 已登录，正在前往目标页面…', '#86efac');
        location.href = ctx.targetRedirectUrl;
      } else if (ctx.autoRedirectMuse === true) {
        setStatus('Google 已登录，正在前往 muse.ai…', '#86efac');
        location.href = 'https://muse.ai/';
      } else {
        setStatus('Google 账号已登录 ✓', '#86efac');
      }
      return;
    }

    // 0.5 无法登录 / 无法验证账号归属 / 账号已删除：直接提示并停止反复点击
    if (host === 'accounts.google.com') {
      const headings = Array.from(document.querySelectorAll('h1, [role="heading"]'))
        .filter(isVisible)
        .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
        .join(' ');
      const bodySnap = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 1600);
      if (
        /\/(?:rejected|ootp|recovery)(?:\/|$)/i.test(path) ||
        /(?:无法登录|無法登入|Couldn['’]t sign you in)/i.test(headings) ||
        /Google\s*无法验证此账号归您所有|Google\s*無法驗證這個帳戶是您所有|Google\s*couldn['’]t verify this account belongs to you|couldn['’]t verify it['’]s you/i.test(bodySnap)
      ) {
        setStatus('无法登录：Google 无法验证此账号归您所有（将自动跳过）', '#fca5a5');
        return;
      }

      // Google 偶发「出了点问题 / Something went wrong」临时报错页：自动点「下一步/重试」最多 3 次
      const hasAnyAuthInput = Boolean(
        document.querySelector('input[type="password"], input[name="Passwd"], input[type="email"], input#identifierId, input#totpPin'),
      );
      if (
        !hasAnyAuthInput &&
        (/\/(?:unknownerror|error)(?:\/|$)/i.test(path) ||
          /(出了点问题|出了點問題|发生错误|發生錯誤|Something went wrong|Sorry,\s*something went wrong)/i.test(bodySnap))
      ) {
        const retries = Number(window.__HEDRA_FF_ERR_RETRY__ || 0);
        if (retries < 3) {
          window.__HEDRA_FF_ERR_RETRY__ = retries + 1;
          const retryBtn = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]'))
            .filter(isVisible)
            .find((b) => /^(下一步|继续|繼續|重试|重試|再试一次|再試一次|Next|Try again|Retry|Continue)$/i.test((b.innerText || '').trim()));
          if (retryBtn) {
            setStatus(`遇到临时错误页，自动重试 (${retries + 1}/3)…`, '#fcd34d');
            retryBtn.click();
            return;
          }
        }
      }
    }

    // 0.8 Google 常见同意/授权确认页（不包含任何 /challenge/ 验证页与「恢复账号」页）
    if (
      !path.includes('/challenge/') &&
      (url.includes('accounts.google.com') ||
        url.includes('gds.google.com') ||
        url.includes('consent.google.com'))
    ) {
      const optBtns = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).filter(isVisible);
      const consentBtn = optBtns.find((b) =>
        /^(我同意|全部接受|允许|允許|继续|繼續|以后再说|以後再說|暂不|暫不|跳过|跳過|确认|確認|I agree|Agree|Accept all|Allow|Continue|Skip|Not now|Confirm|No thanks|Done|完成)$/i.test(
          ((b.innerText || b.value || '') + '').trim(),
        ),
      );
      if (consentBtn && !document.querySelector('input[type="password"], input[type="email"], input#totpPin')) {
        const key = 'consent_' + location.pathname;
        if (manual || !autoStepExecuted.has(key)) {
          autoStepExecuted.add(key);
          setStatus(`已自动点击「${((consentBtn.innerText || consentBtn.value || '') + '').trim()}」…`, '#86efac');
          consentBtn.click();
          return;
        }
      }
    }

    // 1. 2FA TOTP 验证码页（对齐 Chrome 登录：等动画稳定 + 最多自动重试 3 次，临界过期前自动等新码）
    const totpInput = Array.from(
      document.querySelectorAll('input#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]'),
    ).find(isVisible);
    if (totpInput && (url.includes('challenge/totp') || totpInput.id === 'totpPin' || totpInput.name === 'totpPin')) {
      if (!manual && autoStepExecuted.has('totp')) return;
      if (!ctx.hasTotp) {
        setStatus('该账号未存 2FA 密钥，无法自动验证', '#fca5a5');
        return;
      }
      autoStepExecuted.add('totp');
      delete document.documentElement.dataset.hedraFfTotpExhausted;

      // 刚切入 challenge/totp 时 Google 页面有过渡动画，先等 500ms 稳定再填码，避免提交丢包
      if (!manual) await sleep(500);

      let lastUsedCode = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (autoPaused) return;
        const curInput = Array.from(
          document.querySelectorAll('input#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]'),
        ).find(isVisible);
        if (!curInput || !location.href.includes('challenge/totp')) return;

        const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
        if (remaining <= 3) {
          setStatus(`2FA 验证码即将刷新（剩 ${remaining}s），等待新码…`, '#93c5fd');
          await sleep((remaining + 1) * 1000);
        }

        setStatus(`正在实时计算 6 位 2FA 验证码 (第 ${attempt}/3 次)…`, '#93c5fd');
        const res = await browser.runtime.sendMessage({ type: 'request_live_totp', accountId: ctx.accountId }).catch(() => null);
        if (!res || !res.ok || !res.code) {
          setStatus(res?.error || '获取 2FA 验证码失败', '#fca5a5');
          document.documentElement.dataset.hedraFfTotpExhausted = 'true';
          return;
        }

        const code = String(res.code).replace(/\D/g, '').padStart(6, '0');
        // 如果上一次提交的是同一个码且被拒（不是空值导致），等下一个 30s 周期拿新码再试
        if (attempt > 1 && code === lastUsedCode && curInput.getAttribute('aria-invalid') === 'true') {
          const waitSec = 30 - (Math.floor(Date.now() / 1000) % 30) + 1;
          if (waitSec <= 12) {
            setStatus(`等待 ${waitSec}s 刷新下一组 2FA 验证码再试…`, '#fcd34d');
            await sleep(waitSec * 1000);
            continue;
          }
        }
        lastUsedCode = code;

        setInputValue(curInput, '');
        await sleep(80);
        setInputValue(curInput, code);
        if ((curInput.value || '').trim() !== code) {
          await sleep(120);
          setInputValue(curInput, code);
        }
        setStatus(`已填入 2FA 验证码 (${code})，提交中…`, '#86efac');
        await sleep(450);
        clickNextButton(['#totpNext button', '#totpNext'], curInput);

        // 等待 Google 校验跳转（最长等 2.8s）
        const waitEnd = Date.now() + 2800;
        while (Date.now() < waitEnd) {
          await sleep(250);
          if (!location.href.includes('challenge/totp')) return;
        }
      }

      if (location.href.includes('challenge/totp')) {
        document.documentElement.dataset.hedraFfTotpExhausted = 'true';
        setStatus('2FA 验证码多次提交未通过，请核对 2FA 密钥', '#fca5a5');
      }
      return;
    }

    // 2. 密码输入页（优先于人机验证残留 iframe 检测，过完人机验证跳到密码页后立即自动填密码）
    const pwdInput = Array.from(
      document.querySelectorAll('input[type="password"], input[name="Passwd"]'),
    ).find(isVisible);
    if (pwdInput) {
      if (pwdInput.getAttribute('aria-invalid') === 'true') {
        setStatus('密码错误或已被更改，已停止重试', '#fca5a5');
        return;
      }
      if (!manual && autoStepExecuted.has('pwd')) return;
      if (!ctx.password) {
        setStatus('该账号未配置密码，请手动输入', '#fcd34d');
        return;
      }
      autoStepExecuted.add('pwd');
      setInputValue(pwdInput, ctx.password);
      setStatus('已自动填入密码并提交 ✓', '#86efac');
      await sleep(320);
      clickNextButton(['#passwordNext button', '#passwordNext']);
      return;
    }

    // 3. 账号切换列表（如果已列出该邮箱，直接点选；否则点「使用其他账号」）
    const accountTiles = Array.from(document.querySelectorAll('[data-identifier]')).filter(isVisible);
    if (accountTiles.length > 0 && (!manual ? !autoStepExecuted.has('chooser') : true)) {
      const targetEmailLower = String(ctx.email || '').toLowerCase();
      const exactTile = accountTiles.find(
        (el) => String(el.getAttribute('data-identifier') || '').toLowerCase() === targetEmailLower,
      );
      if (exactTile) {
        autoStepExecuted.add('chooser');
        setStatus('已在列表选中当前容器账号…', '#86efac');
        exactTile.click();
        return;
      }
      const useAnother = Array.from(document.querySelectorAll('li, div[role="link"], div[role="button"]'))
        .filter(isVisible)
        .find((el) => /Use another account|使用其他帐号|使用其他账号|添加账号/i.test((el.innerText || '').trim()));
      if (useAnother) {
        autoStepExecuted.add('chooser');
        useAnother.click();
        return;
      }
    }

    // 4. 邮箱输入页（若当前页嵌有可见图片验证码 input[name="ca"]，不反复点下一步）
    const emailInput = Array.from(
      document.querySelectorAll('input[type="email"], input#identifierId, input[name="identifier"]'),
    ).find(isVisible);
    if (emailInput) {
      if (emailInput.getAttribute('aria-invalid') === 'true') {
        setStatus('Google 提示账号不存在或邮箱无效', '#fca5a5');
        return;
      }
      const embeddedCaptcha = Array.from(document.querySelectorAll('#captchaimg, input[name="ca"]')).some(isVisible);
      if (embeddedCaptcha) {
        setStatus('邮箱页出现图片验证码，请手动完成验证', '#fcd34d');
        return;
      }
      if (!manual && autoStepExecuted.has('email')) return;
      autoStepExecuted.add('email');
      setInputValue(emailInput, ctx.email || '');
      setStatus('已自动填入邮箱并下一步 ✓', '#86efac');
      await sleep(300);
      clickNextButton(['#identifierNext button', '#identifierNext']);
      return;
    }

    // 5. 无输入框的验证页：人机验证停在当前页等手动勾选；Passkey / 手机确认 / 选择方式页切到 2FA
    if (url.includes('challenge/') || url.includes('signin/')) {
      const bodyTxtCheck = (document.body?.innerText || '').slice(0, 1500);
      if (
        path.includes('/challenge/recaptcha') ||
        isCaptchaActuallyVisible() ||
        /人机验证|人機驗證|不是机器人|不是機器人|not a robot|prove you.?re not a robot/i.test(bodyTxtCheck)
      ) {
        setStatus('检测到人机验证，请手动勾选验证（不会点「试试其他方式」）', '#fcd34d');
        return;
      }

      const items = Array.from(document.querySelectorAll('[data-challengetype="6"], li, div[role="link"], div[role="button"]')).filter(isVisible);
      const authItem = items.find((el) => {
        if (el.getAttribute('data-challengetype') === '6') return true;
        const t = (el.innerText || '').trim();
        return t.length < 90 && /Google Authenticator|身份验证器|驗證器|verification code from/i.test(t);
      });
      if (authItem && (manual || !autoStepExecuted.has('choose_totp'))) {
        autoStepExecuted.add('choose_totp');
        setStatus('已自动选择身份验证器 (2FA)…', '#93c5fd');
        authItem.click();
        return;
      }

      if (!autoStepExecuted.has('try_other_' + location.pathname)) {
        const tryOtherBtn = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(isVisible).find((b) =>
          /^(试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|使用其他方式|Try another way|More ways to verify|別の方法|다른 방법|otra manera|otra forma|outra forma|outra maneira|autre méthode|autre façon|andere Option|anderen Weg|altro metodo|другой способ|cara lain|başka bir yöntem)/i.test(
            (b.innerText || '').trim(),
          ),
        );
        if (tryOtherBtn && (url.includes('challenge/pk/') || url.includes('challenge/dp') || url.includes('challenge/az') || url.includes('challenge/qr') || url.includes('challenge/selection'))) {
          autoStepExecuted.add('try_other_' + location.pathname);
          setStatus('检测到验证拦截，自动尝试「其他登录方式」…', '#93c5fd');
          tryOtherBtn.click();
          return;
        }
      }

      if (/扫描.*二维码|扫.*二维码|用手机.*扫描|Scan.*QR\s*code|QR\s*code/i.test(bodyTxtCheck)) {
        setStatus('需要手机扫描二维码验证（将自动跳过）', '#fca5a5');
        return;
      }
    }

    if (manual) {
      setStatus('当前页面未识别到输入框，可使用上方复制按钮', '#fcd34d');
    }
  }

  function renderHelperBar() {
    if (barEl || !ctx || !document.body) return;
    barEl = document.createElement('div');
    barEl.style.cssText = [
      'position:fixed',
      'top:10px',
      'right:12px',
      'z-index:2147483647',
      'background:rgba(15,23,42,0.94)',
      'color:#f8fafc',
      'padding:8px 11px',
      'border-radius:10px',
      'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
      'border:1px solid rgba(251,146,60,0.65)',
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'max-width:440px',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:600;color:#fdba74;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    title.textContent = `🦊 容器 [${ctx.containerName || '专属'}] · ${ctx.email || ''}`;

    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.title = '关闭辅助条';
    closeBtn.style.cssText = 'background:transparent;border:none;color:#94a3b8;cursor:pointer;font-size:13px;padding:0 3px;';
    closeBtn.onclick = () => {
      autoPaused = true;
      browser.runtime.sendMessage({ type: 'dismiss_login_helper' }).catch(() => {});
      barEl.remove();
      barEl = null;
    };
    header.appendChild(title);
    header.appendChild(closeBtn);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;margin-bottom:5px;';

    const mkBtn = (label, bg, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText = `background:${bg};color:#fff;border:none;border-radius:5px;padding:3px 7px;font-size:11.5px;cursor:pointer;font-weight:500;`;
      b.onclick = onClick;
      return b;
    };

    actions.appendChild(mkBtn('⚡ 填入当前步', '#ea580c', () => fillCurrentStep(true)));
    actions.appendChild(mkBtn('📧 复制邮箱', '#334155', () => copyText(ctx.email, '邮箱')));
    actions.appendChild(mkBtn('🔑 复制密码', '#334155', () => copyText(ctx.password, '密码')));
    if (ctx.hasTotp) {
      actions.appendChild(
        mkBtn('🔢 复制2FA', '#0284c7', async () => {
          const res = await browser.runtime.sendMessage({ type: 'request_live_totp', accountId: ctx.accountId }).catch(() => null);
          if (res?.ok && res.code) {
            await copyText(res.code, `2FA(${res.code})`);
          } else {
            setStatus(res?.error || '生成2FA失败', '#fca5a5');
          }
        }),
      );
    }
    actions.appendChild(
      mkBtn('➡️ 进 muse.ai', '#16a34a', () => {
        browser.runtime.sendMessage({ type: 'dismiss_login_helper' }).catch(() => {});
        location.href = 'https://muse.ai/';
      }),
    );

    statusEl = document.createElement('div');
    statusEl.style.cssText = 'font-size:11px;color:#93c5fd;';
    statusEl.textContent = '自动辅助填充已就绪…';

    barEl.appendChild(header);
    barEl.appendChild(actions);
    barEl.appendChild(statusEl);
    document.body.appendChild(barEl);
  }

  (async () => {
    const info = await browser.runtime.sendMessage({ type: 'get_login_helper_context' }).catch(() => null);
    if (!info || !info.active) return;
    ctx = info;
    renderHelperBar();
    await sleep(450);
    if (!autoPaused) await fillCurrentStep(false);

    let lastPath = location.pathname;
    const timer = setInterval(() => {
      if (autoPaused || !ctx) {
        clearInterval(timer);
        return;
      }
      // Google 登录为 SPA 跳转（例如 recaptcha -> pwd 或 pwd -> recaptcha -> pwd），路径变化时重置单步防重集合
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        autoStepExecuted.clear();
      }
      if (!barEl && document.body) renderHelperBar();
      fillCurrentStep(false).catch(() => {});
    }, 1000);
  })();
})();
