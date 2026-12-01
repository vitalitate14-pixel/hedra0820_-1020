import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { random } from 'lodash';
import { bringToFront } from '@main/helpers/bringToFrontHelper';
import {
  AccountInfo,
  LoginCallbacks,
  addHighlightBorder,
  removeHighlightBorder,
  sleep,
} from '../LoginCommon';
import { completeGoogleSignIn, waitForGooglePopup } from '../LoginWithHeygen';

export type ClickFn = (
  selector: string | Locator,
  name?: string,
  allowSkip?: boolean,
  timeout?: number,
) => Promise<void>;

export interface LoginOperationProps {
  page: Page;
  browser: Browser;
  account: AccountInfo;
  callbacks?: LoginCallbacks;
}

/** 仿人随机抖动鼠标移动 */
export async function humanMove(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  const steps = 15 + Math.floor(Math.random() * 10);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = from.x + (to.x - from.x) * t + (Math.random() - 0.5) * 2;
    const y = from.y + (to.y - from.y) * t + (Math.random() - 0.5) * 2;
    await page.mouse.move(x, y);
    await page.waitForTimeout(5 + Math.random() * 11);
  }
  await page.waitForTimeout(1434 + 1185 * Math.random());
}

/** 创建带随机落点与拟人停顿的点击辅助器 */
export async function clickHelper(page: Page): Promise<ClickFn> {
  const size = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const mousePos = {
    x: size.width * Math.random(),
    y: size.height * Math.random(),
  };

  return async (
    selector: string | Locator,
    name = '',
    allowSkip = false,
    timeout = 30_000,
  ) => {
    const el: Locator = typeof selector === 'string' ? page.locator(selector) : selector;
    if (allowSkip) {
      try {
        await el.waitFor({ state: 'visible', timeout });
      } catch {
        return;
      }
    }
    try {
      const box = await el.boundingBox();
      if (!box) throw new Error('找不到' + (name || '目标元素'));
      const target = {
        x: box.x + box.width / 4 + (box.width / 2) * Math.random(),
        y: box.y + box.height / 4 + (box.height / 2) * Math.random(),
      };
      await humanMove(page, mousePos, target);
      Object.assign(mousePos, target);
      await el.click({ delay: 87 + Math.random() * 132, timeout });
      await page.waitForTimeout(1045 + 1092 * Math.random());
    } catch (e: any) {
      console.error(e);
      if (!allowSkip) {
        throw new Error(`点击${name || '目标元素'}出错：${e?.message || String(e)}`);
      }
    }
  };
}

/** 拟人逐字输入 */
export function delayInput(locator: Locator, text: string): Promise<void> {
  return locator.pressSequentially(text, { delay: random(93, 124) });
}

/** 若输入框当前值不匹配，则清空并拟人逐字输入 */
export async function inputIfNoMatch(
  page: Page,
  input: string | Locator,
  text: string,
): Promise<void> {
  const locator = typeof input === 'string' ? page.locator(input) : input;
  const value = await locator.inputValue();
  if (value !== text) {
    await locator.fill('');
    await delayInput(locator, text);
    await sleep(1);
  }
}

/** 操作后随机短暂停顿 */
export async function waitAfterAction(func: () => Promise<void>): Promise<void> {
  await func();
  const ms = random(800, 1800);
  await sleep(ms / 1000);
}

/** 暂停等待人工处理验证码/人机校验，置顶+红框提示并在完成后自动恢复状态 */
export async function waitForManual(
  targetPage: Page,
  email: string,
  condition: () => Promise<boolean>,
  timeoutSecond = 1,
  callbacks?: LoginCallbacks,
  reason = '等待人工完成验证',
): Promise<void> {
  if (targetPage.isClosed()) {
    return;
  }
  await callbacks?.onWaitingForActions?.(reason);
  try {
    await bringToFront(targetPage, email, { reason: 'manual' });
  } catch {
    if (targetPage.isClosed()) return;
  }
  try {
    await addHighlightBorder(targetPage);
  } catch {}

  let resolved = false;
  while (!resolved) {
    if (targetPage.isClosed()) break;
    await sleep(timeoutSecond);
    try {
      if (await condition()) {
        resolved = true;
      }
    } catch {
      resolved = true;
    }
  }

  if (!targetPage.isClosed()) {
    await removeHighlightBorder(targetPage).catch(() => {});
  }
  await callbacks?.onResumed?.();
}

export function findPageByUrl(context: BrowserContext, reg: RegExp): Page | null {
  for (const page of context.pages()) {
    if (reg.test(page.url())) {
      return page;
    }
  }
  return null;
}

export async function replaceByRoute(
  page: Page,
  url: string | RegExp,
  changeContent: (text: string) => string,
): Promise<void> {
  const context = page.context();
  await context.route(url, async (route) => {
    const text = await route.fetch().then((r) => r.text());
    const replaced = changeContent(text);
    await route.fulfill({
      contentType: 'text/javascript',
      status: 200,
      body: replaced,
    });
  });
}

export async function waitForNetworkIdle(page: Page, timeout = 5_000): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
  } catch {}
}

/**
 * 通用第三方平台登录策略基类
 * 复用工作区的 launchBrowserSession / completeGoogleSignIn / FocusGuard 能力，
 * 子类只需实现平台特征钩子即可接入。
 */
export abstract class LoginOperation {
  public url = '';
  public page: Page;
  public browser: Browser;
  public account: AccountInfo;
  public callbacks?: LoginCallbacks;
  public click!: ClickFn;

  constructor({ page, browser, account, callbacks }: LoginOperationProps) {
    this.page = page;
    this.browser = browser;
    this.account = account;
    this.callbacks = callbacks;
  }

  abstract ensureLoaded(): Promise<boolean>;
  abstract checkLogin(): Promise<boolean>;

  /** 轮询确认页面关键元素加载完成（最长 60s） */
  async waitForLoaded(): Promise<void> {
    for (let i = 0; i < 60; i++) {
      if (this.page.isClosed()) {
        throw new Error('页面已关闭');
      }
      try {
        if (await this.ensureLoaded()) {
          return;
        }
      } catch {}
      await sleep(1);
    }
    throw new Error('页面加载超时，找不到登录入口');
  }

  async init(): Promise<void> {
    this.click = await clickHelper(this.page);
  }

  async loginWithEmail(): Promise<void> {
    throw new Error('该平台暂不支持普通邮箱登录');
  }

  async clickLoginWithGoogleBtn(): Promise<void> {
    throw new Error('该平台暂不支持 Google 授权登录');
  }

  async afterLoginGoogle(): Promise<void> {}

  async loginWithGoogle(): Promise<void> {
    await this.clickLoginWithGoogleBtn();
    const context = this.page.context();
    const googleAuthPage = await waitForGooglePopup(context, this.page, 20_000);
    if (!googleAuthPage) {
      if (await this.checkLogin()) {
        return;
      }
      throw new Error('找不到 Google 登录窗口');
    }
    await completeGoogleSignIn(
      googleAuthPage,
      this.account,
      this.account.email,
      this.callbacks,
    );
    await this.afterLoginGoogle();
  }

  async otherAction(): Promise<void> {}
}
