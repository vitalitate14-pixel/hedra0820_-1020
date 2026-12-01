import { evaluate, listPages } from './cdp';

/**
 * 复用 Chrome Profile 里已经登录好的 Google 会话，自动完成第三方站点（Dola / RunningHub / ChatGPT）的
 * 「Google 一键授权登录」弹窗选号与「继续」确认。
 * 若遇到密码/2FA/人机验证页，绝不强行绕过，直接返回 false 交由人工处理或切换下一账号。
 */

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

export async function completeGoogleOauthOnPort(
  port: number,
  expectedEmail: string,
  opts: {
    timeoutMs?: number;
    isAborted?: () => boolean;
    isDone?: () => Promise<boolean>;
    onLog?: (msg: string) => void;
  } = {},
): Promise<'completed' | 'need_manual' | 'timeout'> {
  const timeoutMs = opts.timeoutMs ?? 35_000;
  const deadline = Date.now() + timeoutMs;
  const wantEmail = String(expectedEmail || '').trim().toLowerCase();
  let sawGooglePage = false;
  let noGoogleChecks = 0;

  while (Date.now() < deadline) {
    if (opts.isAborted?.()) return 'timeout';
    const pages = await listPages(port, 2000);
    const gPage = pages.find(
      (p) => p.webSocketDebuggerUrl && /^https:\/\/accounts\.google\.com\//i.test(p.url || ''),
    );

    if (!gPage?.webSocketDebuggerUrl) {
      if (sawGooglePage) {
        // Google OAuth 弹窗已关闭或跳回目标站点，说明授权完成
        return 'completed';
      }
      noGoogleChecks++;
      if (opts.isDone && noGoogleChecks >= 3) {
        const done = await opts.isDone().catch(() => false);
        if (done) return 'completed';
      }
      await sleep(300);
      continue;
    }

    sawGooglePage = true;
    const step = await evaluate(
      gPage.webSocketDebuggerUrl,
      `((wantEmail) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 2 || r.height <= 2) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
        };
        const txt = (document.body?.innerText || '').slice(0, 1500);
        // 遇到密码/验证码/2FA 挑战则停止自动操作，交给人工
        const hasPassOrOtp = Boolean(
          Array.from(document.querySelectorAll('input[type="password"], input[name="Passwd"], input#totpPin, input[name="totpPin"], input[name="identifier"]')).find(isVis),
        );
        if (hasPassOrOtp) return 'need_manual';
        if (/captcha|verify it.?s you|确认是您本人|验证您的身份/i.test(txt) && !document.querySelector('[data-identifier], [data-email]')) {
          return 'need_manual';
        }

        // 1) Google 账号选择页（AccountChooser）
        const items = Array.from(document.querySelectorAll('[data-identifier], [data-email]')).filter(isVis);
        if (items.length > 0) {
          const exact = wantEmail
            ? items.find((el) => String(el.getAttribute('data-identifier') || el.getAttribute('data-email') || '').toLowerCase() === wantEmail)
            : null;
          const target = exact || items[0];
          if (target) {
            target.click();
            return 'clicked_account';
          }
        }

        // 2) OAuth 授权确认页（「继续 / Continue / 允许 / Allow」）
        const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => isVis(b) && !b.disabled);
        const confirmBtn = btns.find((b) => /^(继续|繼續|允许|允許|确认|確認|Continue|Allow|Confirm|Next)$/i.test((b.innerText || b.textContent || '').trim()));
        if (confirmBtn) {
          confirmBtn.click();
          return 'clicked_confirm';
        }

        return 'waiting';
      })(${JSON.stringify(wantEmail)})`,
      5000,
    ).catch(() => 'waiting');

    if (step === 'need_manual') {
      return 'need_manual';
    }
    if (step === 'clicked_account' || step === 'clicked_confirm') {
      opts.onLog?.(`🔐 已自动点击 Google 授权步骤（${step === 'clicked_account' ? '选择已登录账号' : '确认继续'}）`);
      await sleep(1600);
    } else {
      await sleep(700);
    }
  }
  return sawGooglePage ? 'completed' : 'timeout';
}
