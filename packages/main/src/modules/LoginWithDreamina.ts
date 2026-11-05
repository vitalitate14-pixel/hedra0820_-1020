/**
 * Dreamina (dreamina.capcut.com) 自动登录模块
 * 支持邮箱登录和 Google 登录（type = 'dreamina' 或 'dreamina_G'）
 */

import { bringToFront } from '@main/helpers/bringToFrontHelper';
import type { Page, Browser, BrowserContext, Locator } from 'playwright-core';
import { random } from 'lodash';
import {
    AccountInfo,
    BrowserSession,
    LoginCallbacks,
    launchBrowserSession,
    sleep,
    addHighlightBorder,
    removeHighlightBorder,
    ensurePageReachedTarget,
} from './LoginCommon';
import { completeGoogleSignIn, waitForGooglePopup } from './LoginWithHeygen';

// ──────────── 辅助工具 ────────────

function randYear(): number {
    return random(1980, 2000);
}
function randMonth(): number {
    return random(1, 12);
}
function randDay(): number {
    return random(1, 28);
}
function customRandom(): number {
    return random(random(1034, 1831), random(2240, 3023));
}
async function waitAfterAction(func: () => Promise<void>): Promise<void> {
    await func();
    await sleep(customRandom() / 1000);
}
function delayInput(locator: Locator, text: string) {
    return locator.pressSequentially(text, { delay: random(123, 184) });
}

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
                console.log(`[Dreamina] 跳过: ${name}`);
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

