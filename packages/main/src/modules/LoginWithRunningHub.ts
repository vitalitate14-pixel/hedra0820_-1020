/**
 * RunningHub (www.runninghub.ai) 自动登录/开通模块
 * 使用已有 Google 账号一键授权登录 RunningHub（首次登录即自动开通，并自动领取当日登录积分）
 * （type = 'runninghub_G'）
 */

import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { Browser, Page } from 'playwright-core';
import {
  AccountInfo,
  BrowserDisconnectedError,
  BrowserSession,
  LoginCallbacks,
  ensurePageReachedTarget,
  isBrowserConnected,
  launchBrowserSession,
  sleep,
} from './LoginCommon';
import { completeGoogleSignIn, waitForGooglePopup } from './LoginWithHeygen';

// 轻量入口页：未登录时会自动弹出登录框
const RH_START_URL = 'https://www.runninghub.ai/zh-cn/invite';

interface RhDomStepResult {
  action: 'logged_in' | 'google_btn' | 'open_login' | 'reloaded_expired' | 'waiting';
  points?: number | null;
  step?: string;
}

async function runRunningHubStep(
  page: Page,
  opts: { allowClick: boolean },
): Promise<RhDomStepResult> {
  return page.evaluate(async (arg) => {
    const isRhOrigin =
      location.origin === 'https://www.runninghub.ai' ||
      location.origin === 'https://runninghub.ai';
    if (!isRhOrigin || !document.body) {
      return { action: 'waiting' as const, step: '等待 RunningHub 页面加载…' };
    }

    const vis = (el: Element | null): el is HTMLElement => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) return false;
      const s = getComputedStyle(el);
      return s.visibility !== 'hidden' && s.display !== 'none';
    };

    const byText = (re: RegExp, sel = 'button, a, div, span, label') =>
      Array.from(document.querySelectorAll(sel)).filter((e) => {
        if (!vis(e)) return false;
        const txt = (e.textContent || '').trim();
        return txt.length > 0 && txt.length < 36 && re.test(txt);
      }) as HTMLElement[];

    const doClick = (el: HTMLElement) => {
      try {
        el.scrollIntoView({ block: 'center' });
      } catch {}
      el.click();
    };

    const readCookie = (k: string): string => {
      const m = (document.cookie || '').match(new RegExp('(?:^|;\\s*)' + k + '=([^;]+)'));
      return m ? decodeURIComponent(m[1]) : '';
    };

    // 优先使用最新 Cookie 中的 Rh-Accesstoken
    const ckTok = readCookie('Rh-Accesstoken');
    let tok = ckTok || localStorage.getItem('Rh-Accesstoken') || '';
    if (ckTok && localStorage.getItem('Rh-Accesstoken') !== ckTok) {
      try {
        localStorage.setItem('Rh-Accesstoken', ckTok);
      } catch {}
    }

    const promptLoginDom = (): RhDomStepResult => {
      if (!arg.allowClick) {
        return { action: 'waiting', step: '等待 RunningHub 页面响应…' };
      }

      const gBtn = byText(/^G?\s*Google\s*(登录|登入|login|sign\s*in)/i).pop();
      if (gBtn) {
        // 先勾选「登录即代表同意…」协议复选框
        const agree = Array.from(
          document.querySelectorAll(
            'input[type=checkbox], [role=checkbox], .ant-checkbox, [class*=agree] [class*=check], [class*=radio]',
          ),
        ).find((e) => {
          if (!vis(e)) return false;
          const wrapText = ((e.closest('label, div, p') || e).parentElement?.textContent || '');
          return /同意|agree/i.test(wrapText);
        }) as HTMLInputElement | HTMLElement | undefined;

        if (agree) {
          const isChecked =
            (agree as HTMLInputElement).checked ||
            agree.getAttribute('aria-checked') === 'true' ||
            /checked/.test(agree.className || '');
          if (!isChecked) doClick(agree as HTMLElement);
        } else {
          const t = byText(/登录即代表同意|agree/i, 'label, div, p, span').pop();
          if (t) {
            const c = t.querySelector('input, [class*=check], [class*=radio], i, span') as HTMLElement | null;
            doClick(c || t);
          }
        }
        doClick(gBtn);
        return { action: 'google_btn', step: '点击「Google 登录」' };
      }

      const openBtn = byText(/^(登录\/注册|登录|登入|Log\s*in|Sign\s*in)$/i).pop();
      if (openBtn) {
        doClick(openBtn);
        return { action: 'open_login', step: '打开 RunningHub 登录框' };
      }

      return { action: 'waiting', step: '等待 RunningHub 登录按钮…' };
    };

    if (!tok) {
      return promptLoginDom();
    }

    // 校验登录令牌是否有效，同时触发每日登录赠送积分领取
    const teamId = localStorage.getItem('currentTeamId');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      Authorization: 'Bearer ' + tok,
      client: 'WEB',
      'X-RH-Lang': 'zh-CN',
      'User-Language': 'zh_CN',
    };
    if (teamId && teamId !== '0' && teamId !== 'null') {
      headers['X-Team-Id'] = teamId;
    }

    const uid = localStorage.getItem('userId') || '';
    try {
      const uResp = await fetch('/uc/getUserInfo', {
        method: 'POST',
        headers,
        body: JSON.stringify(uid ? { userId: uid } : {}),
        credentials: 'include',
      });
      if (uResp.status === 401) {
        throw { code: 412 };
      }
      const uJson = await uResp.json().catch(() => null);
      if (uJson && Number(uJson.code) === 412) {
        throw { code: 412 };
      }
      const uData = uJson?.data || uJson || {};
      if (uData.id && !uid) {
        try {
          localStorage.setItem('userId', String(uData.id));
        } catch {}
      }

      let points: number | null =
        uData?.totalCoin != null && Number.isFinite(Number(uData.totalCoin))
          ? Number(uData.totalCoin)
          : null;
      try {
        const pResp = await fetch('/uc/point/summary', {
          method: 'POST',
          headers,
          body: '{}',
          credentials: 'include',
        });
        const pJson = await pResp.json().catch(() => null);
        const pData = pJson?.data || {};
        if (pData?.billingVersion === 'NEW' && pData?.balancePoint != null) {
          points = Number(pData.balancePoint);
        }
      } catch {}

      try {
        sessionStorage.removeItem('hedraRhReloginReload');
      } catch {}
      return { action: 'logged_in', points, step: 'RunningHub 已登录' };
    } catch (e: any) {
      if (Number(e?.code) === 412) {
        try {
          localStorage.removeItem('Rh-Accesstoken');
        } catch {}
        if (!sessionStorage.getItem('hedraRhReloginReload')) {
          try {
            sessionStorage.setItem('hedraRhReloginReload', '1');
            location.reload();
          } catch {}
          return { action: 'reloaded_expired', step: '登录令牌已过期，刷新重新登录…' };
        }
        return promptLoginDom();
      }
      return { action: 'waiting', step: '校验 RunningHub 登录状态中…' };
    }
  }, opts);
}

