/**
 * 通过 Chrome CDP 协议安装扩展程序
 * 使用 Extensions.loadUnpacked API（Chrome 139+ 唯一可用的程序化安装方式）
 *
 * 前置条件：浏览器启动时需添加 --enable-unsafe-extension-debugging 参数
 */

import { Page, Browser, CDPSession } from 'playwright-core';
import { existsSync, readdirSync, readFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { app } from 'electron';
import { lowDb } from '@main/lowdb';

// 等待函数
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 日志函数
const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
};

/**
 * 获取需要安装的扩展列表
 * 扫描 userData/extensions 目录下的所有解压扩展
 */
export function getExtensionsToInstall(): { path: string; name: string; id?: string }[] {
    // 优先使用自定义路径，否则使用默认路径
    let extensionsDir = join(app.getPath('userData'), 'extensions');
    try {
        lowDb.read();
        const settings = lowDb.get('settings').value();
        if (settings?.extensionsPath && existsSync(settings.extensionsPath)) {
            extensionsDir = settings.extensionsPath;
        }
    } catch { }

    const extensions: { path: string; name: string; id?: string }[] = [];

    if (!existsSync(extensionsDir)) {
        log(`[ExtensionInstaller] Extensions directory not found: ${extensionsDir}`);
        return extensions;
    }

    const entries = readdirSync(extensionsDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) {
            const extPath = join(extensionsDir, entry.name);
            const manifestPath = join(extPath, 'manifest.json');

            if (existsSync(manifestPath)) {
                try {
                    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
                    let name = manifest.name || entry.name;

                    // 处理国际化名称
                    if (name.startsWith('__MSG_') && name.endsWith('__')) {
                        const msgKey = name.slice(6, -2);
                        const locales = ['en', 'en_US', 'zh_CN', 'zh'];
                        for (const locale of locales) {
                            const localeFile = join(extPath, '_locales', locale, 'messages.json');
                            if (existsSync(localeFile)) {
                                try {
                                    const messages = JSON.parse(readFileSync(localeFile, 'utf-8'));
                                    if (messages[msgKey]?.message) {
                                        name = messages[msgKey].message;
                                        break;
                                    }
                                } catch { }
                            }
                        }
                    }

                    extensions.push({
                        path: extPath,
                        name: name,
                        id: entry.name,
                    });
                    log(`[ExtensionInstaller] Found extension: ${name} at ${extPath}`);
                } catch (e) {
                    log(`[ExtensionInstaller] Failed to parse manifest for ${entry.name}: ${e}`);
                }
            }
        }
    }

    return extensions;
}

/**
 * 通过 CDP Extensions.loadUnpacked 安装单个扩展
 */
async function installExtensionViaCDP(
    session: CDPSession,
    extensionPath: string,
    extensionName: string,
): Promise<{ success: boolean; extensionId?: string; error?: string }> {
    log(`[ExtensionInstaller] Installing via CDP: ${extensionName} from ${extensionPath}`);

    try {
        const result = await (session as any).send('Extensions.loadUnpacked', {
            path: extensionPath,
        });

        if (result && result.id) {
            log(`[ExtensionInstaller] ✅ Installed: ${extensionName} (ID: ${result.id})`);
            return { success: true, extensionId: result.id };
        } else {
            log(`[ExtensionInstaller] ⚠️ No ID returned for: ${extensionName}`);
            return { success: false, error: 'No extension ID returned' };
        }
    } catch (e: any) {
        const errorMessage = e.message || String(e);
        log(`[ExtensionInstaller] ❌ CDP failed for ${extensionName}: ${errorMessage}`);

        if (errorMessage.includes('Method not available') || errorMessage.includes('not found')) {
            return {
                success: false,
                error: 'CDP Extensions API not available. Ensure --enable-unsafe-extension-debugging is set.',
            };
        }

        return { success: false, error: errorMessage };
    }
}

/**
 * 安装所有扩展（纯 CDP 方式）
 */
export async function installAllExtensions(
    page: Page,
    browser: Browser,
): Promise<{ total: number; success: number; failed: string[] }> {
    const result = { total: 0, success: 0, failed: [] as string[] };

    const extensions = getExtensionsToInstall();
    result.total = extensions.length;

    if (extensions.length === 0) {
        log('[ExtensionInstaller] No extensions to install');
        return result;
    }

    log(`[ExtensionInstaller] Installing ${extensions.length} extension(s) via CDP...`);

    // 获取 CDP session
    const context = browser.contexts()[0];
    if (!context) {
        log('[ExtensionInstaller] No browser context available');
        result.failed = extensions.map(e => e.name);
        return result;
    }

    try {
        const session = await context.newCDPSession(page);

        for (const ext of extensions) {
            if (!browser.isConnected()) {
                log('[ExtensionInstaller] Browser disconnected, stopping installation');
                result.failed.push(ext.name);
                continue;
            }

            const installResult = await installExtensionViaCDP(session, ext.path, ext.name);
            if (installResult.success) {
                result.success++;
            } else {
                result.failed.push(ext.name);
                // 如果 CDP API 不可用，后续扩展也不会成功，跳出循环
                if (installResult.error?.includes('not available')) {
                    log('[ExtensionInstaller] CDP API not available, skipping remaining extensions');
                    for (let i = extensions.indexOf(ext) + 1; i < extensions.length; i++) {
                        result.failed.push(extensions[i].name);
                    }
                    break;
                }
            }

            // 短暂等待，避免过快调用
            await sleep(200);
        }
    } catch (e) {
        log(`[ExtensionInstaller] CDP session error: ${e}`);
        // 将未处理的扩展标记为失败
        const processedCount = result.success + result.failed.length;
        for (let i = processedCount; i < extensions.length; i++) {
            result.failed.push(extensions[i].name);
        }
    }

    log(`[ExtensionInstaller] Done: ${result.success}/${result.total} installed`);
    if (result.failed.length > 0) {
        log(`[ExtensionInstaller] Failed: ${result.failed.join(', ')}`);
    }
    return result;
}

/**
 * 自动安装扩展的入口函数
 */
export async function autoInstallExtensions(
    page: Page,
    browser: Browser,
): Promise<void> {
    try {
        const result = await installAllExtensions(page, browser);
        if (result.failed.length > 0) {
            log(`[ExtensionInstaller] Some extensions failed: ${result.failed.join(', ')}`);
        }
        if (result.success === 0 && result.total > 0) {
            log('[ExtensionInstaller] WARNING: No extensions installed!');
            log('[ExtensionInstaller] Ensure browser launched with --enable-unsafe-extension-debugging');
        }
    } catch (e) {
        log(`[ExtensionInstaller] Auto install failed: ${e}`);
    }
}
