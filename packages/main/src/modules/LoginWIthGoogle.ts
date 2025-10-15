/**
 * Google登录模块
 * 提取的浏览器启动和Google登录逻辑
 */

import { ElementHandle, Page } from 'playwright-core';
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
} from './LoginCommon';
import { selectors, useSelector } from './CommonSelector';

// 执行Google登录流程
async function performGoogleLogin(
  page: Page,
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

  // 处理手动验证等待的通用函数
  async function waitForManualVerification(urlPattern: string) {
    await bringToFront(page, loginEmail);
    await addHighlightBorder(page);

    let isPassed = false;
    while (!isPassed) {
      try {
        await sleep(1);
        const url = await page.url();
        if (!url.includes(urlPattern)) {
          isPassed = true;
          break;
        }
      } catch (error) {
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
    const url = (await page.url()).split('?')[0];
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
      await page.click('input[type="email"]');
      await sleep(0.5);
      await page.keyboard.type(loginEmail);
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

        const telInput = page.locator('input[type="tel"]');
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
      await waitForManualVerification('challenge/iap');
      continue;
    }

    // 需要用户输入验证码
    if (url.includes('challenge/recaptcha')) {
      await waitForManualVerification('challenge/recaptcha');
      continue;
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

    const error = new Error('未配置的链接');
    callbacks?.onError?.(error);
    throw error;
  }

  await page.waitForURL('https://www.hedra.com/app/home');

  await sleep(2);

  // 同意所有条款
  const checkboxes = await page.$$('.lucide-circle');
  await deleteCookieConfirm();

  for (const checkbox of checkboxes) {
    await checkbox.click();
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

    performGoogleLogin(browserSession.page, accountInfo, callbacks)
      .then(() => {
        if (closeMenuall) {
          return;
        }
        bringToFront(browserSession.page, accountInfo.email);
        callbacks?.onWaitingForActions?.();

        browserSession.page.on('close', () => {
          callbacks?.onSuccess?.();
        });
        browserSession.browser.on('disconnected', () => {
          callbacks?.onSuccess?.();
        });
      })
      .catch((error) => {
        if (closeMenuall) {
          return;
        }
        callbacks?.onError?.(error as Error);
        browserSession.closeBrowser();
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
