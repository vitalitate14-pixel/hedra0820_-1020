import { dismissGoogleOptionalPrompt } from './GoogleOptionalPrompts';
import { rejectGoogleDeviceVerification } from './GoogleDeviceVerification';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { BrowserContext, Page } from 'playwright-core';
import totp from 'totp-generator';
import {
  AccountInfo,
  BrowserSession,
  LoginCallbacks,
  addHighlightBorder,
  launchBrowserSession,
  removeHighlightBorder,
  sleep,
  BrowserDisconnectedError,
  ensurePageReachedTarget,
} from './LoginCommon';
import { selectors, useSelector } from './CommonSelector';

async function clickFirstVisible(
  page: Page,
  selectorCandidates: string[],
  timeout = 3000,
  options?: { focus?: boolean; delayAfter?: number },
): Promise<boolean> {
  const deadline = Date.now() + timeout;
  for (const sel of selectorCandidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    try {
      const locator = page.locator(sel).first();
      await locator.waitFor({ state: 'visible', timeout: remaining });
      if (options?.focus) {
        await locator.focus();
        await sleep(0.15);
      }
      await locator.click();
      await sleep(options?.delayAfter ?? 0.2);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

async function waitForManualOnPage(targetPage: Page, email: string, urlFragment: string) {
  await rejectGoogleDeviceVerification(targetPage);
  if (targetPage.isClosed()) {
    return;
  }

  try {
    await bringToFront(targetPage, email);
  } catch {
    if (targetPage.isClosed()) return;
  }

  try {
    await addHighlightBorder(targetPage);
  } catch {
    // ignore highlight failure
  }

  let resolved = false;
  while (!resolved) {
    if (targetPage.isClosed()) break;
    await rejectGoogleDeviceVerification(targetPage);
    if (await dismissGoogleOptionalPrompt(targetPage)) continue;
    await sleep(1);
    try {
      const current = await targetPage.url();
      if (!current.includes(urlFragment)) {
        resolved = true;
      }
    } catch {
      resolved = true;
    }
  }
  if (!targetPage.isClosed()) {
    await removeHighlightBorder(targetPage).catch(() => { });
  }
}

export async function waitForGooglePopup(
  context: BrowserContext,
  anchorPage: Page,
  timeoutMs = 10_000,
): Promise<Page | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const page of context.pages()) {
      if (page === anchorPage) continue;
      try {
        const url = page.url();
        if (url.startsWith('https://accounts.google.com/')) {
          await page.waitForLoadState('domcontentloaded').catch(() => { });
          return page;
        }
      } catch { }
    }
    await sleep(0.2);
  }
  try {
    const anchorUrl = anchorPage.url();
    if (anchorUrl.startsWith('https://accounts.google.com/')) {
      return anchorPage;
    }
  } catch { }
  return null;
}

async function waitForNetworkIdle(
  page: Page,
  options?: { timeout?: number; fallback?: number },
) {
  const timeout = options?.timeout ?? 5_000;
  const fallback = Math.min(options?.fallback ?? 1_000, timeout);
  await Promise.race([
    page.waitForLoadState('networkidle', { timeout }).catch(() => { }),
    page.waitForTimeout(fallback).catch(() => { }),
  ]);
}

function findGoogleAuthPage(context: BrowserContext, anchorPage: Page): Page | null {
  for (const page of context.pages()) {
    try {
      if (page.url().startsWith('https://accounts.google.com/')) {
        return page;
      }
    } catch { }
  }
  try {
    const anchorUrl = anchorPage.url();
    if (anchorUrl.startsWith('https://accounts.google.com/')) {
      return anchorPage;
    }
  } catch { }
  return null;
}

async function promptManualGoogleLogin(
  anchorPage: Page,
  context: BrowserContext,
  email: string,
  timeoutMs = 20_000,
): Promise<Page | null> {
  let highlighted = false;
  try {
    await bringToFront(anchorPage, email);
    await addHighlightBorder(anchorPage);
    highlighted = true;
  } catch { }

  const endAt = Date.now() + timeoutMs;
  while (Date.now() < endAt) {
    const googlePage = findGoogleAuthPage(context, anchorPage);
    if (googlePage) {
      await googlePage.waitForLoadState('domcontentloaded').catch(() => { });
      if (highlighted) {
        await removeHighlightBorder(anchorPage).catch(() => { });
      }
      return googlePage;
    }
    await sleep(0.3);
  }

  if (highlighted) {
    await removeHighlightBorder(anchorPage).catch(() => { });
  }

  return null;
}

