/**
 * Dola (www.dola.com/chat/) 自动登录/开通模块
 * 使用已有 Google 账号一键授权登录 Dola（首次登录即自动开通，支持 Seedance 2.5 / 2.0）
 * 自动处理 18+ 年龄确认弹窗与验证码人工接力（type = 'dola_G'）
 */

import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { Browser, Page } from 'playwright-core';
import {
  AccountInfo,
  BrowserDisconnectedError,
  BrowserSession,
  LoginCallbacks,
  addHighlightBorder,
  ensurePageReachedTarget,
  isBrowserConnected,
  launchBrowserSession,
  removeHighlightBorder,
  sleep,
} from './LoginCommon';
import { completeGoogleSignIn, waitForGooglePopup } from './LoginWithHeygen';

const DOLA_CHAT_URL = 'https://www.dola.com/chat/';

async function hasDolaSessionCookie(page: Page): Promise<boolean> {
  try {
    const cookies = await page.context().cookies('https://www.dola.com');
    const names = new Set(cookies.filter((c) => c && c.value).map((c) => c.name));
    return (
      names.has('sessionid') ||
      names.has('sessionid_ss') ||
      names.has('sid_tt') ||
      names.has('uid_tt')
    );
  } catch {
    return false;
  }
}

interface DolaDomStepResult {
  action: 'age_modal' | 'google_btn' | 'open_login' | 'captcha' | 'logged_in' | 'waiting';
  step?: string;
}

