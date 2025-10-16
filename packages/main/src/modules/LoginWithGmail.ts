import { bringToFront } from '@main/helpers/bringToFrontHelper';
import totp from 'totp-generator';
import type { Page } from 'playwright-core';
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

async function performGmailLogin(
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

  const { clickBySelector, isElementExist } = useSelector(page);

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
      } catch {
        await sleep(1);
      }
    }
    await removeHighlightBorder(page);
  }

  await page.goto('https://mail.google.com/');

  await page.waitForLoadState('domcontentloaded');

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
    if (url === lastUrl && retryCount !== -1) {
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

      await sleep(0.5);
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

    if (url.includes('signin/identifier')) {
      await page.click('input[type="email"]');
      await sleep(0.5);
      await page.keyboard.type(loginEmail);
      await page.click('#identifierNext');
      continue;
    }

    if (url.includes('challenge/pwd')) {
      try {
        await page.waitForSelector('input[type="password"]', { state: 'visible', timeout: 10000 });
        await page.focus('input[type="password"]');
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Delete');
        await sleep(1);

        for (const char of loginPassword) {
          await page.keyboard.type(char);
          await sleep(0.1);
        }

        await sleep(1);
        await page.waitForSelector('#passwordNext', { state: 'visible', timeout: 5000 });
        await page.click('#passwordNext');
        await sleep(2);
      } catch (error) {
        await waitForManualVerification('challenge/pwd');
      }
      continue;
    }

    if (url.includes('challenge/totp')) {
      try {
        if (!loginTwoStepCode) {
          const error = new Error('二步验证码未配置！但却要输入二步验证码！');
          callbacks?.onError?.(error);
          throw error;
        }

        const telInput = page.locator('input[type="tel"]');
        await telInput.waitFor({ state: 'visible', timeout: 10000 });

        let ok = false;
        for (let i = 0; i < 3; i++) {
          const code = totp(loginTwoStepCode.replaceAll(' ', ''));
          await telInput.fill('');
          await telInput.type(code, { delay: 50 });
          await sleep(0.5);
          await clickBySelector('next-button');
          await sleep(1.5);
          const cur = (await page.url()).split('?')[0];
          if (!cur.includes('challenge/totp')) {
            ok = true;
            break;
          }
          await sleep(1);
        }
        if (!ok) {
          await waitForManualVerification('challenge/totp');
        }
        continue;
      } catch {
        await waitForManualVerification('challenge/totp');
        continue;
      }
    }

    if (url.includes('signin/oauth/id')) {
      try {
        await page.waitForSelector(selectors['continue-button'].join(','), { timeout: 10000 });
        await page.evaluate((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          if (button) {
            button.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, selectors['continue-button'].join(','));

        await page.waitForFunction((selector) => {
          const button = document.querySelector(selector) as HTMLElement;
          return button && button.offsetParent !== null;
        }, selectors['continue-button'].join(','), { timeout: 5000 });

        await clickBySelector('continue-button');
        await sleep(3);
      } catch (error) {
        await waitForManualVerification('signin/oauth/id');
      }
      continue;
    }

    if (url.includes('signin/challenge/pk/presend')) {
      await clickBySelector('try-other-login-methods');
      continue;
    }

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

    if (url.includes('challenge/kpe')) {
      await waitForManualVerification('challenge/kpe');
      continue;
    }

    if (url.includes('challenge/ipe/verify')) {
      await waitForManualVerification('challenge/ipe/verify');
      continue;
    }

    if (url.includes('challenge/iap')) {
      await waitForManualVerification('challenge/iap');
      continue;
    }

    if (url.includes('challenge/recaptcha')) {
      await waitForManualVerification('challenge/recaptcha');
      continue;
    }

    if (url.includes('challenge/ipp/consent')) {
      await waitForManualVerification('challenge/ipp/consent');
      continue;
    }

    if (url.includes('accounts/SetSID') || url.includes('challenge/ipp/verify')) {
      continue;
    }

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

    await waitForManualVerification(url);
    continue;
  }

  await page.waitForURL('https://mail.google.com/mail/**', { timeout: 60_000 });
  await sleep(2);
}

export async function loginWithGmail(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeMenuall = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performGmailLogin(browserSession.page, accountInfo, callbacks)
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
