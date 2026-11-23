import { bringToFront } from '@main/helpers/bringToFrontHelper';
import { renderLog } from '@main/helpers/LogsHelper';
import {
  AccountInfo,
  BrowserDisconnectedError,
  BrowserSession,
  LoginCallbacks,
  launchBrowserSession,
} from './LoginCommon';
import { ensureOutlookReadyAndSnapshot } from './OutlookMailHelper';

/**
 * 独立使用谷歌浏览器（Chrome）自动登录 Outlook / Hotmail / Live 邮箱。
 * 复用 OutlookMailHelper 的账密、2FA（TOTP）、中间提示页自动跳过逻辑；
 * 遇到真人验证时自动暂停高亮等待人工完成，不会直接关窗打断。
 */
export async function loginWithOutlook(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closedManually = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    ensureOutlookReadyAndSnapshot(
      browserSession.page,
      browserSession.browser,
      accountInfo,
      (msg) => renderLog(`[Outlook登录] ${accountInfo.email}: ${msg}`, 'info'),
      { waitForManualOnCaptcha: true, callbacks },
    )
      .then(async () => {
        if (closedManually) {
          return;
        }
        await callbacks?.onSuccess?.();
        try {
          await bringToFront(browserSession.page, accountInfo.email, { reason: 'success' });
        } catch {
          // 登录状态已确认，忽略窗口置顶异常
        }
      })
      .catch(async (error) => {
        if (closedManually) {
          return;
        }
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，Outlook 登录未完成'));
          return;
        }
        await callbacks?.onError?.(error as Error);
        await browserSession.closeBrowser();
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closedManually = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    callbacks?.onError?.(error as Error);
    throw error;
  }
}