function findHeygenAppPage(context: BrowserContext): Page | null {
  for (const page of context.pages()) {
    try {
      if (page.url().startsWith('https://app.heygen.com')) {
        return page;
      }
    } catch { }
  }
  return null;
}

async function ensureHeygenAppPage(
  context: BrowserContext,
  fallbackPage: Page,
  timeoutMs = 30_000,
): Promise<Page> {
  const endAt = Date.now() + timeoutMs;
  while (Date.now() < endAt) {
    const candidate = findHeygenAppPage(context);
    if (candidate) {
      return candidate;
    }
    if (!fallbackPage.isClosed()) {
      try {
        if (fallbackPage.url().startsWith('https://app.heygen.com')) {
          return fallbackPage;
        }
      } catch { }
    }
    await sleep(0.3);
  }
  if (!fallbackPage.isClosed()) {
    return fallbackPage;
  }
  throw new Error('HeyGen 页面未能在预期时间内打开');
}

export async function completeGoogleSignIn(
  googlePage: Page,
  accountInfo: AccountInfo,
  loginEmail: string,
  callbacks?: LoginCallbacks,
) {
  const { clickBySelector, isElementExist } = useSelector(googlePage);
  const { password: loginPassword, twoFactorCode: loginTwoStepCode } = accountInfo;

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
    if (googlePage.isClosed()) break;

    let url: string;
    try {
      url = (await googlePage.url()).split('?')[0];
    } catch {
      break;
    }

    await rejectGoogleDeviceVerification(googlePage);
    if (await dismissGoogleOptionalPrompt(googlePage)) continue;

    if (url === lastUrl && retryCount !== -1) {
      if (retryCount > 15) {
        if (url.includes('challenge/pwd')) {
          const error = new Error('账号或者密码错误！');
          callbacks?.onError?.(error);
          throw error;
        }
        if (url.includes('challenge/totp')) {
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
        await googlePage.reload();
        continue;
      }

      if (!noNeedCountUrlMatch.some((item) => url.includes(item))) {
        retryCount++;
      }

      await sleep(0.2);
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
      // 检查是否有"找不到账号"错误提示
      const accountNotFound = await googlePage.$("//*[contains(text(),'找不到您的 Google 账号') or contains(text(),'Couldn') or contains(text(),'無法找到您的 Google 帳戶')]");
      if (accountNotFound) {
        await sleep(3);
        const error = new Error('Google 账号不存在！');
        callbacks?.onError?.(error);
        throw error;
      }
      // 检查是否有"邮箱格式无效"错误提示
      const invalidEmail = await googlePage.$("//*[contains(text(),'请输入有效的电子邮件地址') or contains(text(),'Enter a valid email') or contains(text(),'請輸入有效的電子郵件地址')]");
      if (invalidEmail) {
        await sleep(3);
        const error = new Error('邮箱格式无效！');
        callbacks?.onError?.(error);
        throw error;
      }
      const emailInput = googlePage.locator('#identifierId, input[name="identifier"]').first();
      await emailInput.waitFor({ state: 'visible', timeout: 10_000 });
      await emailInput.fill(loginEmail);
      await googlePage.locator('#identifierNext').first().click();
      await waitForNetworkIdle(googlePage, { fallback: 600 });
      continue;
    }

    if (url.includes('challenge/pwd')) {
      try {
        const passwordInput = googlePage.locator('input[type="password"]').first();
        await passwordInput.waitFor({ state: 'visible', timeout: 10_000 });
        await passwordInput.fill(loginPassword);
        const passwordNext = googlePage.locator('#passwordNext').first();
        await passwordNext.waitFor({ state: 'visible', timeout: 5_000 });
        await passwordNext.click();
        await waitForNetworkIdle(googlePage, { fallback: 800 });
      } catch {
        await waitForManualOnPage(googlePage, loginEmail, 'challenge/pwd');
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

        const telInput = googlePage.locator('input#totpPin, input[name="totpPin"]').first();
        await telInput.waitFor({ state: 'visible', timeout: 10_000 });

        let ok = false;
        for (let i = 0; i < 3; i++) {
          const code = totp(loginTwoStepCode.replaceAll(' ', ''));
          await telInput.fill('');
          await telInput.fill(code);
          await clickBySelector('next-button');
          await waitForNetworkIdle(googlePage, { timeout: 4_000, fallback: 1_200 });
          const curUrl = (await googlePage.url()).split('?')[0];
          if (!curUrl.includes('challenge/totp')) {
            ok = true;
            break;
          }
        }

        if (!ok) {
          await waitForManualOnPage(googlePage, loginEmail, 'challenge/totp');
        }
        continue;
      } catch {
        await waitForManualOnPage(googlePage, loginEmail, 'challenge/totp');
        continue;
      }
    }

    if (url.includes('signin/oauth/id')) {
      try {
        await googlePage.evaluate(() => {
          try {
            const scrollElem = document.scrollingElement || document.body;
            scrollElem.scrollTo({ top: scrollElem.scrollHeight, behavior: 'instant' as any });
          } catch { }
        });

        const baseWords = [
          'Continue',
          'Allow',
          'Proceed',
          'Consent',
          'Confirm',
          'Next',
          '继续',
          '允许',
          '同意',
          '确认',
          '繼續',
          '允許',
          '確定',
          '계속',
          '허용',
          '동의',
          'Tiếp tục',
          'Cho phép',
          'Đồng ý',
          'teruskan',
          'benarkan',
          'setuju',
          'Continuar',
          'Permitir',
          'Aceptar',
        ];

        const oauthContinueSelectors = [
          ...selectors['continue-button'],
          'button#submit_approve_access',
          'button[jsname="LgbsSe"]',
          ...baseWords.map((word) => `button:has-text("${word}")`),
          ...baseWords.map((word) => `div[role="button"]:has-text("${word}")`),
          ...baseWords.map((word) => `span.VfPpkd-vQzf8d:has-text("${word}")`),
          ...baseWords.map((word) => `span[jsname="V67aGc"]:has-text("${word}")`),
        ];

        let clicked = false;
        for (const sel of oauthContinueSelectors) {
          const locator = googlePage.locator(sel).first();
          try {
            await locator.waitFor({ state: 'visible', timeout: 3_000 });
            await locator.scrollIntoViewIfNeeded().catch(() => { });
            let ok = false;
            try {
              await locator.click({ force: true });
              ok = true;
            } catch {
              ok = await locator
                .evaluate((node) => {
                  const el =
                    (node as HTMLElement).closest('button, div[role="button"]') ||
                    (node as HTMLElement);
                  if (el instanceof HTMLElement) {
                    el.click();
                    return true;
                  }
                  return false;
                })
                .catch(() => false);
            }
            if (!ok) continue;

            clicked = true;
            await waitForNetworkIdle(googlePage, { timeout: 5_000, fallback: 1_500 });
            break;
          } catch {
            continue;
          }
        }

        if (!clicked) {
          await waitForManualOnPage(googlePage, loginEmail, 'signin/oauth/id');
        }
      } catch {
        await waitForManualOnPage(googlePage, loginEmail, 'signin/oauth/id');
      }
      continue;
    }

    if (url.includes('signin/challenge/pk/presend')) {
      await clickBySelector('try-other-login-methods');
      continue;
    }

    if (url.includes('challenge/selection')) {
      await waitForNetworkIdle(googlePage, { timeout: 3_000, fallback: 1_000 });
      const has2faOption = await isElementExist('get-a-verification-code-from-google-authenticator');
      if (has2faOption) {
        await clickBySelector('get-a-verification-code-from-google-authenticator');
      } else {
        await waitForManualOnPage(googlePage, loginEmail, 'challenge/selection');
      }
      continue;
    }

    if (url.includes('challenge/kpe')) {
      await waitForManualOnPage(googlePage, loginEmail, 'challenge/kpe');
      continue;
    }

    if (url.includes('challenge/ipe/verify')) {
      await waitForManualOnPage(googlePage, loginEmail, 'challenge/ipe/verify');
      continue;
    }

    if (url.includes('challenge/iap')) {
      await sleep(3);
      const error = new Error('需要绑定手机号进行验证，无法自动登录！');
      callbacks?.onError?.(error);
      throw error;
    }

    if (url.includes('challenge/recaptcha')) {
      await sleep(3);
      const error = new Error('触发了 reCAPTCHA 人机验证，无法自动登录！');
      callbacks?.onError?.(error);
      throw error;
    }

    if (url.includes('challenge/ipp/consent')) {
      await waitForManualOnPage(googlePage, loginEmail, 'challenge/ipp/consent');
      continue;
    }

    if (url.includes('accounts/SetSID') || url.includes('challenge/ipp/verify')) {
      continue;
    }

    if (
      await clickFirstVisible(
        googlePage,
        [
          'text=/跳过/i',
          'text=/Skip/i',
          'text=/Not now/i',
          'text=/稍后再说/i',
          'text=/稍後再說/i',
          'text=/以后再说/i',
          'text=/暂不/i',
          'xpath=//span[text()="跳过"]',
          'xpath=//span[text()="Skip"]',
          'xpath=//span[text()="Not now"]',
          'xpath=//span[text()="稍后再说"]',
          'xpath=//span[text()="稍後再說"]',
          'xpath=//span[text()="以后再说"]',
          'xpath=//span[text()="暂不"]',
        ],
        2_000,
      )
    ) {
      continue;
    }

    await waitForManualOnPage(googlePage, loginEmail, url);
  }
}