async function runDolaDomStep(
  page: Page,
  opts: { allowClick: boolean; hasSessionCookie: boolean; googleDone: boolean },
): Promise<DolaDomStepResult> {
  return page.evaluate((arg) => {
    const vis = (el: Element | null): el is HTMLElement => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return false;
      const s = getComputedStyle(el);
      return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
    };

    const doClick = (target: HTMLElement | null): boolean => {
      if (!target || !vis(target)) return false;
      try {
        target.scrollIntoView({ block: 'center', inline: 'center' });
      } catch {}
      try {
        target.focus();
      } catch {}
      try {
        const r = target.getBoundingClientRect();
        const evOpts = {
          bubbles: true,
          cancelable: true,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
        };
        target.dispatchEvent(new PointerEvent('pointerdown', evOpts));
        target.dispatchEvent(new MouseEvent('mousedown', evOpts));
        target.dispatchEvent(new PointerEvent('pointerup', evOpts));
        target.dispatchEvent(new MouseEvent('mouseup', evOpts));
      } catch {}
      target.click();
      return true;
    };

    if (!document.body) {
      return { action: 'waiting' as const, step: '等待 Dola 页面加载…' };
    }

    const bodyText = document.body.innerText || '';

    // 1) 优先处理 18+ 年龄确认弹窗（"確認你的年齡 / 确认你的年龄"）
    const AGE_MODAL_RE =
      /確認你的年齡|确认你的年龄|年齢確認|確認.*年齡|确认.*年龄|Verify\s+your\s+age|Confirm\s+your\s+age|滿\s*18\s*[週周]?歲|满\s*18\s*周?岁|18\s*[週周]?[岁歳歲]|18\+/i;
    if (AGE_MODAL_RE.test(bodyText)) {
      const AGE_OK_BTN_RE =
        /^(確認|确认|確定|确定|確認する|同意|同意する|はい|是|已滿18週歲|已满18周岁|OK|Confirm|Yes|Continue|I\s*am\s*18\+)$/i;
      const AGE_NO_BTN_RE = /^(否|取消|いいえ|No|Cancel|Close|×|✕)$/i;
      const dialogs = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], .semi-modal-content, .semi-modal-wrap, [class*="modal" i], [class*="dialog" i]',
        ),
      ).filter((d) => vis(d) && AGE_MODAL_RE.test((d as HTMLElement).innerText || d.textContent || ''));
      const roots: Array<ParentNode> = dialogs.length > 0 ? dialogs : [document];
      for (const rootEl of roots) {
        const btn = Array.from(
          rootEl.querySelectorAll('button, [role="button"], .semi-button'),
        ).find((e) => {
          if (!vis(e)) return false;
          const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
          return !AGE_NO_BTN_RE.test(txt) && AGE_OK_BTN_RE.test(txt);
        }) as HTMLElement | undefined;
        if (btn && doClick(btn)) {
          return { action: 'age_modal' as const, step: '已点击 Dola 18+ 年龄确认弹窗' };
        }
        const leaf = Array.from(rootEl.querySelectorAll('div, span, a')).find((e) => {
          if (!vis(e) || e.childElementCount > 0) return false;
          const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
          return !AGE_NO_BTN_RE.test(txt) && AGE_OK_BTN_RE.test(txt);
        }) as HTMLElement | undefined;
        if (leaf && doClick(leaf)) {
          return { action: 'age_modal' as const, step: '已点击 Dola 18+ 年龄确认按钮' };
        }
      }
    }

    // 2) 检测是否触发图形/滑块验证码
    const captchaEl = document.querySelector(
      '#captcha_container, [id*="captcha" i], [class*="captcha-verify" i], iframe[src*="captcha" i]',
    );
    if (captchaEl && vis(captchaEl)) {
      return { action: 'captcha' as const, step: 'Dola 触发验证码，等待手动验证' };
    }

    const GOOGLE_BTN_RE =
      /(?:^|\s)Google\s*(?:登入|登录|で続ける|でログイン|login|log\s*in|sign\s*in|continue)|(?:通过|使用|以|用)\s*Google\s*(?:账号|账户|帳號|帳戶)?\s*(?:登录|登入|继续)?|(?:Continue|Sign\s*in|Log\s*in)\s*with\s*Google/i;
    const TOP_LOGIN_TEXT_RE = /^(登录|登入|ログイン|Log\s*in|Sign\s*in|登录\/注册|立即登录)$/i;

    // 3) 找登录弹窗或页面里的 Google 登录按钮
    const modalRoot =
      document.querySelector(
        '[data-testid="login_content"], [role="dialog"], .semi-modal-wrap, .semi-modal-content',
      ) || document;
    let googleOpt = Array.from(modalRoot.querySelectorAll('button, [role="button"], a')).find(
      (e) => {
        if (!vis(e)) return false;
        const t = (e.textContent || '').replace(/\s+/g, ' ').trim();
        return t.length < 48 && GOOGLE_BTN_RE.test(t);
      },
    ) as HTMLElement | undefined;

    if (!googleOpt) {
      const tidEl = document.querySelector(
        '[data-testid="login_third_google"], [data-testid="google_btn"], [class*="google-login"], [class*="GoogleLogin"]',
      );
      if (tidEl && vis(tidEl)) googleOpt = tidEl;
    }
    if (!googleOpt) {
      googleOpt = Array.from(document.querySelectorAll('button, [role="button"], a')).find(
        (e) => {
          if (!vis(e)) return false;
          const t = (e.textContent || '').replace(/\s+/g, ' ').trim();
          return t.length < 48 && GOOGLE_BTN_RE.test(t);
        },
      ) as HTMLElement | undefined;
    }

    // 4) 找页面右上角登录按钮（严格排除底部反馈/关于我们按钮）
    const maxHeaderTop = Math.max(160, (window.innerHeight || 800) * 0.35);
    const headerCandidates = Array.from(
      document.querySelectorAll(
        'button, [role="button"], a, [class*="login-btn-header"], [class*="login-btn"]',
      ),
    ).filter((e) => {
      if (!vis(e)) return false;
      const tid = String(e.getAttribute('data-testid') || '');
      if (
        tid.includes('not_login_aboutus') ||
        tid.includes('feedback') ||
        tid.includes('agreement')
      ) {
        return false;
      }
      const txt = (e.textContent || '').replace(/\s+/g, ' ').trim();
      if (!TOP_LOGIN_TEXT_RE.test(txt)) return false;
      const r = e.getBoundingClientRect();
      return r.top >= 0 && r.top <= maxHeaderTop;
    }) as HTMLElement[];

    headerCandidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.top - rb.top || rb.right - ra.right;
    });
    const openLoginBtn = headerCandidates[0] || null;

    // 5) 判断是否已登录：存在登录 Cookie 且界面没有“登录”按钮/弹窗
    if (arg.hasSessionCookie && !googleOpt && !openLoginBtn) {
      return { action: 'logged_in' as const, step: '已检测到 Dola 登录状态' };
    }

    if (!arg.allowClick) {
      return { action: 'waiting' as const, step: '等待 Dola 登录跳转完成…' };
    }

    if (googleOpt && vis(googleOpt)) {
      const agreeBox = document.querySelector(
        '[data-testid="login_agreement_check"] input[type="checkbox"]:not(:checked), [data-testid="login_agreement_check"][aria-checked="false"]',
      ) as HTMLElement | null;
      if (agreeBox && vis(agreeBox)) {
        doClick(agreeBox);
      }
      if (doClick(googleOpt)) {
        return { action: 'google_btn' as const, step: '点击「Google 登录」按钮' };
      }
    }

    if (openLoginBtn && doClick(openLoginBtn)) {
      return { action: 'open_login' as const, step: '点击右上角「登录」按钮' };
    }

    return { action: 'waiting' as const, step: '等待 Dola 页面按钮加载…' };
  }, opts);
}

