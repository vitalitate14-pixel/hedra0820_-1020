/**
 * 海螺 (hailuoai.video) 自动登录模块
 * 仅支持 Google 登录（type = 'hailuo_G'）
 */

import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { Page, Browser, Locator } from 'playwright-core';
import { random } from 'lodash';
import {
    AccountInfo,
    BrowserSession,
    LoginCallbacks,
    launchBrowserSession,
    sleep,
    ensurePageReachedTarget,
} from './LoginCommon';
import { completeGoogleSignIn, waitForGooglePopup } from './LoginWithHeygen';

// ──────────── 辅助工具 ────────────

/** 仿人鼠标移动 */
async function humanMove(
    page: Page,
    from: { x: number; y: number },
    to: { x: number; y: number },
) {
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

/** 仿人点击辅助 */
async function clickHelper(page: Page) {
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
        name: string,
        allowSkip = false,
        timeout = 5000,
    ) => {
        let el: Locator;
        if (typeof selector === 'string') {
            el = page.locator(selector);
        } else {
            el = selector;
        }
        if (allowSkip) {
            try {
                await el.waitFor({ state: 'visible', timeout });
            } catch {
                console.log(`[Hailuo] 跳过: ${name}`);
                return;
            }
        }
        try {
            const box = await el.boundingBox();
            if (!box) throw new Error('找不到' + name);
            const target = {
                x: box.x + box.width / 4 + (box.width / 2) * Math.random(),
                y: box.y + box.height / 4 + (box.height / 2) * Math.random(),
            };
            await humanMove(page, mousePos, target);
            Object.assign(mousePos, target);
            await el.click({ delay: 87 + Math.random() * 132 });
            await page.waitForTimeout(1045 + 1092 * Math.random());
        } catch (e: any) {
            console.error(e);
            throw new Error(`点击${name}出错：${e.message}`);
        }
    };
}

// ──────────── Hailuo 登录流程 ────────────

/**
 * 在侧边栏中找到登录按钮
 * 海螺的侧边栏最后一组按钮中，只有一个 div 的子元素才是登录/头像按钮
 */
async function findSignButton(page: Page): Promise<Locator | undefined> {
    const bottomActions = page.locator('.sidebar-container > *').last();
    const actions = bottomActions.locator('> *');
    const actionCount = await actions.count();
    for (let i = 0; i < actionCount; i++) {
        const divCount = await actions.nth(i).locator('div').count();
        if (divCount === 1) {
            return actions.nth(i);
        }
    }
    return undefined;
}

async function ensureLoaded(page: Page): Promise<boolean> {
    const signBtn = await findSignButton(page);
    return Boolean(
        (await signBtn?.isVisible()) && (await signBtn?.isEnabled()),
    );
}

async function checkLogin(page: Page): Promise<boolean> {
    const signIn = await findSignButton(page);
    if (signIn) {
        const img = signIn.locator('img');
        if (await img.count()) {
            return true; // 已登录（头像可见）
        }
    }
    return false;
}

async function performHailuoLogin(
    page: Page,
    browser: Browser,
    accountInfo: AccountInfo,
    callbacks?: LoginCallbacks,
): Promise<void> {
    if (!accountInfo) {
        throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
    }

    const click = await clickHelper(page);

    // 打开海螺
    try {
        await page.goto('https://hailuoai.video', {
            waitUntil: 'domcontentloaded',
            timeout: 5000,
        });
    } catch { }

    // 等待页面加载
    for (let i = 0; i < 60; i++) {
        try {
            if (await ensureLoaded(page)) break;
        } catch { }
        await sleep(1);
    }

    // 检测是否已登录
    if (await checkLogin(page)) {
        console.log('[Hailuo] 已登录');
        return;
    }

    // Google 登录
    const signIn = await findSignButton(page);
    if (!signIn) throw new Error('[Hailuo] 找不到登录按钮');

    await click(signIn, '登录');
    console.log('[Hailuo] 点击 Sign in');

    const googleSelector = `button:has-text("Google")`;
    console.log('[Hailuo] 点击 使用 Google 登录');
    await click(googleSelector, '谷歌登录');

    const context = page.context();
    const googleAuthPage = await waitForGooglePopup(context, page, 10000);
    if (!googleAuthPage) {
        if (await checkLogin(page)) {
            return;
        } else {
            throw new Error('[Hailuo] 找不到 Google 登录窗口');
        }
    }

    await completeGoogleSignIn(
        googleAuthPage,
        accountInfo,
        accountInfo.email,
        callbacks,
    );
}

// ──────────── 导出入口 ────────────

export async function loginWithHailuo(
    accountInfo: AccountInfo,
    callbacks?: LoginCallbacks,
): Promise<BrowserSession> {
    let closeMenuall = false;
    try {
        const browserSession = await launchBrowserSession(
            accountInfo.email,
            callbacks,
        );
        console.log('[Hailuo] 打开浏览器');

        performHailuoLogin(
            browserSession.page,
            browserSession.browser,
            accountInfo,
            callbacks,
        )
            .then(async () => {
                console.log('[Hailuo] 登录成功');
                if (closeMenuall) return;
                void bringToFront(browserSession.page, accountInfo.email, { reason: 'success' }).catch(() => { });
                await ensurePageReachedTarget(browserSession.page, callbacks?.targetUrl);
                callbacks?.onSuccess?.();
            })
            .catch((error) => {
                if (closeMenuall) return;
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
