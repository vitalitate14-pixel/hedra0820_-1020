import { Page } from "playwright-core";
import { execFile } from "child_process";
import { existsSync } from "fs";
import { platform } from "os";
import { app, Notification } from 'electron';
import path from 'node:path';
import { db } from '@main/db/DBServer';

const isDev = app ? !app.isPackaged : false;

/**
 * 置顶原因：
 * - manual：需要人工处理（验证码 / 设备确认等），始终置顶
 * - success：登录成功后的展示性置顶，后台静默模式下跳过
 */
export type BringToFrontReason = 'manual' | 'success';

/** 后台静默登录：默认开启，避免批量登录时浏览器反复抢占焦点导致电脑无法操作。 */
export async function isBackgroundLoginEnabled(): Promise<boolean> {
    try {
        const settings: any = await db.Settings.getSettings();
        return settings?.backgroundLogin !== false;
    } catch {
        return true;
    }
}

// 处理 window 无法将 chrome 窗口置顶问题
async function bringToFront(page: Page, email: string, options?: { reason?: BringToFrontReason }) {
    const reason = options?.reason ?? 'manual';
    const background = await isBackgroundLoginEnabled();
    if (background && reason === 'success') return;

    // 后台模式下的“人工处理”：Google 登录途中经常短暂经过 CheckCookie / AccountChooser / oauth 等正常跳转页，
    // 会被误判为需要人工验证。先等 6 秒，页面仍停在同一地址才真正切到前台，避免窗口一闪而过打扰用户。
    if (background && reason === 'manual') {
        const urlAtCall = safeUrl(page);
        void (async () => {
            await new Promise((r) => setTimeout(r, 6000));
            if (page.isClosed() || safeUrl(page) !== urlAtCall) return;
            notifyManualAction(email);
            await activatePage(page, email).catch(() => { });
        })();
        return;
    }

    await activatePage(page, email);
}

function safeUrl(page: Page): string {
    try { return page.url(); } catch { return ''; }
}

async function activatePage(page: Page, email: string) {
    // 后台启动的应用被隐藏/最小化，人工处理时显式显示对应账号进程（activate-app 会先解除焦点保安对它的保护）。
    if (process.platform === 'darwin' || process.platform === 'win32') {
        const { emailToPidMap } = await import('./chromeOperator');
        const pid = emailToPidMap.get(email);
        if (pid) {
            const { runBrowserWindowNative } = await import('./browserWindowNative');
            await runBrowserWindowNative(['activate-app', String(pid)]).catch(() => {});
        }
    }
    if (platform() === 'win32') {
        const devPath = path.join(app.getAppPath(), "buildResources", "nircmdc.exe");
        const prodPath = path.join(app.getAppPath(), "buildResources", "nircmdc.exe");
        const nircmdcPath = isDev ? devPath : prodPath;
        if (existsSync(nircmdcPath)) {
            execFile(nircmdcPath, ['win', 'activate', 'title', btoa(email).replace(/=/g, '')], { windowsHide: true }, () => {});
        }
    }
    await page.bringToFront();
}

/**
 * 自动化流程里“切到该标签页”的通用入口：
 * 后台静默模式下直接跳过（Playwright/CDP 对非前台标签页同样可以读写点击，Page.bringToFront 在 macOS 上会把整个 Chrome 拉到最前抢焦点）；
 * 关闭后台模式时保持原来的行为。
 */
export async function bringPageToFrontIfAllowed(page: Page | null | undefined): Promise<void> {
    if (!page || page.isClosed()) return;
    if (await isBackgroundLoginEnabled()) return;
    await page.bringToFront().catch(() => { });
}

// 同一账号短时间内只提醒一次，避免轮询中重复弹通知
const lastNotifyAt = new Map<string, number>();
function notifyManualAction(email: string) {
    try {
        const now = Date.now();
        if (now - (lastNotifyAt.get(email) ?? 0) < 60_000) return;
        lastNotifyAt.set(email, now);
        try {
            void import('./petWindowManager')
                .then((mod) => {
                    mod.pushExternalPetAlert({
                        source: 'manual_verify',
                        severity: 'urgent',
                        title: '账号需人工验证',
                        detail: `${email} 需要人工验证，已切到前台`,
                        email,
                    });
                })
                .catch(() => { });
        } catch { }
        if (!Notification.isSupported()) return;
        new Notification({ title: '需要手动处理', body: `${email} 需要人工验证，已切到前台` }).show();
    } catch { /* 通知失败不影响登录 */ }
}

export { bringToFront };