async function performRunningHubLogin(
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
    await page.goto(RH_START_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch {}
  await sleep(1.5);

  const deadline = Date.now() + 180_000;
  let googleDoneAt = 0;
  let lastClickAt = 0;

  while (Date.now() < deadline) {
    checkConnected();

    const pendingGoogle = await waitForGooglePopup(page.context(), page, 600);
    if (pendingGoogle) {
      await completeGoogleSignIn(pendingGoogle, accountInfo, accountInfo.email, callbacks);
      googleDoneAt = Date.now();
      lastClickAt = Date.now();
      await sleep(2);
      continue;
    }

    // Google OAuth 返回后给 RunningHub 最多 25 秒交换 token，期间不重复点击登录按钮
    const allowClick = googleDoneAt
      ? Date.now() - googleDoneAt > 25_000
      : Date.now() - lastClickAt > 2_000;

    let stepRes: RhDomStepResult;
    try {
      stepRes = await runRunningHubStep(page, { allowClick });
    } catch {
      checkConnected();
      await sleep(1);
      continue;
    }

    if (stepRes.action === 'logged_in') {
      console.log(`[RunningHub] ${accountInfo.email} 登录成功，积分：${stepRes.points ?? '未知'}`);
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

    if (stepRes.action === 'open_login' || stepRes.action === 'reloaded_expired') {
      lastClickAt = Date.now();
      await sleep(1.5);
      continue;
    }

    if (googleDoneAt > 0 && Date.now() - googleDoneAt > 35_000) {
      throw new Error('RunningHub 登录响应超时（Google 已通过但站点未完成登录），请稍后重试');
    }

    await sleep(1);
  }

  throw new Error('RunningHub 自动登录超时，请检查网络或手动完成验证');
}

export async function loginWithRunningHub(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeManual = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performRunningHubLogin(browserSession.page, browserSession.browser, accountInfo, callbacks)
      .then(async () => {
        if (closeManual) return;
        void bringToFront(browserSession.page, accountInfo.email, { reason: 'success' }).catch(() => {});
        await ensurePageReachedTarget(browserSession.page, callbacks?.targetUrl);
        callbacks?.onSuccess?.();
      })
      .catch(async (error) => {
        if (closeManual) return;
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，RunningHub 登录未完成'));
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