async function waitForManual(
    targetPage: Page,
    email: string,
    condition: () => Promise<boolean>,
) {
    if (targetPage.isClosed()) return;
    try {
        await bringToFront(targetPage, email);
    } catch {
        if (targetPage.isClosed()) return;
    }
    try {
        await addHighlightBorder(targetPage);
    } catch { }
    let resolved = false;
    while (!resolved) {
        if (targetPage.isClosed()) break;
        await sleep(1);
        try {
            if (await condition()) {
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

// ──────────── 选择器常量 ────────────

const WARN_SELECTOR = '.lv_new_sign_in_panel_wide-warn:visible';

// ──────────── Dreamina 登录流程 ────────────

async function performDreaminaLogin(
    page: Page,
    browser: Browser,
    accountInfo: AccountInfo,
    loginMode: 'email' | 'google',
    callbacks?: LoginCallbacks,
): Promise<void> {
    if (!accountInfo) {
        throw new Error('账户信息是必需的！请提供 email、password 和 twoStepCode');
    }

    const click = await clickHelper(page);

    // 打开 Dreamina
    try {
        await page.goto('https://dreamina.capcut.com/ai-tool/home', {
            waitUntil: 'domcontentloaded',
            timeout: 5000,
        });
    } catch { }

    // 等待页面加载
    await waitForLoaded(page);

    // 检测是否已登录
    if (await checkLogin(page)) {
        console.log('[Dreamina] 已登录');
        return;
    }

    if (loginMode === 'google') {
        await loginWithGoogle(page, accountInfo, click, callbacks);
    } else {
        await loginWithEmail(page, accountInfo, click, callbacks);
    }

    // 后续操作：选择生日等
    await otherAction(page, click);
}

async function waitForLoaded(page: Page): Promise<void> {
    for (let i = 0; i < 60; i++) {
        try {
            const avatar = page.locator('#Personal img');
            const login = page.locator('#SiderMenuLogin');
            const loaded = await Promise.any([
                avatar
                    .getAttribute('src', { timeout: 1000 })
                    .then(async (src) => {
                        if (!src) return Promise.reject();
                        console.log('[Dreamina] 检测到已登录');
                    }),
                login.waitFor({ state: 'visible', timeout: 1000 }).then(() => {
                    console.log('[Dreamina] 检测到登录按钮');
                }),
            ]).then(() => true);
            if (loaded) return;
        } catch { }
        await sleep(1);
    }
    throw new Error('[Dreamina] 找不到登录按钮');
}

async function checkLogin(page: Page): Promise<boolean> {
    const el = page.locator('#Personal');
    try {
        if (await el.isVisible()) return true;
    } catch { }
    try {
        const panel = getBirthdayPanel(page);
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        return true;
    } catch { }
    return false;
}

function getBirthdayPanel(page: Page): Locator {
    return page.locator('.lv_new_sign_in_panel_wide-birthday-detail');
}

async function checkWarn(page: Page): Promise<void> {
    const warnLabel = page.locator(WARN_SELECTOR);
    if (await warnLabel.isVisible()) {
        const text = await warnLabel.textContent();
        if (text) throw Error(text);
    }
}

async function inputContent(
    page: Page,
    el: Locator,
    content: string,
): Promise<void> {
    await waitAfterAction(async () => {
        await delayInput(el, content);
        await el.press('Tab');
    });
    await checkWarn(page);
}

// ──────── 邮箱登录 ────────

async function loginWithEmail(
    page: Page,
    accountInfo: AccountInfo,
    click: Awaited<ReturnType<typeof clickHelper>>,
    callbacks?: LoginCallbacks,
): Promise<void> {
    const signInSelector = '#SiderMenuLogin';
    console.log('[Dreamina] 点击 Sign in');
    await click(signInSelector, '登录');

    const emailLogin = page
        .locator('.lv_new_third_part_sign_in_expand-button')
        .nth(3);
    console.log('[Dreamina] 点击邮箱登录');
    await click(emailLogin, '邮箱登录');

    const loginPanel = page.locator(
        '.lv_new_sign_in_panel_wide-detail-content',
    );

    console.log('[Dreamina] 点击注册');
    await waitAfterAction(async () => {
        const register = loginPanel.locator(
            '.lv-space-item .new-forget-pwd-btn',
        );
        await click(register, '注册');
    });

    const inputInfo = async () => {
        const emailInput = loginPanel.locator(
            '.lv_new_sign_in_panel_wide-form-email input',
        );
        const email = await emailInput.inputValue();
        if (email != accountInfo.email) {
            console.log('[Dreamina] 输入邮箱');
            await emailInput.fill('');
            await inputContent(page, emailInput, accountInfo.email);
        }

        const passwordInput = loginPanel.locator(
            '.lv_new_sign_in_panel_wide-form-password input',
        );
        const password = await passwordInput.inputValue();
        if (password != accountInfo.password) {
            console.log('[Dreamina] 输入密码');
            await passwordInput.fill('');
            await inputContent(page, passwordInput, accountInfo.password);
        }

        console.log('[Dreamina] 点击继续');
        const continueBtn = loginPanel.locator(
            '.lv_new_sign_in_panel_wide-sign-in-button',
        );
        await waitAfterAction(async () => {
            click(continueBtn, '继续');
        });
    };

    await inputInfo();

    const codePanel = page.locator(
        '.lv_new_sign_in_panel_wide-code-detail',
    );
    const warnLabel = page.locator(WARN_SELECTOR);

    const result = await Promise.any([
        codePanel
            .waitFor({ state: 'visible', timeout: 30000 })
            .then(() => true),
        warnLabel
            .waitFor({ state: 'visible', timeout: 30000 })
            .then(() => false),
    ]);

    if (result) {
        // 需要验证码 → 等待用户操作
        await waitForManual(page, accountInfo.email, async () => {
            const panel = getBirthdayPanel(page);
            try {
                await panel.waitFor({ state: 'visible', timeout: 5000 });
                return true;
            } catch {
                return false;
            }
        });
    } else {
        try {
            await checkWarn(page);
        } catch (e: any) {
            const text = e.message;
            const loginBtn = loginPanel.locator(
                '.lv_new_sign_in_panel_wide-footer-switch-button',
            );
            if (await loginBtn.isVisible()) {
                const login = await loginBtn.textContent();
                if (
                    login &&
                    text.toLocaleLowerCase().includes(login.toLocaleLowerCase())
                ) {
                    console.log('[Dreamina] 点击登录');
                    await click(loginBtn, '登录');
                    await inputInfo();
                    const avatar = page.locator('#Personal');
                    const warnLabel2 = page.locator(WARN_SELECTOR);
                    let result2: boolean;
                    try {
                        result2 = await Promise.any([
                            avatar
                                .waitFor({ state: 'visible', timeout: 30000 })
                                .then(() => true),
                            warnLabel2
                                .waitFor({ state: 'visible', timeout: 30000 })
                                .then(() => false),
                        ]);
                    } catch {
                        throw new Error('登录出错，请检查邮箱密码是否正确');
                    }
                    if (!result2) {
                        await checkWarn(page);
                    } else {
                        return;
                    }
                }
            }
            throw e;
        }
    }
}

// ──────── Google 登录 ────────

async function loginWithGoogle(
    page: Page,
    accountInfo: AccountInfo,
    click: Awaited<ReturnType<typeof clickHelper>>,
    callbacks?: LoginCallbacks,
): Promise<void> {
    const signInSelector = '#SiderMenuLogin';
    console.log('[Dreamina] 点击 Sign in');
    await click(signInSelector, '登录');

    const googleSelector = `.lv_new_third_part_sign_in_expand-button:has-text("Google")`;
    console.log('[Dreamina] 点击 使用 Google 登录');
    await click(googleSelector, '谷歌登录');

    const context = page.context();
    const googleAuthPage = await waitForGooglePopup(context, page, 10000);
    if (!googleAuthPage) {
        if (await checkLogin(page)) {
            return;
        } else {
            throw new Error('[Dreamina] 找不到 Google 登录窗口');
        }
    }
    await completeGoogleSignIn(
        googleAuthPage,
        accountInfo,
        accountInfo.email,
        callbacks,
    );
}

// ──────── 后续操作（生日选择等）────────

async function otherAction(
    page: Page,
    click: Awaited<ReturnType<typeof clickHelper>>,
): Promise<void> {
    const panel = getBirthdayPanel(page);

    // 生日选择
    await (async () => {
        try {
            await panel.waitFor({ state: 'visible', timeout: 10000 });
        } catch {
            return; // 没有出现生日面板，跳过
        }

        await sleep(2);

        // 输入年份
        await waitAfterAction(async () => {
            const year = randYear().toString();
            console.log('[Dreamina] 输入年：', year);
            await delayInput(
                panel.locator('.gate_birthday-picker-input[placeholder=Year]'),
                year,
            );
        });

        // 选择月份
        await waitAfterAction(async () => {
            const monthInput = panel.locator(
                '.gate_birthday-picker-selector:has-text("Month")',
            );
            console.log('[Dreamina] 点击月');
            await click(monthInput, '月份下拉框');
            const month = randMonth() - 1;
            const monthItem = page
                .locator('.age_gate_birthday-selector')
                .locator('li')
                .nth(month);
            await monthItem.scrollIntoViewIfNeeded();
            console.log('[Dreamina] 选择月：', month);
            await click(monthItem, '月份');
        });

        // 选择日期
        await waitAfterAction(async () => {
            const dayInput = panel.locator(
                '.gate_birthday-picker-selector:has-text("Day")',
            );
            console.log('[Dreamina] 点击日');
            const day = randDay() - 1;
            await click(dayInput, '日期下拉框');
            const dayItem = page
                .locator('.age_gate_birthday-selector')
                .locator('li')
                .nth(day);
            await dayItem.scrollIntoViewIfNeeded();
            console.log('[Dreamina] 选择日：', day);
            await click(dayItem, '日期');
        });

        console.log('[Dreamina] 选择继续');
        await waitAfterAction(async () => {
            const next = panel.locator(
                '.lv_new_sign_in_panel_wide-birthday-next',
            );
            await click(next, '继续');
        });
    })();

    // 品牌通知确认
    await click(
        '.lv_brand_notice_panel_wide-primary-button',
        '确定',
        true,
        7000,
    );

    // 问卷弹窗
    try {
        const modal = page.locator('.lv-modal-simple');
        await modal.waitFor({ state: 'visible', timeout: 10000 });
        const options = modal.locator("[class^=question-option]");
        const number = random(0, 7);
        try {
            await click(options.nth(number), '');
            await click("[class^=footer] button", '');
        } catch {
            await click(
                '.lv-modal-simple [class^=close-btn]',
                '关闭按钮',
                true,
            );
        }
    } catch { }
}

// ──────────── 导出入口 ────────────

export async function loginWithDreamina(
    accountInfo: AccountInfo,
    callbacks?: LoginCallbacks,
    loginMode: 'email' | 'google' = 'email',
): Promise<BrowserSession> {
    let closeMenuall = false;
    try {
        const browserSession = await launchBrowserSession(
            accountInfo.email,
            callbacks,
        );
        console.log('[Dreamina] 打开浏览器');

        performDreaminaLogin(
            browserSession.page,
            browserSession.browser,
            accountInfo,
            loginMode,
            callbacks,
        )
            .then(async () => {
                console.log('[Dreamina] 登录成功');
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
