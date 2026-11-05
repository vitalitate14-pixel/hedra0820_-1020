import { Page } from "playwright-core";
import { exec } from "child_process";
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

    if (background && reason === 'manual') {
        notifyManualAction(email);
    }

    if (platform() === 'win32') {
        const devPath = path.join(app.getAppPath(), "buildResources", "nircmdc.exe")
        const prodPath = path.join(app.getAppPath(), "buildResources", "nircmdc.exe")
        const nircmdcPath = isDev ? devPath : prodPath;
        exec(`${nircmdcPath} win activate title "${btoa(email).replace(/=/g, '')}"`);
    }
    // 后台启动的应用被隐藏，人工处理时显式显示对应账号进程。
    if (process.platform === 'darwin') {
        const { emailToPidMap } = await import('./chromeOperator');
        const pid = emailToPidMap.get(email);
        if (pid) {
            const { runBrowserWindowNative } = await import('./browserWindowNative');
            await runBrowserWindowNative(['activate-app', String(pid)]);
        }
    }
    await page.bringToFront();
}

// 同一账号短时间内只提醒一次，避免轮询中重复弹通知
const lastNotifyAt = new Map<string, number>();
function notifyManualAction(email: string) {
    try {
        const now = Date.now();
        if (now - (lastNotifyAt.get(email) ?? 0) < 60_000) return;
        lastNotifyAt.set(email, now);
        if (!Notification.isSupported()) return;
        new Notification({ title: '需要手动处理', body: `${email} 需要人工验证，已切到前台` }).show();
    } catch { /* 通知失败不影响登录 */ }
}

export { bringToFront };
