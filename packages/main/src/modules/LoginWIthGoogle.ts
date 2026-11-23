import { dismissGoogleOptionalPrompt } from './GoogleOptionalPrompts';
import { rejectGoogleDeviceVerification } from './GoogleDeviceVerification';
/**
 * Google登录模块
 * 提取的浏览器启动和Google登录逻辑
 */

import { ElementHandle, Page, Browser } from 'playwright-core';
import totp from 'totp-generator';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import {
  AccountInfo,
  BrowserSession,
  LoginCallbacks,
  launchBrowserSession,
  sleep,
  addHighlightBorder,
  removeHighlightBorder,
  isBrowserConnected,
  BrowserDisconnectedError,
  ensurePageReachedTarget,
} from './LoginCommon';
import { selectors, useSelector } from './CommonSelector';

// 执行Google登录流程
async function performGoogleLogin(
  page: Page,
  browser: Browser,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<void> {
  if (!accountInfo) {
    throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
  }

  const {
    email: loginEmail,
    password: loginPassword,
    twoFactorCode: loginTwoStepCode,
  } = accountInfo;

  const { clickBySelector, isElementExist, deleteCookieConfirm } = useSelector(page);

  const checkBrowserConnected = () => {
    if (!isBrowserConnected(browser)) {
      throw new BrowserDisconnectedError();
    }
  };

  async function clickFirstVisible(
    selectors: string[],
    timeout = 2000,
    options?: { focus?: boolean; delayAfter?: number },
  ): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const locator = page.locator(sel).first();
        await locator.waitFor({ state: 'visible', timeout });
        if (options?.focus) {
          await locator.focus();
          await sleep(0.2);
        }
        await locator.click();
        if (options?.delayAfter) {
          await sleep(options.delayAfter);
        } else {
          await sleep(1);
        }
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  // 处理手动验证等待的通用函数
  async function waitForManualVerification(urlPattern: string) {
    await rejectGoogleDeviceVerification(page);
    await bringToFront(page, loginEmail);
    await addHighlightBorder(page);

    let isPassed = false;
    while (!isPassed) {
      await rejectGoogleDeviceVerification(page);
      if (await dismissGoogleOptionalPrompt(page)) continue;
      checkBrowserConnected();
      try {
        await sleep(1);
        const url = await page.url();
        if (!url.includes(urlPattern)) {
          isPassed = true;
          break;
        }
      } catch (error) {
        if (error instanceof BrowserDisconnectedError) throw error;
        if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
        await sleep(1);
      }
    }
    await removeHighlightBorder(page);
  }

  // 导航到Gmail
  await page.goto('https://www.hedra.com/login');

  await deleteCookieConfirm();

  // 点击 Sign in with Google
  await clickBySelector('_sign-in-with-google');

  // 开始处理 google 登入的逻辑
  await page.waitForURL('https://accounts.google.com/**');
  let isGoogleLogined = false;
  let lastUrl = '';
  let retryCount = 0;
  const noNeedCountUrlMatch = [
    'challenge/kpe',
    'challenge/ipe/verify',
    'challenge/iap',
    'challenge/recaptcha',
    'challenge/ipp/consent',
    'accounts/SetSID',
    'challenge/ipp/verify',
  ];

  while (!isGoogleLogined) {
    checkBrowserConnected();
    let url: string;
    try {
      url = (await page.url()).split('?')[0];
    } catch (error) {
      if (!isBrowserConnected(browser)) throw new BrowserDisconnectedError();
      throw error;
    }
    await rejectGoogleDeviceVerification(page);
    if (await dismissGoogleOptionalPrompt(page)) continue;

    if (url === lastUrl && retryCount != -1) {
      if (retryCount > 15) {
        if (url.includes('challenge/pwd')) {
          const error = new Error('账号或者密码错误！');
          callbacks?.onError?.(error);
          throw error;
        } else if (url.includes('challenge/totp')) {
          const error = new Error('二步验证码错误！');
          callbacks?.onError?.(error);
          throw error;
        }
        const error = new Error('重试次数过多，无法继续！');
        callbacks?.onError?.(error);
        throw error;
      }

      if (retryCount > 5 && url.includes('signin/identifier')) {
        retryCount = -1;
        await page.reload();
        continue;
      }

      if (!noNeedCountUrlMatch.some((_url) => url.includes(_url))) {
        retryCount++;
      }

      await sleep(0.5); // 减少等待时间从1秒到0.5秒
      continue;
    }
    retryCount = 0;

    lastUrl = url;

    if (
      !url.startsWith('https://accounts.google.com/') &&
      !url.includes('challenge/ipp/verify') &&
      !url.includes('accounts/SetSID')
    ) {
      isGoogleLogined = true;
      break;
    }

    // 输入邮箱操作
    if (url.includes(`signin/identifier`)) {
      // 检查是否有"找不到账号"错误提示
      const accountNotFound = await page.$("//*[contains(text(),'找不到您的 Google 账号') or contains(text(),'Couldn') or contains(text(),'無法找到您的 Google 帳戶')]");
      if (accountNotFound) {
        await sleep(3);
        const error = new Error('Google 账号不存在！');
        callbacks?.onError?.(error);
        throw error;
      }
      // 检查是否有"邮箱格式无效"错误提示
      const invalidEmail = await page.$("//*[contains(text(),'请输入有效的电子邮件地址') or contains(text(),'Enter a valid email') or contains(text(),'請輸入有效的電子郵件地址')]");
      if (invalidEmail) {
        await sleep(3);
        const error = new Error('邮箱格式无效！');
        callbacks?.onError?.(error);
        throw error;
      }
      if (!page.url().includes('identifier')) continue;
      await page.locator('#identifierId, input[name="identifier"]').first().fill(loginEmail);
      await page.click('#identifierNext');
      continue;
    }

    // 输入密码操作（增强稳定性）
    if (url.includes(`challenge/pwd`)) {
      console.log('检测到密码输入页面，准备输入密码...');

      try {
        // 等待密码输入框出现并可见
        await page.waitForSelector('input[type="password"]', { state: 'visible', timeout: 10000 });
        console.log('密码输入框已找到，准备输入...');

        // 清空输入框并等待
        await page.focus('input[type="password"]');
        await page.keyboard.press('Control+a'); // 全选
        await page.keyboard.press('Delete'); // 删除
        await sleep(1); // 增加等待时间

        // 逐字符输入密码，模拟真实用户输入
        console.log('开始逐字符输入密码...');
        for (const char of loginPassword) {
          await page.keyboard.type(char);
          await sleep(0.1); // 每个字符间隔0.1秒
        }

        await sleep(1); // 输入完成后等待1秒

        // 等待下一步按钮可点击
        await page.waitForSelector('#passwordNext', { state: 'visible', timeout: 5000 });
        console.log('密码输入完成，准备点击下一步...');

        await page.click('#passwordNext');
        console.log('已点击下一步按钮，等待页面跳转...');
        await sleep(2); // 等待页面跳转
      } catch (error) {
        console.log('密码输入失败:', error);
        // 如果密码输入失败，等待手动处理
        await waitForManualVerification('challenge/pwd');
      }
      continue;
    }

    // 输入 二步验证（更稳健：校验、重试、兜底人工）
    if (url.includes(`challenge/totp`)) {
      try {
        if (!loginTwoStepCode) {
          const error = new Error('二步验证码未配置！但却要输入二步验证码！');
          callbacks?.onError?.(error);
          throw error;
        }

        const telInput = page.locator('input#totpPin, input[name="totpPin"]');
        await telInput.waitFor({ state: 'visible', timeout: 10000 });

        // 连续尝试 3 次，规避边界时钟偏差
        let ok = false;
        for (let i = 0; i < 3; i++) {
          const code = totp(loginTwoStepCode.replaceAll(' ', ''));
          await telInput.fill('');
          await telInput.type(code, { delay: 50 });
          await sleep(0.5);
          await clickBySelector('next-button');
          await sleep(1.5);
          const cur = (await page.url()).split('?')[0];
          if (!cur.includes('challenge/totp')) { ok = true; break; }
          await sleep(1);
        }
        if (!ok) {
          // 兜底：高亮并等待人工处理，不立即退出
          await waitForManualVerification('challenge/totp');
        }
        continue;
      } catch (e) {
        // 兜底：高亮并等待人工处理，不立即退出
        await waitForManualVerification('challenge/totp');
        continue;
      }
    }

    // 同意授权
    if (url.includes('signin/oauth/id')) {
      console.log('检测到授权页面，尝试点击继续按钮...');

      // 等待按钮出现
      try {
        await page.waitForSelector(selectors['continue-button'].join(','), { timeout: 10000 });
        console.log('继续按钮已找到，准备滚动到按钮位置...');

        // 滚动到按钮位置，确保按钮可见
        console.log('开始滚动到按钮位置...');
        await page.evaluate((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          if (button) {
            console.log('找到按钮，准备滚动...');
            button.scrollIntoView({ behavior: 'smooth', block: 'center' });
            console.log('滚动命令已执行');
          } else {
            console.log('未找到按钮元素');
          }
        }, selectors['continue-button'].join(','));

        // 尝试多种滚动方式
        try {
          // 方式1：滚动到页面底部
          await page.evaluate(() => {
            window.scrollTo(0, document.body.scrollHeight);
          });
          await sleep(0.5);

          // 方式2：滚动到按钮位置
          await page.evaluate((selector) => {
            const button = document.querySelector(selector) as HTMLElement;
            if (button) {
              const rect = button.getBoundingClientRect();
              window.scrollTo(0, window.pageYOffset + rect.top - window.innerHeight / 2);
            }
          }, selectors['continue-button'].join(','));

          await sleep(1); // 等待滚动完成
          console.log('滚动完成');
        } catch (scrollError) {
          console.log('滚动失败:', scrollError);
        }

        // 确保按钮可见和可点击
        await page.waitForFunction((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          return button && button.offsetParent !== null;
        }, selectors['continue-button'].join(','), { timeout: 5000 });

        console.log('按钮已滚动到可见位置，准备点击...');
        await clickBySelector('continue-button');
        console.log('继续按钮已点击，等待页面跳转...');
        await sleep(3); // 增加等待时间确保页面跳转完成
      } catch (error) {
        console.log('点击继续按钮失败:', error);
        // 如果点击失败，等待手动处理
        await waitForManualVerification('signin/oauth/id');
      }
      continue;
    }

    // 使用 passkey 登入的页面
    if (url.includes('signin/challenge/pk/presend')) {
      await clickBySelector('try-other-login-methods');
      continue;
    }

    // 选择其他验证方式（这里可以选择使用 二步验证）
    if (url.includes('challenge/selection')) {
      await sleep(2);
      const isTwoStepOptionExist = await isElementExist(
        'get-a-verification-code-from-google-authenticator',
      );
      if (isTwoStepOptionExist) {
        await clickBySelector('get-a-verification-code-from-google-authenticator');
      } else {
        await waitForManualVerification('challenge/selection');
      }
      continue;
    }

    // Confirm the recovery email address you added to your account:
    if (url.includes('challenge/kpe')) {
      await waitForManualVerification('challenge/kpe');
      continue;
    }

    // An email with a verification code was just sent to your email address
    if (url.includes('challenge/ipe/verify')) {
      await waitForManualVerification('challenge/ipe/verify');
      continue;
    }

    // 需要用户绑定手机号了
    if (url.includes('challenge/iap')) {
      await sleep(3);
      const error = new Error('需要绑定手机号进行验证，无法自动登录！');
      callbacks?.onError?.(error);
      throw error;
    }

    // 需要用户输入验证码
    if (url.includes('challenge/recaptcha')) {
      await sleep(3);
      const error = new Error('触发了 reCAPTCHA 人机验证，无法自动登录！');
      callbacks?.onError?.(error);
      throw error;
    }

    // 需要用户发送手机验证码
    if (url.includes('challenge/ipp/consent')) {
      await waitForManualVerification('challenge/ipp/consent');
      continue;
    }

    // 授权后重定向的链接
    if (url.includes('accounts/SetSID') || url.includes('challenge/ipp/verify')) {
      continue;
    }

    // Google 安全提示页面（speedbump）
    if (url.includes('signin/speedbump')) {
      if (
        await clickFirstVisible(
          [
            "//span[text()='以后再说']",
            "//span[text()='暂不']",
            "//span[text()='跳过']",
            "//span[text()='Skip']",
            "//span[text()='Not now']",
            "//span[text()='稍后再说']",
            "//span[text()='稍後再說']",
            "//button/span[text()='以后再说']",
            "//button/span[text()='暂不']",
            "//button/span[text()='跳过']",
            "//button/span[text()='Skip']",
            "//button/span[text()='Not now']",
            "//div[@role='button' and (text()='以后再说' or text()='暂不' or text()='跳过' or text()='Skip' or text()='Not now')]",
          ],
          3000,
        )
      ) {
        continue;
      }
      await waitForManualVerification('signin/speedbump');
      continue;
    }

    // 兜底：尝试所有可能的 "跳过/以后再说/Not now" 按钮
    if (
      await clickFirstVisible(
        [
          "//span[text()='跳过']",
          "//span[text()='Skip']",
          "//span[text()='Not now']",
          "//span[text()='稍后再说']",
          "//span[text()='稍後再說']",
          "//span[text()='以后再说']",
          "//span[text()='暂不']",
          "//button[span[text()='跳过'] or span[text()='Skip'] or span[text()='Not now'] or span[text()='以后再说'] or span[text()='暂不'] or span[text()='稍后再说'] or span[text()='稍後再說']]",
          "//button[text()='跳过' or text()='Skip' or text()='Not now' or text()='以后再说' or text()='暂不' or text()='稍后再说' or text()='稍後再說']",
          "//div[@role='button' and (text()='跳过' or text()='Skip' or text()='Not now' or text()='以后再说' or text()='暂不' or text()='稍后再说' or text()='稍後再說')]",
          "//span[text()='取消']",
          "//button[text()='Cancel']",
          "//button[span[text()='取消' or text()='Cancel']]",
        ],
        2000,
      )
    ) {
      continue;
    }

    if (url.includes('challenge/')) {
      const qrCheck = await page.evaluate(() => {
        const txt = (document.body?.innerText || '').slice(0, 1500);
        const isQr =
          /扫描.*二维码|扫.*二维码|使用.*手机.*扫描|Scan.*QR\s*code/i.test(txt) ||
          location.href.includes('challenge/qr');
        const hasInput = Array.from(
          document.querySelectorAll('input[type="password"], input[type="email"], input#totpPin, input[name="totpPin"]'),
        ).some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        return { isQr: isQr && !hasInput };
      }).catch(() => ({ isQr: false }));
      if (qrCheck.isQr) {
        const tryOtherRe =
          /试试其他|尝试其他|其他登录方式|其他登入方式|改用其他|嘗試其他|使用其他方式|Try another way|More ways to verify/i;
        const tryOtherBtn = page.getByRole('button', { name: tryOtherRe }).first();
        const tryOtherLink = page
          .locator('button, [role="button"], [role="link"], a')
          .filter({ hasText: tryOtherRe })
          .first();
        if (await tryOtherBtn.isVisible().catch(() => false)) {
          await tryOtherBtn.click().catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        if (await tryOtherLink.isVisible().catch(() => false)) {
          await tryOtherLink.click().catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        if (await isElementExist('try-other-login-methods')) {
          await clickBySelector('try-other-login-methods').catch(() => {});
          await sleep(1.2);
          lastUrl = '';
          continue;
        }
        const error = new Error('需要二维码验证：Google 登录需要手机扫描二维码');
        callbacks?.onError?.(error);
        throw error;
      }
    }

    // 最终兜底：高亮等待人工处理（不再直接崩溃）
    await waitForManualVerification(url);
    continue;
  }

  // 等待跳转到 Hedra 应用首页（兼容可能的 URL 变化）
  try {
    await page.waitForURL(/hedra\.com\/(app|dashboard|home)/, { timeout: 60_000 });
  } catch {
    // 如果精确匹配失败，检查是否已离开 Google 登录页面
    const currentUrl = page.url();
    if (!currentUrl.includes('accounts.google.com')) {
      // 已离开 Google，可能是 Hedra 的新 URL 结构
      console.log('[LoginWithGoogle] 已离开 Google 登录，当前 URL:', currentUrl);
    } else {
      throw new Error('登录后未能跳转到 Hedra 应用页面');
    }
  }

  await sleep(2);

  // 同意所有条款（兼容多种 UI 组件）
  await deleteCookieConfirm();
  const checkboxes = await page.$$('.lucide-circle');
  if (checkboxes.length > 0) {
    for (const checkbox of checkboxes) {
      await checkbox.click();
    }
  } else {
    // 兜底：尝试其他常见的 checkbox 选择器
    const fallbackCheckboxes = await page.$$('input[type="checkbox"]:not(:checked), [role="checkbox"][aria-checked="false"]');
    for (const cb of fallbackCheckboxes) {
      try { await cb.click(); } catch { }
    }
  }

  // 点击创建账号
  await addHighlightBorder(page);
}

/**
 * 主要的登录方法
 * @param accountInfo 账户信息
 * @param callbacks 回调函数
 * @returns 浏览器会话信息
 */
export async function loginWithGoogle(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeMenuall = false;
  try {
    // 启动浏览器会话
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performGoogleLogin(browserSession.page, browserSession.browser, accountInfo, callbacks)
      .then(async () => {
        if (closeMenuall) {
          return;
        }
        void bringToFront(browserSession.page, accountInfo.email, { reason: 'success' }).catch(() => { });
        await ensurePageReachedTarget(browserSession.page, callbacks?.targetUrl);
        callbacks?.onSuccess?.();
      })
      .catch(async (error) => {
        if (closeMenuall) {
          return;
        }
        if (error instanceof BrowserDisconnectedError) {
          await callbacks?.onError?.(new Error('浏览器连接已断开，登录未完成'));
          return;
        }
        await callbacks?.onError?.(error as Error);
        await browserSession.closeBrowser();
      });

    return {
      ...browserSession,
      closeBrowser: async () => {
        closeMenuall = true;
        await browserSession.closeBrowser();
      },
    };
  } catch (error) {
    callbacks?.onError?.(error as Error);
    throw error;
  }
}