async function performHeygenSignup(
  initialPage: Page,
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<Page> {
  if (!accountInfo) {
    throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
  }

  const { email: loginEmail } = accountInfo;
  let activePage: Page = initialPage;
  const context = initialPage.context();

  await activePage.goto('https://www.heygen.com/', { waitUntil: 'domcontentloaded', timeout: 20_000 });

  const signUpSelectors = [
    'text=/Sign up/i',
    'xpath=//a[contains(@href,"app.heygen.com/signup")]',
  ];

  const signUpNavigation = activePage
    .waitForNavigation({
      url: /https:\/\/app\.heygen\.com\/signup/i,
      waitUntil: 'domcontentloaded',
      timeout: 12_000,
    })
    .catch(() => null);
  const signUpPopupPromise = context.waitForEvent('page').catch(() => null);

  if (
    !(await clickFirstVisible(activePage, signUpSelectors, 5_000, {
      delayAfter: 0.5,
    }))
  ) {
    throw new Error('未找到 HeyGen 注册按钮');
  }

  const [signUpPopup] = await Promise.all([signUpPopupPromise, signUpNavigation]);

  if (signUpPopup) {
    await signUpPopup.waitForLoadState('domcontentloaded');
    activePage = signUpPopup;
  } else {
    await activePage.waitForLoadState('domcontentloaded');
  }

  if (!activePage.url().includes('app.heygen.com')) {
    await activePage.waitForURL(/https:\/\/app\.heygen\.com\/signup/i, { timeout: 12_000 });
  }

  try {
    await useSelector(activePage).deleteCookieConfirm();
  } catch { }

  const googleLoginSelectors = [
    'text=/使用 Google 账号登录/i',
    'text=/使用 Google 帳號登入/i',
    'text=/Sign up with Google/i',
    'xpath=//span[text()="使用 Google 账号登录"]',
    'xpath=//span[text()="Sign up with Google"]',
    'xpath=//button//span[text()="使用 Google 账号登录"]',
  ];

  const candidateLocators = [
    ...googleLoginSelectors.map((sel) => activePage.locator(sel).first()),
    activePage.locator('button:has(span.nsm7Bb-HzV7m-LgbsSe-BPrWId)').first(),
    activePage.locator('div[role="button"]:has(span.nsm7Bb-HzV7m-LgbsSe-BPrWId)').first(),
    activePage.locator('div.nsm7Bb-HzV7m-LgbsSe-BPrWId').first(),
  ];

  const triggerGoogleSignIn = async (): Promise<Page | null> => {
    for (const locator of candidateLocators) {
      try {
        await locator.waitFor({ state: 'visible', timeout: 5_000 });
      } catch {
        continue;
      }

      let clicked = false;
      try {
        await locator.evaluate((node) => {
          const el = node as HTMLElement;
          el.click();
        });
        clicked = true;
      } catch {
        try {
          await locator.click({ force: true });
          clicked = true;
        } catch {
          clicked = false;
        }
      }

      if (!clicked) {
        continue;
      }

      await sleep(0.2);

      const googlePopup = await waitForGooglePopup(context, activePage, 5_000);
      if (googlePopup) {
        return googlePopup;
      }
    }
    return null;
  };

  let googleAuthPage = await triggerGoogleSignIn();

  if (!googleAuthPage) {
    const iframeLocator = activePage.frameLocator('iframe[src*="accounts.google.com"][src*="gsi"]');
    const iframeButton = iframeLocator
      .locator('div[role="button"] span.nsm7Bb-HzV7m-LgbsSe-BPrWId')
      .first();
    try {
      await iframeButton.waitFor({ state: 'visible', timeout: 5_000 });
      await iframeButton.evaluate((node) => {
        const btn = (node as HTMLElement).closest('[role="button"]') as HTMLElement | null;
        btn?.click();
      });
      await sleep(0.2);

      googleAuthPage = await waitForGooglePopup(context, activePage, 5_000);
    } catch {
      // ignore iframe fallback failures
    }
  }

  if (!googleAuthPage) {
    googleAuthPage = await promptManualGoogleLogin(activePage, context, loginEmail, 20_000);
  }

  if (!googleAuthPage) {
    throw new Error('无法触发 Google 登录流程');
  }

  await completeGoogleSignIn(googleAuthPage, accountInfo, loginEmail, callbacks);
  if (googleAuthPage !== activePage) {
    await googleAuthPage.waitForEvent('close', { timeout: 20_000 }).catch(() => { });
  }

  activePage = await ensureHeygenAppPage(context, activePage, 30_000);
  await activePage.waitForLoadState('domcontentloaded').catch(() => { });

  if (!activePage.url().startsWith('https://app.heygen.com')) {
    await activePage.waitForURL(/https:\/\/app\.heygen\.com\/?/i, { timeout: 60_000 });
  }

  const selectInfo = async () => {
    await activePage.waitForSelector('text=/Choose Free/i', { timeout: 15_000 });
    await activePage.locator('text=/Choose Free/i').first().click();
    await waitForNetworkIdle(activePage, { timeout: 3_000, fallback: 1_000 });

    const continueButtonSelector = 'button:has-text("Continue")';
    const submitButtonSelector = 'button:has-text("Submit")';

    const selectOption = async (text: string) => {
      const optionLocator = activePage.locator(`xpath=//div[normalize-space()="${text}"]`).first();
      await optionLocator.waitFor({ state: 'visible', timeout: 15_000 });
      await optionLocator.click();
      await waitForNetworkIdle(activePage, { timeout: 3_000, fallback: 1_000 });
    };

    const clickContinue = async () => {
      await activePage.locator(continueButtonSelector).first().waitFor({ state: 'visible', timeout: 10_000 });
      await activePage.locator(continueButtonSelector).first().click();
      await waitForNetworkIdle(activePage, { timeout: 4_000, fallback: 1_200 });
    };

    await selectOption('School');
    await clickContinue();

    await selectOption('Student');
    await clickContinue();

    const randomSelect = async (selector: string) => {
      const children = activePage.locator(selector);
      const count = await children.count();
      if (count) {
        const randomChild = children.nth(Math.floor(Math.random() * count));
        await randomChild.waitFor({ state: 'visible', timeout: 15_000 });
        await randomChild.click();
        await waitForNetworkIdle(activePage, { timeout: 3_000, fallback: 1_000 });
      }
    };
    await randomSelect('.tw-grid.tw-grid-cols-2 > div');
    await clickContinue();

    await selectOption('A fun and creative project');
    await activePage.locator(submitButtonSelector).first().waitFor({ state: 'visible', timeout: 10_000 });
    await activePage.locator(submitButtonSelector).first().click();

    await activePage.waitForURL(/https:\/\/app\.heygen\.com\/(home|projects|dashboard)/i, {
      timeout: 60_000,
    });
    await waitForNetworkIdle(activePage, { timeout: 5_000, fallback: 1_500 });
  };

  try {
    await selectInfo();
  } catch (e) {
    const currentUrl = activePage.url();
    if (
      !currentUrl.includes('app.heygen.com/home') &&
      !currentUrl.includes('app.heygen.com/projects') &&
      !currentUrl.includes('app.heygen.com/dashboard')
    ) {
      throw e;
    }
  }

  return activePage;
}

export async function loginWithHeygen(
  accountInfo: AccountInfo,
  callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
  let closeMenuall = false;
  try {
    const browserSession = await launchBrowserSession(accountInfo.email, callbacks);

    performHeygenSignup(browserSession.page, accountInfo, callbacks)
      .then(async (finalPage) => {
        if (closeMenuall) {
          return;
        }
        browserSession.page = finalPage;
        void bringToFront(finalPage, accountInfo.email, { reason: 'success' }).catch(() => { });
        await ensurePageReachedTarget(finalPage, callbacks?.targetUrl);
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