async function performDolaLogin(
  page: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<void> {
  if (!accountInfo) {
    throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
  }

  const checkConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  try {
    await page.goto(DOLA_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch {}
  await sleep(1.5);

  const deadline = Date.now() + 180_000;
  let googleDoneAt = 0;
  let lastClickAt = 0;
  let captchaNotified = false;

  while (Date.now() < deadline) {
    checkConnected();

    // 若已经弹出了 Google 授权页，立即接管完成 Google 登录
    const pendingGoogle = await waitForGooglePopup(page.context(), page, 600);
    if (pendingGoogle) {
      await completeGoogleSignIn(pendingGoogle, accountInfo, accountInfo.email, callbacks);
      googleDoneAt = Date.now();
      lastClickAt = Date.now();
      await sleep(2);
      continue;
    }

    const hasCookie = await hasDolaSessionCookie(page);
    const allowClick = googleDoneAt
      ? Date.now() - googleDoneAt > 18_000
      : Date.now() - lastClickAt > 2_000;

    let stepRes: DolaDomStepResult;
    try {
      stepRes = await runDolaDomStep(page, {
        allowClick,
        hasSessionCookie: hasCookie,
        googleDone: googleDoneAt > 0,
      });
    } catch (e) {
      checkConnected();
      await sleep(1);
      continue;
    }

    if (stepRes.action === 'age_modal') {
      lastClickAt = Date.now();
      await sleep(1.5);
      continue;
    }

    if (stepRes.action === 'captcha') {
      if (!captchaNotified) {
        captchaNotified = true;
        await callbacks?.onWaitingForActions?.('Dola 触发图形/滑块验证码，请在浏览器窗口中手动完成验证');
        await bringToFront(page, accountInfo.email).catch(() => {});
        await addHighlightBorder(page).catch(() => {});
      }
      await sleep(1.5);
      continue;
    }

    if (captchaNotified) {
      captchaNotified = false;
      await removeHighlightBorder(page).catch(() => {});
    }

    if (stepRes.action === 'logged_in') {
      // Google 刚登录完多等 3.5 秒，给 Dola 的 18+ 年龄确认弹窗时间渲染并自动点掉
      if (googleDoneAt > 0 && Date.now() - googleDoneAt < 4_000) {
        await sleep(1.2);
        continue;
      }
      // 最终再检查一次是否出现年龄弹窗
      await runDolaDomStep(page, {
        allowClick: false,
        hasSessionCookie: true,
        googleDone: true,
      }).catch(() => {});
      return;
    }

    if (stepRes.action === 'google_btn') {
      lastClickAt = Date.now();
      const googleAuthPage = await waitForGooglePopup(page.context(), page, 15_000);
      if (googleAuthPage) {
        await completeGoogleSignIn(googleAuthPage, accountInfo, accountInfo.email, callbacks);
        googleDoneAt = Date.now();
        lastClickAt = Date.now();
        await sleep(2.5);
      } else {
        await sleep(1.5);
      }
      continue;
    }

    if (stepRes.action === 'open_login') {
      lastClickAt = Date.now();
      await sleep(1.2);
      continue;
    }

    if (googleDoneAt > 0 && Date.now() - googleDoneAt > 35_000 && !hasCookie) {
      throw new Error('Dola 登录同步超时（Google 已通过但站点未完成登录），请稍后重试');
    }

    await sleep(1);
  }

  throw new Error('Dola 自动登录超时，请检查网络或手动完成验证');
}

export async function loginWithDola(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeManual = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performDolaLogin(browserSession.page, browserSession.browser, accountInfo, callbacks)
      .then(async () => {
        if (closeManual) return;
        void bringToFront(browserSession.page, accountInfo.email, { reason: 'success' }).catch(() => {});
        await ensurePageReachedTarget(browserSession.page, callbacks?.targetUrl);
        callbacks?.onSuccess?.();
      })
      .catch(async (error) => {
        if (closeManual) return;
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，Dola 登录未完成'));
          return;
        }
        await callbacks?.onError?.(error as Error);
        await browserSession.closeBrowser();
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closeManual = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    callbacks?.onError?.(error as Error);
    throw error;
  }
}
