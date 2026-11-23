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
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function setInputValue(input, val) {
    if (!input) return false;
    input.focus();
    try {
      const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
      const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(input, val);
      } else {
        input.value = val;
      }
    } catch (_) {
      input.value = val;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function clickNextButton(selectors) {
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isVisible(btn)) {
        btn.click();
        return true;
      }
    }
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
    const hit = buttons.find((b) => /^(下一步|继续|Next|Continue|验证|Verify)$/i.test((b.innerText || '').trim()));
    if (hit) {
      hit.click();
      return true;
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

    // 已经成功进入 Google 账户主页 -> 按配置决定是否自动跳转 muse.ai
    if (location.hostname === 'myaccount.google.com') {
      if (ctx.autoRedirectMuse === true) {
        setStatus('Google 已登录，正在前往 muse.ai…', '#86efac');
        await browser.runtime.sendMessage({ type: 'dismiss_login_helper' }).catch(() => {});
        location.href = 'https://muse.ai/';
      } else {
        setStatus('Google 账号已登录 ✓', '#86efac');
      }
      return;
    }

    // 4.5 Google 常见可选弹窗/确认页（跳过补充信息 / 我同意 / 授权允许 / 继续）
    if (
      url.includes('accounts.google.com') ||
      url.includes('gds.google.com') ||
      url.includes('consent.google.com')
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

    // 1. 2FA TOTP 验证码页
    const totpInput = Array.from(
      document.querySelectorAll('input#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]'),
    ).find(isVisible);
    if (totpInput && (url.includes('challenge/totp') || totpInput.id === 'totpPin' || totpInput.name === 'totpPin')) {
      if (!manual && autoStepExecuted.has('totp')) return;
      if (!ctx.hasTotp) {
        setStatus('该账号未存 2FA 密钥，请手动输入验证码', '#fcd34d');
        return;
      }
      autoStepExecuted.add('totp');
      setStatus('正在实时计算 6 位 2FA 验证码…', '#93c5fd');
      const res = await browser.runtime.sendMessage({ type: 'request_live_totp', accountId: ctx.accountId }).catch(() => null);
      if (res && res.ok && res.code) {
        setInputValue(totpInput, res.code);
        setStatus(`已填入 2FA 验证码 (${res.code}) ✓`, '#86efac');
        await sleep(320);
        clickNextButton(['#totpNext button', '#totpNext']);
      } else {
        setStatus(res?.error || '获取 2FA 验证码失败', '#fca5a5');
      }
      return;
    }

    // 1.5 如果卡在「选择验证方式」或 Passkey/扫码页，优先切到 Google Authenticator (2FA) 或点「试试其他方式」
    if (url.includes('challenge/') || url.includes('signin/')) {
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

      if (
        !document.querySelector('input[type="password"], input[type="email"], input#totpPin') &&
        !autoStepExecuted.has('try_other_' + location.pathname)
      ) {
        const tryOtherBtn = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(isVisible).find((b) =>
          /^(试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|使用其他方式|Try another way|More ways to verify)/i.test(
            (b.innerText || '').trim(),
          ),
        );
        if (tryOtherBtn && (url.includes('challenge/pk/') || url.includes('challenge/dp') || url.includes('challenge/'))) {
          autoStepExecuted.add('try_other_' + location.pathname);
          setStatus('检测到验证拦截，自动尝试「其他登录方式」…', '#93c5fd');
          tryOtherBtn.click();
          return;
        }
      }

      const bodyTxt = (document.body?.innerText || '').slice(0, 1200);
      if (
        /扫描.*二维码|扫.*二维码|用手机.*扫描|Scan.*QR\s*code|QR\s*code/i.test(bodyTxt) &&
        !document.querySelector('input[type="password"], input[type="email"], input#totpPin')
      ) {
        setStatus('需要手机扫描二维码验证（已记录，无法自动验证）', '#fca5a5');
        return;
      }
    }

    // 2. 密码输入页
    const pwdInput = Array.from(
      document.querySelectorAll('input[type="password"], input[name="Passwd"]'),
    ).find(isVisible);
    if (pwdInput) {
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

    // 4. 邮箱输入页
    const emailInput = Array.from(
      document.querySelectorAll('input[type="email"], input#identifierId, input[name="identifier"]'),
    ).find(isVisible);
    if (emailInput) {
      if (!manual && autoStepExecuted.has('email')) return;
      autoStepExecuted.add('email');
      setInputValue(emailInput, ctx.email || '');
      setStatus('已自动填入邮箱并下一步 ✓', '#86efac');
      await sleep(300);
      clickNextButton(['#identifierNext button', '#identifierNext']);
      return;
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

    const timer = setInterval(() => {
      if (autoPaused || !ctx) {
        clearInterval(timer);
        return;
      }
      if (!barEl && document.body) renderHelperBar();
      fillCurrentStep(false).catch(() => {});
    }, 1100);
  })();
})();
