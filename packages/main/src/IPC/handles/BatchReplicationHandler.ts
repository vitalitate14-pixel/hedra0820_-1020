import { app } from 'electron';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import {
    getStableProfilePath,
    candidateProfileDirs,
} from '@main/helpers/bookmarksTemplate';
import {
    existsSync,
    readdirSync,
    readFileSync,
    copyFileSync,
    mkdirSync,
    rmSync,
    statSync,
    writeFileSync,
    appendFileSync,
    unlinkSync,
    truncateSync,
} from 'node:fs';
import { join, basename, isAbsolute, dirname } from 'node:path';
import { execSync } from 'node:child_process';
import { lowDb } from '@main/lowdb';

type ProfileExtensionInfo = {
    id: string;
    name: string;
    version: string;
    path: string;
    icon?: string;
    installTime?: string;
    keyFromPref?: string;
};

const MAX_REPLICATION_LOG_BYTES = 5 * 1024 * 1024;

function trimOversizedLog(logPath: string) {
    if (existsSync(logPath) && statSync(logPath).size >= MAX_REPLICATION_LOG_BYTES) {
        truncateSync(logPath, 0);
    }
}

function appendBoundedLog(logPath: string, line: string) {
    try {
        trimOversizedLog(logPath);
        appendFileSync(logPath, `${line}\n`);
    } catch { }
}

type LocalExtensionInfo = ProfileExtensionInfo & {
    folderName: string;
    manifest?: any;
    manifestKey: string;
    manifestKeySource: 'manifest' | 'stored' | 'generated';
};

type ExtensionMetaStore = Record<string, { key: string }>;

export function BatchReplicationHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
    try { trimOversizedLog(join(process.cwd(), 'replication_debug.log')); } catch { }

    const getSortedCandidates = (email: string) => {
        const candidates = candidateProfileDirs(email);
        const stable = getStableProfilePath(email);
        if (!candidates.includes(stable) && existsSync(stable)) {
            candidates.push(stable);
        }

        // Sort by Preferences mtime (newest first)
        return candidates.sort((a, b) => {
            const getMtime = (dir: string) => {
                try {
                    const p = join(dir, 'Default', 'Preferences');
                    if (existsSync(p)) return statSync(p).mtimeMs;
                    return 0;
                } catch {
                    return 0;
                }
            };
            return getMtime(b) - getMtime(a);
        });
    };

    IPC.on('getProfileBookmarks', async (email) => {
        const candidates = getSortedCandidates(email);
        if (candidates.length === 0) return { path: '', count: 0, bookmarks: [] };

        const profileRoot = candidates[0];
        const bookmarksPath = join(profileRoot, 'Default', 'Bookmarks');

        if (existsSync(bookmarksPath)) {
            try {
                const content = readFileSync(bookmarksPath, 'utf-8');
                const json = JSON.parse(content);
                let count = 0;
                const bookmarks: { id: string; title: string; url: string; folder: string }[] = [];

                const traverse = (node: any, folder: string) => {
                    if (node.type === 'url') {
                        count++;
                        bookmarks.push({ id: node.id, title: node.name, url: node.url, folder });
                    } else if (node.children) {
                        const newFolder = folder ? `${folder} > ${node.name}` : node.name;
                        // Don't include "Roots" like "bookmark_bar" in the display path if possible, or just map them
                        let displayFolder = newFolder;
                        if (folder === '' && (node.name === 'Bookmarks Bar' || node.name === '书签栏')) displayFolder = '书签栏';
                        if (folder === '' && (node.name === 'Other Bookmarks' || node.name === '其他书签')) displayFolder = '其他书签';

                        node.children.forEach((child: any) => traverse(child, displayFolder));
                    }
                };

                if (json.roots) {
                    Object.values(json.roots).forEach((root: any) => traverse(root, ''));
                }

                return { path: bookmarksPath, count, bookmarks };
            } catch {
                return { path: bookmarksPath, count: 0, bookmarks: [] };
            }
        }
        return { path: '', count: 0, bookmarks: [] };
    });

    IPC.on('getProfileExtensions', async (email) => {
        const candidates = getSortedCandidates(email);

        for (const root of candidates) {
            const exts = findExtensionsInProfile(root);
            if (exts.length > 0) return exts;
        }
        return [];
    });

    IPC.on('replicateBrowserData', async ({ sourceEmail, targetEmails, options }) => {
        const logPath = join(process.cwd(), 'replication_debug.log');
        const log = (msg: string) => {
            const line = `[${new Date().toISOString()}] ${msg}`;
            console.log(line);
            try {
                appendBoundedLog(logPath, line);
            } catch { }
        };

        log(`replicateBrowserData from ${sourceEmail}`);

        // 确保浏览器已关闭
        const running = detectRunningBrowsers();
        if (running.length > 0) {
            const msg = `请先关闭 Chrome 再复制: ${running.join(', ')}`;
            log(msg);
            return targetEmails.map(email => ({ email, success: false, error: msg }));
        }

        const results: { email: string; success: boolean; error?: string }[] = [];
        const sourceCandidates = getSortedCandidates(sourceEmail);

        if (sourceCandidates.length === 0) {
            return targetEmails.map(email => ({ email, success: false, error: 'Source profile not found' }));
        }

        const sourceProfileRoot = sourceCandidates[0];
        const sourceDefDir = join(sourceProfileRoot, 'Default');

        const allSourceExtensions = findExtensionsInProfile(sourceProfileRoot);
        const selectedExtensions = allSourceExtensions.filter(ext => (options.extensions || []).includes(ext.id));
        const selectedExtensionIds = selectedExtensions.map(ext => ext.id);

        for (const targetEmail of targetEmails) {
            try {
                const targetCandidates = getSortedCandidates(targetEmail);
                if (targetCandidates.length === 0) {
                    results.push({ email: targetEmail, success: false, error: 'Target profile not found' });
                    continue;
                }
                const targetProfileRoot = targetCandidates[0];
                const targetDefDir = join(targetProfileRoot, 'Default');
                mkdirSync(targetDefDir, { recursive: true });

                log(`Processing target: ${targetEmail}`);

                // Handle Bookmarks
                if (options.bookmarks) {
                    const srcBookmarks = join(sourceDefDir, 'Bookmarks');
                    const dstBookmarks = join(targetDefDir, 'Bookmarks');
                    if (existsSync(srcBookmarks)) {
                        if (options.selectedBookmarkIds) {
                            try {
                                const content = readFileSync(srcBookmarks, 'utf-8');
                                const json = JSON.parse(content);
                                const selectedSet = new Set(options.selectedBookmarkIds);

                                const filterNode = (node: any): any => {
                                    if (node.type === 'url') {
                                        return selectedSet.has(node.id) ? node : null;
                                    }
                                    if (node.children) {
                                        const newChildren = node.children.map((c: any) => filterNode(c)).filter((c: any) => c !== null);
                                        return { ...node, children: newChildren };
                                    }
                                    return node;
                                };

                                if (json.roots) {
                                    Object.keys(json.roots).forEach(key => {
                                        json.roots[key] = filterNode(json.roots[key]);
                                    });
                                }
                                writeFileSync(dstBookmarks, JSON.stringify(json, null, 2));
                            } catch (err) {
                                log(`Error filtering bookmarks: ${err}`);
                                copyFileSync(srcBookmarks, dstBookmarks);
                            }
                        } else {
                            copyFileSync(srcBookmarks, dstBookmarks);
                        }
                    }
                }

                // Preferences are no longer copied wholesale; Chrome 会拒绝跨 Profile 的直接覆盖
                if (options.preferences) {
                    log('跳过 Preferences 全量复制（Chrome 会在启动时回滚该文件）');
                }

                // Handle Extensions
                if (selectedExtensionIds.length > 0) {
                    // 1) Copy Extension Code
                    const { targetPaths, failed } = copySelectedExtensions({
                        extensions: selectedExtensions,
                        targetDefaultDir: targetDefDir,
                        log,
                    });

                    if (failed.length) {
                        results.push({ email: targetEmail, success: false, error: `扩展代码复制失败: ${failed.join(', ')}` });
                        continue;
                    }

                    // 2) Read source extension settings from Secure Preferences
                    const sourceSecurePrefPath = join(sourceDefDir, 'Secure Preferences');
                    const sourceExtensionSettings = readExtensionSettingsFromSecurePrefs(sourceSecurePrefPath, selectedExtensionIds, log);

                    // 3) Write extension settings to target Secure Preferences
                    const targetSecurePrefPath = join(targetDefDir, 'Secure Preferences');
                    const targetPrefPath = join(targetDefDir, 'Preferences');

                    // Ensure target Preferences exists (for developer mode)
                    if (!existsSync(targetPrefPath)) {
                        writeFileSync(targetPrefPath, JSON.stringify({}, null, 2));
                        log(`Created empty Preferences for ${targetEmail}`);
                    }


                    // Strip protection from Preferences
                    stripProtection(targetPrefPath, log);

                    // Apply extension settings to Secure Preferences
                    // (protection will be removed inside this function before writing)
                    applyExtensionSettingsToSecurePrefs({
                        dstSecurePrefPath: targetSecurePrefPath,
                        sourceSettings: sourceExtensionSettings,
                        targetPaths,
                        log,
                    });

                    // Enable developer mode in Preferences
                    ensureDeveloperMode(targetPrefPath, log);

                    if (options.extensionData) {
                        log('插件数据(Local Extension Settings) 不再直接复制，Chrome 启动后会自行生成');
                    }
                }

                results.push({ email: targetEmail, success: true });

            } catch (err: any) {
                log(`Error replicating to ${targetEmail}: ${err}`);
                results.push({ email: targetEmail, success: false, error: err.message });
            }
        }

        if (options.extensions) {
            const okEmails = results.filter((r) => r.success).map((r) => r.email);
            if (okEmails.length) void IPC.send('profileExtensionsChange', okEmails);
        }

        return results;
    });

    IPC.on('selectLocalExtensionFolder', async () => {
        const { dialog } = require('electron');
        const result = await dialog.showOpenDialog({
            properties: ['openDirectory'],
            title: 'Select Extension Directory (containing manifest.json)'
        });

        if (result.canceled || result.filePaths.length === 0) return null;

        const extPath = result.filePaths[0];
        const manifestPath = join(extPath, 'manifest.json');
        if (!existsSync(manifestPath)) {
            // Try to find in subdirectories (e.g. if user selected the parent folder of version)
            // But for simplicity, let's require selecting the folder with manifest.json
            // Or we can try to search one level deep
            const sub = readdirSync(extPath, { withFileTypes: true });
            const subDir = sub.find(d => d.isDirectory() && existsSync(join(extPath, d.name, 'manifest.json')));
            if (subDir) {
                // Found in subdir
                const newPath = join(extPath, subDir.name);
                return parseLocalExtension(newPath);
            }
            throw new Error('manifest.json not found in selected directory');
        }

        return parseLocalExtension(extPath);
    });

    function parseLocalExtension(extPath: string): ProfileExtensionInfo {
        const manifestPath = join(extPath, 'manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const name = manifest.name || 'Unknown';
        const version = manifest.version || '0.0.0';

        // Generate a deterministic ID based on the path if no key is present
        // If key is present, we should ideally derive ID from it, but that's complex.
        // For now, we generate an ID based on path hash to be stable.
        const crypto = require('crypto');
        const hash = crypto.createHash('sha256').update(extPath).digest('hex');
        // Chrome IDs are 32 chars, a-p. But here we just need a unique string.
        // Let's use the first 32 chars of hex, it's fine for our internal logic.
        // But Chrome expects 32 chars a-p for the folder name usually? 
        // Actually copySelectedExtensions uses this ID as folder name.
        // Let's map hex to a-p to be safe and look like a real ID.
        const id = hash.split('').map(c => {
            const code = parseInt(c, 16);
            return String.fromCharCode(97 + code); // 0-15 -> a-p
        }).join('').substring(0, 32);

        // Try to read icon
        let iconPath = '';
        if (manifest.icons) {
            const iconFile = manifest.icons['128'] || manifest.icons['48'] || manifest.icons['16'] || Object.values(manifest.icons)[0];
            if (iconFile) {
                const fullIconPath = join(extPath, iconFile);
                if (existsSync(fullIconPath)) {
                    try {
                        const iconBuf = readFileSync(fullIconPath);
                        const ext = fullIconPath.split('.').pop()?.toLowerCase() || 'png';
                        const mimeType = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
                        iconPath = `data:${mimeType};base64,${iconBuf.toString('base64')}`;
                    } catch { }
                }
            }
        }

        return { id, name, version, path: extPath, icon: iconPath };
    }

    IPC.on('batchInstallLocalExtension', async ({ sourcePath, targetEmails }) => {
        const logPath = join(process.cwd(), 'replication_debug.log');
        const log = (msg: string) => {
            const line = `[${new Date().toISOString()}] ${msg}`;
            console.log(line);
            try {
                appendBoundedLog(logPath, line);
            } catch { }
        };

        log(`batchInstallLocalExtension from ${sourcePath}`);

        const running = detectRunningBrowsers();
        if (running.length > 0) {
            const msg = `请先关闭 Chrome 再安装: ${running.join(', ')}`;
            log(msg);
            return targetEmails.map(email => ({ email, success: false, error: msg }));
        }

        const results: { email: string; success: boolean; error?: string }[] = [];

        try {
            const extInfo = parseLocalExtension(sourcePath);
            const extensions = [extInfo];
            const extensionIds = [extInfo.id];

            for (const targetEmail of targetEmails) {
                try {
                    const targetCandidates = getSortedCandidates(targetEmail);
                    if (targetCandidates.length === 0) {
                        results.push({ email: targetEmail, success: false, error: 'Target profile not found' });
                        continue;
                    }
                    const targetProfileRoot = targetCandidates[0];
                    const targetDefDir = join(targetProfileRoot, 'Default');
                    mkdirSync(targetDefDir, { recursive: true });

                    log(`Installing extension to: ${targetEmail}`);

                    // 1) Copy Extension Code
                    const { targetPaths, failed } = copySelectedExtensions({
                        extensions: extensions,
                        targetDefaultDir: targetDefDir,
                        log,
                    });

                    if (failed.length) {
                        results.push({ email: targetEmail, success: false, error: `扩展安装失败: ${failed.join(', ')}` });
                        continue;
                    }

                    // 2) Construct Settings
                    // We need to read the manifest from the TARGET to get the key (if it was generated/injected)
                    const targetExtPath = targetPaths[extInfo.id];
                    const targetManifestPath = join(targetExtPath, 'manifest.json');
                    const targetManifest = JSON.parse(readFileSync(targetManifestPath, 'utf-8'));

                    const sourceExtensionSettings: Record<string, any> = {
                        [extInfo.id]: {
                            path: targetExtPath, // Will be updated by apply...
                            manifest: targetManifest,
                            location: 4, // Explicitly set as unpacked for local install
                            from_webstore: false,
                        }
                    };

                    // 3) Write extension settings to target Secure Preferences
                    const targetSecurePrefPath = join(targetDefDir, 'Secure Preferences');
                    const targetPrefPath = join(targetDefDir, 'Preferences');

                    if (!existsSync(targetPrefPath)) {
                        writeFileSync(targetPrefPath, JSON.stringify({}, null, 2));
                    }

                    stripProtection(targetPrefPath, log);

                    applyExtensionSettingsToSecurePrefs({
                        dstSecurePrefPath: targetSecurePrefPath,
                        sourceSettings: sourceExtensionSettings,
                        targetPaths,
                        log,
                    });

                    ensureDeveloperMode(targetPrefPath, log);

                    results.push({ email: targetEmail, success: true });

                } catch (err: any) {
                    log(`Error installing to ${targetEmail}: ${err}`);
                    results.push({ email: targetEmail, success: false, error: err.message });
                }
            }
        } catch (e: any) {
            log(`Fatal error in batchInstallLocalExtension: ${e}`);
            return targetEmails.map(email => ({ email, success: false, error: e.message }));
        }

        const okEmails = results.filter((r) => r.success).map((r) => r.email);
        if (okEmails.length) void IPC.send('profileExtensionsChange', okEmails);

        return results;
    });

    IPC.on('getLocalExtensions', async () => {
        const locals = listLocalExtensionsFromDisk();
        return locals.map(ext => ({
            id: ext.id,
            name: ext.name,
            version: ext.version,
            path: ext.path,
            folder: ext.folderName,
            icon: ext.icon,
            manifestKeySource: ext.manifestKeySource,
        }));
    });

    /**
     * 新版插件安装：直接复制到共享的 extensions 目录
     * 利用 CDP Extensions.loadUnpacked 机制，在浏览器启动后自动加载
     * 
     * 优势：
     * 1. 100% 可靠 - 完全绕过 Chrome 的 HMAC 签名验证
     * 2. 所有账号自动共享插件
     * 3. 无需修改 Secure Preferences（Chrome 会回滚这些修改）
     * 4. 兼容 Chrome 139+（--load-extension 已废弃）
     */
    IPC.on('installLocalExtensions', async (payload) => {
        const selectedFolders = Array.isArray(payload?.extensionFolders) ? payload.extensionFolders.filter(Boolean) : [];
        const logPath = join(process.cwd(), 'replication_debug.log');
        const log = (msg: string) => {
            const line = `[${new Date().toISOString()}] ${msg}`;
            console.log(line);
            try {
                appendBoundedLog(logPath, line);
            } catch { }
        };

        log(`[installLocalExtensions] 开始安装插件，共 ${selectedFolders.length} 个`);

        // 插件已经在 extensions 目录下，浏览器启动后通过 CDP Extensions.loadUnpacked 自动加载
        // 这里只需要验证插件存在即可
        const extensionsRoot = getLocalExtensionsRoot();
        const results: { folder: string; success: boolean; error?: string }[] = [];

        for (const folder of selectedFolders) {
            const extPath = join(extensionsRoot, folder);
            const manifestPath = join(extPath, 'manifest.json');

            if (!existsSync(manifestPath)) {
                log(`[installLocalExtensions] 插件 ${folder} 缺少 manifest.json`);
                results.push({ folder, success: false, error: '缺少 manifest.json' });
                continue;
            }

            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
                log(`[installLocalExtensions] 插件 ${folder} (${manifest.name || folder}) 验证成功`);
                results.push({ folder, success: true });
            } catch (e: any) {
                log(`[installLocalExtensions] 插件 ${folder} manifest 解析失败: ${e.message}`);
                results.push({ folder, success: false, error: `manifest 解析失败: ${e.message}` });
            }
        }

        const successCount = results.filter(r => r.success).length;
        log(`[installLocalExtensions] 完成，${successCount}/${results.length} 个插件可用`);
        log(`[installLocalExtensions] 插件将在下次启动浏览器时通过 CDP 自动加载`);

        // 返回格式兼容前端
        return results.map(r => ({
            email: r.folder, // 复用 email 字段显示插件名
            success: r.success,
            error: r.error,
        }));
    });

    /**
     * 从任意路径安装扩展到指定账号
     * 支持拖拽安装功能
     */
    IPC.on('installExtensionFromPath', async (payload) => {
        const extensionPaths = Array.isArray(payload?.extensionPaths) ? payload.extensionPaths.filter(Boolean) : [];
        const targetEmail = payload?.targetEmail;
        const logPath = join(process.cwd(), 'replication_debug.log');
        const log = (msg: string) => {
            const line = `[${new Date().toISOString()}] ${msg}`;
            console.log(line);
            try {
                appendBoundedLog(logPath, line);
            } catch { }
        };

        if (!targetEmail) {
            throw new Error('目标账号未指定');
        }

        if (extensionPaths.length === 0) {
            throw new Error('未提供插件路径');
        }

        log(`[installExtensionFromPath] 开始安装 ${extensionPaths.length} 个插件到 ${targetEmail}`);

        // 获取目标 Profile 路径
        const profilePath = getStableProfilePath(targetEmail);
        if (!profilePath) {
            throw new Error(`找不到账号 ${targetEmail} 的 Profile 目录`);
        }

        const defaultDir = join(profilePath, 'Default');

        // 将扩展复制到共享的 extensions 目录（推荐方式）
        // 这样所有账号都能自动加载
        const sharedExtDir = getLocalExtensionsRoot();
        mkdirSync(sharedExtDir, { recursive: true });

        let successCount = 0;
        for (const extPath of extensionPaths) {
            try {
                const manifestPath = join(extPath, 'manifest.json');
                if (!existsSync(manifestPath)) {
                    log(`[installExtensionFromPath] 跳过无效路径 (无 manifest.json): ${extPath}`);
                    continue;
                }

                const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
                const extName = manifest.name || basename(extPath);
                const folderName = basename(extPath);
                const targetPath = join(sharedExtDir, folderName);

                // 复制扩展文件
                if (existsSync(targetPath)) {
                    // 已存在则先删除
                    rmSync(targetPath, { recursive: true, force: true });
                }

                // 递归复制
                copyDirRecursive(extPath, targetPath);

                log(`[installExtensionFromPath] 已复制插件 ${extName} 到共享目录`);
                successCount++;
            } catch (e: any) {
                log(`[installExtensionFromPath] 复制插件失败: ${extPath} - ${e.message}`);
            }
        }

        log(`[installExtensionFromPath] 完成，${successCount}/${extensionPaths.length} 个插件已复制到共享目录`);
        log(`[installExtensionFromPath] 插件将在启动浏览器时通过 CDP 自动加载`);

        return { success: true, installedCount: successCount };
    });

    // 辅助函数：递归复制目录
    function copyDirRecursive(src: string, dest: string) {
        mkdirSync(dest, { recursive: true });
        const entries = readdirSync(src, { withFileTypes: true });
        for (const entry of entries) {
            const srcPath = join(src, entry.name);
            const destPath = join(dest, entry.name);
            if (entry.isDirectory()) {
                copyDirRecursive(srcPath, destPath);
            } else {
                copyFileSync(srcPath, destPath);
            }
        }
    }

    function findExtensionsInProfile(profileRoot: string) {
        const results: ProfileExtensionInfo[] = [];
        const seenIds = new Set<string>();
        const defDir = join(profileRoot, 'Default');

        const log = (msg: string) => {
            if (import.meta.env.isDev) console.debug(`[ProfileExtensions] ${msg}`);
        };

        // Helper to read manifest and resolve details
        const readExtensionInfo = (extPath: string, id: string, fallbackName: string): ProfileExtensionInfo | null => {
            try {
                const manifestPath = join(extPath, 'manifest.json');
                if (!existsSync(manifestPath)) return null;

                const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
                let name = manifest.name || fallbackName || id;
                const version = manifest.version || '0.0.0';

                // Resolve localized name
                if (name.startsWith('__MSG_') && name.endsWith('__')) {
                    try {
                        const msgKey = name.slice(6, -2);
                        const defaultLocale = manifest.default_locale || 'en';
                        const localesToCheck = [defaultLocale, 'en', 'en_US', 'zh_CN', 'zh'];

                        for (const locale of localesToCheck) {
                            const msgPath = join(extPath, '_locales', locale, 'messages.json');
                            if (existsSync(msgPath)) {
                                const msgs = JSON.parse(readFileSync(msgPath, 'utf-8'));
                                if (msgs[msgKey] && msgs[msgKey].message) {
                                    name = msgs[msgKey].message;
                                    break;
                                }
                            }
                        }
                    } catch { }
                }

                // Extract icon
                let iconPath = '';
                if (manifest.icons) {
                    const iconFile = manifest.icons['128'] || manifest.icons['48'] || manifest.icons['16'] || Object.values(manifest.icons)[0];
                    if (iconFile) {
                        const fullIconPath = join(extPath, iconFile);
                        if (existsSync(fullIconPath)) {
                            try {
                                const iconBuf = readFileSync(fullIconPath);
                                const ext = fullIconPath.split('.').pop()?.toLowerCase() || 'png';
                                const mimeType = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
                                iconPath = `data:${mimeType};base64,${iconBuf.toString('base64')}`;
                            } catch (e) {
                                log(`Failed to read icon at ${fullIconPath}: ${e}`);
                            }
                        }
                    }
                }

                // Extract install/update time
                let installTime = '';
                try {
                    const stats = require('fs').statSync(manifestPath);
                    const date = new Date(stats.mtime);
                    const pad = (n: number) => n.toString().padStart(2, '0');
                    installTime = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
                } catch { }

                return { id, name, version, path: extPath, icon: iconPath, installTime };
            } catch (e) {
                log(`Error reading manifest at ${extPath}: ${e}`);
                return null;
            }
        };

        log(`Scanning profile: ${profileRoot}`);

        // 1. Read Preferences (Source of Truth)
        const prefFiles = ['Preferences', 'Secure Preferences'];

        for (const pFile of prefFiles) {
            const prefPath = join(defDir, pFile);
            if (existsSync(prefPath)) {
                try {
                    const prefContent = readFileSync(prefPath, 'utf-8');
                    const pref = JSON.parse(prefContent);
                    const settings = pref.extensions?.settings || {};
                    log(`[${pFile}] Found ${Object.keys(settings).length} entries in extensions.settings`);

                    for (const [id, data] of Object.entries(settings)) {
                        if (id === 'theme') continue;
                        const anyData = data as any;
                        let extPath = anyData.path;

                        if (extPath) {
                            let finalPath = '';
                            if (isAbsolute(extPath)) {
                                if (existsSync(extPath)) finalPath = extPath;
                            } else {
                                const try1 = join(defDir, extPath);
                                const userDataDir = join(profileRoot, '..');
                                const try2 = join(userDataDir, extPath);
                                const try3 = join(profileRoot, extPath);

                                if (existsSync(try1)) finalPath = try1;
                                else if (existsSync(try2)) finalPath = try2;
                                else if (existsSync(try3)) finalPath = try3;
                            }

                            if (finalPath) {
                                // Try direct path first
                                let info: ProfileExtensionInfo | null = readExtensionInfo(finalPath, id, anyData.name);

                                // If not found, try subdirectories (versioned)
                                if (!info) {
                                    try {
                                        const subEntries = readdirSync(finalPath, { withFileTypes: true });
                                        const versions = subEntries
                                            .filter(d => d.isDirectory())
                                            .map(d => d.name)
                                            .sort()
                                            .reverse();
                                        if (versions.length > 0) {
                                            const vPath = join(finalPath, versions[0]);
                                            info = readExtensionInfo(vPath, id, anyData.name);
                                        }
                                    } catch { }
                                }

                                if (info) {
                                    const manifestKey = anyData?.manifest?.key;
                                    if (manifestKey) info.keyFromPref = manifestKey;
                                    results.push(info);
                                    seenIds.add(id);
                                    log(`[${pFile}] Added extension: ${info.name} (${info.version})`);
                                } else {
                                    log(`[${pFile}] Manifest not found for ${id} at ${finalPath}`);
                                }
                            }
                        }
                    }
                } catch (e) {
                    log(`[${pFile}] Error reading: ${e}`);
                }
            }
        }

        // 2. Scan Extensions Directory (Fallback)
        const extDir = join(defDir, 'Extensions');
        if (existsSync(extDir)) {
            try {
                const entries = readdirSync(extDir, { withFileTypes: true });
                for (const entry of entries) {
                    if (!entry.isDirectory()) continue;
                    const id = entry.name;
                    if (seenIds.has(id)) continue;

                    const verDir = join(extDir, id);
                    try {
                        const subEntries = readdirSync(verDir, { withFileTypes: true });
                        const versions = subEntries
                            .filter(d => d.isDirectory())
                            .map(d => d.name)
                            .sort()
                            .reverse();

                        let info: ProfileExtensionInfo | null = null;
                        if (versions.length > 0) {
                            const vPath = join(verDir, versions[0]);
                            info = readExtensionInfo(vPath, id, id);
                        } else {
                            // Try direct
                            info = readExtensionInfo(verDir, id, id);
                        }

                        if (info) {
                            results.push(info);
                            seenIds.add(id);
                            log(`[Fallback] Added extension: ${info.name} (${info.version})`);
                        }
                    } catch { }
                }
            } catch { }
        }
        return results;
    }
}

// ... findExtensionsInProfile ...

function copyDirectoryContents(source: string, target: string) {
    if (!existsSync(target)) mkdirSync(target, { recursive: true });

    if (statSync(source).isDirectory()) {
        const files = readdirSync(source);
        files.forEach((file) => {
            const curSource = join(source, file);
            const curTarget = join(target, file);
            if (statSync(curSource).isDirectory()) {
                copyDirectoryContents(curSource, curTarget);
            } else {
                copyFileSync(curSource, curTarget);
            }
        });
    }
}

function safeReadJson(filePath: string): any {
    if (!existsSync(filePath)) return {};
    try {
        const content = readFileSync(filePath, 'utf-8');
        return JSON.parse(content);
    } catch {
        return {};
    }
}

function copySelectedExtensions(params: {
    extensions: ProfileExtensionInfo[];
    targetDefaultDir: string;
    log: (msg: string) => void;
}) {
    const { extensions, targetDefaultDir, log } = params;
    const targetPaths: Record<string, string> = {};
    const failed: string[] = [];
    const dstBase = join(targetDefaultDir, 'Extensions');
    mkdirSync(dstBase, { recursive: true });

    for (const ext of extensions) {
        // Change: Create specific version folder, e.g. Extensions/{id}/{version}
        const dstIdDir = join(dstBase, ext.id);
        const dstVerDir = join(dstIdDir, ext.version);

        targetPaths[ext.id] = dstVerDir;

        if (!ext.path || !existsSync(ext.path)) {
            log(`Extension path not found for ${ext.id}: ${ext.path}`);
            failed.push(ext.id);
            continue;
        }
        try {
            // Clean up potentially conflicting ID directory if it exists and isn't a parent of what we want
            // Actually, best to clean the ID dir to ensure no conflicting versions
            if (existsSync(dstIdDir)) rmSync(dstIdDir, { recursive: true, force: true });

            mkdirSync(dstVerDir, { recursive: true });
            copyDirectoryContents(ext.path, dstVerDir);

            const manifestPath = join(dstVerDir, 'manifest.json');
            if (!existsSync(manifestPath)) {
                log(`Manifest missing for ${ext.id} at ${manifestPath}`);
                failed.push(ext.id);
                continue;
            }

            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
                if (!manifest.key && ext.keyFromPref) {
                    manifest.key = ext.keyFromPref;
                    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
                    log(`Injected manifest key from Secure Preferences for ${ext.id}`);
                } else if (!manifest.key) {
                    // Generate a stable key for this extension
                    const crypto = require('crypto');
                    const seed = `extension-key-${ext.id}`;
                    const hash = crypto.createHash('sha256').update(seed).digest();
                    const stableKey = hash.toString('base64').substring(0, 128);
                    manifest.key = `MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA${stableKey}`;
                    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
                    log(`Generated stable manifest key for ${ext.id}`);
                }
            } catch (e) {
                log(`Failed to update manifest for ${ext.id}: ${e}`);
                failed.push(ext.id);
                continue;
            }

            log(`Copied extension files for ${ext.id} -> ${dstVerDir}`);
        } catch (e) {
            log(`Failed to copy extension ${ext.id}: ${e}`);
            failed.push(ext.id);
        }
    }
    return { targetPaths, failed };
}

/**
 * Read extension settings from source Secure Preferences
 */
function readExtensionSettingsFromSecurePrefs(
    sourceSecurePrefPath: string,
    extensionIds: string[],
    log: (msg: string) => void
): Record<string, any> {
    const settings: Record<string, any> = {};

    if (!existsSync(sourceSecurePrefPath)) {
        log(`Source Secure Preferences not found: ${sourceSecurePrefPath}`);
        return settings;
    }

    try {
        const sourceJson = JSON.parse(readFileSync(sourceSecurePrefPath, 'utf-8'));
        const sourceSettings = sourceJson.extensions?.settings || {};

        for (const extId of extensionIds) {
            if (sourceSettings[extId]) {
                settings[extId] = sourceSettings[extId];
                log(`Read settings for ${extId} from Secure Preferences`);
            } else {
                log(`No settings for ${extId} in Secure Preferences`);
            }
        }
    } catch (e) {
        log(`Error reading Secure Preferences: ${e}`);
    }

    return settings;
}

/**
 * Apply extension settings to target Secure Preferences
 */
function applyExtensionSettingsToSecurePrefs(params: {
    dstSecurePrefPath: string;
    sourceSettings: Record<string, any>;
    targetPaths: Record<string, string>;
    log: (msg: string) => void;
}) {
    const { dstSecurePrefPath, sourceSettings, targetPaths, log } = params;

    if (Object.keys(sourceSettings).length === 0) {
        log('No source settings to apply');
        return;
    }

    const dstJson = safeReadJson(dstSecurePrefPath);

    dstJson.extensions = dstJson.extensions || {};
    dstJson.extensions.settings = dstJson.extensions.settings || {};

    let modified = false;
    for (const [extId, sourceSetting] of Object.entries(sourceSettings)) {
        const targetPath = targetPaths[extId];
        if (!targetPath) {
            log(`No target path for ${extId}`);
            continue;
        }

        // Clone the source settings and update the path
        // Clone the source settings and update the path
        const cloned: any = JSON.parse(JSON.stringify(sourceSetting));

        // Determine location based on source or default to 1 (Internal) if not specified
        // But for local installs we explicitly set it to 4 in caller.
        const srcLocation = sourceSetting.location !== undefined ? sourceSetting.location : 1;

        // If location is 1 (Internal/WebStore), path should be relative version dir name
        if (srcLocation === 1) {
            cloned.location = 1;
            cloned.path = basename(targetPath); // e.g., "1.0.1"
            // Preserve from_webstore if possible, or default to true for location 1
            cloned.from_webstore = sourceSetting.from_webstore !== undefined ? sourceSetting.from_webstore : true;
        } else {
            // Location 4 (Unpacked) or others
            cloned.location = 4;
            cloned.path = targetPath; // Absolute path
            cloned.from_webstore = false;
        }

        // Update install time to current time
        cloned.install_time = `${Date.now()}`;

        // Always re-enable
        cloned.state = 1;
        cloned.active_bit = true;
        cloned.disable_reasons = [];

        // Ensure these fields are set correctly if not present
        if (cloned.was_installed_by_default === undefined) cloned.was_installed_by_default = false;
        if (cloned.was_installed_by_oem === undefined) cloned.was_installed_by_oem = false;

        dstJson.extensions.settings[extId] = cloned;
        modified = true;
        log(`Applied settings for ${extId} to Secure Preferences`);
    }

    if (modified) {
        // CRITICAL: Remove protection and super_mac before writing
        // Chrome uses HMAC signatures - if we modify the file without updating the signature,
        // Chrome will detect tampering and roll back ALL our changes on next launch
        if (dstJson.protection) {
            delete dstJson.protection;
            log('Removed protection field from Secure Preferences before writing');
        }
        if (dstJson.super_mac) {
            delete dstJson.super_mac;
            log('Removed super_mac field from Secure Preferences before writing');
        }

        // CRITICAL: Delete Local State file
        // The Local State file contains the seeds used to generate the HMACs in Secure Preferences.
        // If we modify Secure Preferences without updating Local State (which we can't do easily),
        // Chrome will detect the mismatch and reset Secure Preferences.
        // Deleting Local State forces Chrome to generate new seeds and re-sign everything on next launch.
        const profileRoot = dirname(dstSecurePrefPath); // .../Default
        const userDataDir = dirname(profileRoot); // .../Profile_Name
        const localStatePath = join(userDataDir, 'Local State');

        if (existsSync(localStatePath)) {
            try {
                unlinkSync(localStatePath);
                log(`Deleted Local State file at ${localStatePath} to force re-signing`);
            } catch (e) {
                log(`Failed to delete Local State: ${e}`);
            }
        }

        mkdirSync(dirname(dstSecurePrefPath), { recursive: true });
        writeFileSync(dstSecurePrefPath, JSON.stringify(dstJson, null, 2));
        log(`Written ${Object.keys(sourceSettings).length} extensions to Secure Preferences`);
    }
}

function ensureDeveloperMode(prefPath: string, log: (msg: string) => void) {
    if (!existsSync(prefPath)) return;
    try {
        const json = safeReadJson(prefPath);
        json.extensions = json.extensions || {};
        json.extensions.ui = json.extensions.ui || {};
        if (json.extensions.ui.developer_mode !== true) {
            json.extensions.ui.developer_mode = true;
            writeFileSync(prefPath, JSON.stringify(json, null, 2));
            log(`Enabled developer_mode in ${basename(prefPath)}`);
        }
    } catch (e) {
        log(`Failed to enable developer_mode in ${prefPath}: ${e}`);
    }
}

function stripProtection(prefPath: string, log: (msg: string) => void) {
    if (!existsSync(prefPath)) return;
    try {
        const json = JSON.parse(readFileSync(prefPath, 'utf-8'));
        if (json.protection) {
            delete json.protection;
            if (json.super_mac) delete json.super_mac;
            writeFileSync(prefPath, JSON.stringify(json, null, 2));
            log(`Removed protection from ${basename(prefPath)}`);
        }
    } catch (e) {
        log(`Failed to strip protection for ${prefPath}: ${e}`);
    }
}

function detectRunningBrowsers(): string[] {
    // 仅检测 Chrome 主进程，避免 Helper/WebView 误报
    const candidates = [
        'google chrome',
        'chrome',
        'chrome.exe',
    ];

    try {
        const cmd = process.platform === 'win32'
            ? 'tasklist'
            : 'ps -A -o comm';
        const output = execSync(cmd, { encoding: 'utf-8' });
        const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

        const running = new Set<string>();
        for (const line of lines) {
            const name = basename(line).toLowerCase(); // use basename to avoid matching WebView frameworks

            for (const cand of candidates) {
                if (name === cand) {
                    running.add(cand);
                    break;
                }
                if (name.startsWith(`${cand} `) || name.startsWith(`${cand}(`)) {
                    running.add(cand);
                    break;
                }
            }
        }
        return Array.from(running);
    } catch {
        return [];
    }
}

const LOCAL_EXTENSION_META_FILE = '.hedra-extension-meta.json';
const EXTENSION_ID_ALPHABET = 'abcdefghijklmnop';

function getLocalExtensionsRoot(): string {
    try {
        const settings = lowDb.get('settings').value();
        if (settings?.extensionsPath && existsSync(settings.extensionsPath)) {
            return settings.extensionsPath;
        }
    } catch { }
    return join(app.getPath('userData'), 'extensions');
}

function getLocalExtensionMetaPath(): string {
    return join(getLocalExtensionsRoot(), LOCAL_EXTENSION_META_FILE);
}

function readExtensionMetaStore(): ExtensionMetaStore {
    try {
        const metaPath = getLocalExtensionMetaPath();
        if (!existsSync(metaPath)) return {};
        const raw = readFileSync(metaPath, 'utf-8');
        const json = JSON.parse(raw || '{}');
        return typeof json === 'object' && json ? json : {};
    } catch {
        return {};
    }
}

function writeExtensionMetaStore(meta: ExtensionMetaStore) {
    try {
        const metaPath = getLocalExtensionMetaPath();
        mkdirSync(dirname(metaPath), { recursive: true });
        writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    } catch { }
}

function sanitizeManifestKey(key: string) {
    return key.replace(/\s+/g, '');
}

function generateManifestKey() {
    const { publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 1024,
        publicExponent: 0x10001,
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return Buffer.from(publicKey).toString('base64');
}

function computeExtensionIdFromKey(manifestKey: string) {
    try {
        const cleanKey = sanitizeManifestKey(manifestKey || '');
        const hash = createHash('sha256').update(Buffer.from(cleanKey, 'base64')).digest();
        let id = '';
        for (let i = 0; i < hash.length && id.length < 32; i++) {
            const byte = hash[i];
            id += EXTENSION_ID_ALPHABET[(byte >> 4) & 0xf];
            id += EXTENSION_ID_ALPHABET[byte & 0xf];
        }
        return id || cleanKey.slice(0, 32).padEnd(32, 'a');
    } catch {
        const fallback = createHash('sha256').update(manifestKey || Date.now().toString()).digest('hex').slice(0, 32);
        return fallback.split('').map((ch) => EXTENSION_ID_ALPHABET[parseInt(ch, 16)]).join('');
    }
}

function ensureManifestKeyForFolder(folderName: string, manifestKey?: string) {
    if (manifestKey) {
        return {
            manifestKey: sanitizeManifestKey(manifestKey),
            manifestKeySource: 'manifest' as const,
        };
    }
    const store = readExtensionMetaStore();
    if (store[folderName]?.key) {
        return {
            manifestKey: store[folderName].key,
            manifestKeySource: 'stored' as const,
        };
    }
    const generated = generateManifestKey();
    store[folderName] = { key: generated };
    writeExtensionMetaStore(store);
    return {
        manifestKey: generated,
        manifestKeySource: 'generated' as const,
    };
}

function resolveLocalizedName(manifest: any, fallback: string, extPath: string) {
    let name = manifest?.name || fallback;
    if (typeof name === 'string' && name.startsWith('__MSG_') && name.endsWith('__')) {
        const msgKey = name.slice(6, -2);
        const defaultLocale = manifest?.default_locale;
        const locales: string[] = [];
        if (defaultLocale) locales.push(defaultLocale);
        locales.push('en', 'en_US', 'zh_CN', 'zh');

        for (const locale of locales) {
            try {
                const msgPath = join(extPath, '_locales', locale, 'messages.json');
                if (!existsSync(msgPath)) continue;
                const msgs = JSON.parse(readFileSync(msgPath, 'utf-8'));
                if (msgs?.[msgKey]?.message) {
                    name = msgs[msgKey].message;
                    break;
                }
            } catch { }
        }
    }
    return String(name || fallback);
}

function resolveExtensionIcon(manifest: any, extPath: string) {
    try {
        const icons = manifest?.icons;
        if (!icons) return '';
        const order = ['128', '96', '64', '48', '32', '24', '16'];
        let iconFile: string | undefined;
        for (const size of order) {
            if (icons[size]) {
                iconFile = icons[size];
                break;
            }
        }
        if (!iconFile) {
            const values = Object.values(icons);
            iconFile = typeof values[0] === 'string' ? (values[0] as string) : undefined;
        }
        if (!iconFile) return '';

        const fullIconPath = join(extPath, iconFile);
        if (!existsSync(fullIconPath)) return '';
        const buf = readFileSync(fullIconPath);
        const ext = fullIconPath.split('.').pop()?.toLowerCase() || 'png';
        const mimeType = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
        return `data:${mimeType};base64,${buf.toString('base64')}`;
    } catch {
        return '';
    }
}

function readLocalExtensionInfo(folderName: string): LocalExtensionInfo | null {
    try {
        if (folderName.startsWith('.')) return null;
        const root = getLocalExtensionsRoot();
        const extPath = join(root, folderName);
        const manifestPath = join(extPath, 'manifest.json');
        if (!existsSync(manifestPath)) return null;

        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const { manifestKey, manifestKeySource } = ensureManifestKeyForFolder(folderName, manifest.key);
        const id = computeExtensionIdFromKey(manifestKey);

        const info: LocalExtensionInfo = {
            id,
            name: resolveLocalizedName(manifest, folderName, extPath),
            version: manifest.version || '0.0.0',
            path: extPath,
            icon: resolveExtensionIcon(manifest, extPath),
            installTime: '',
            folderName,
            manifest,
            manifestKey,
            manifestKeySource,
            keyFromPref: manifestKey,
        };
        return info;
    } catch (err) {
        console.error(`Failed to read local extension ${folderName}:`, err);
        return null;
    }
}

function listLocalExtensionsFromDisk(): LocalExtensionInfo[] {
    const root = getLocalExtensionsRoot();
    if (!existsSync(root)) return [];
    try {
        const entries = readdirSync(root, { withFileTypes: true });
        const infos: LocalExtensionInfo[] = [];
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const info = readLocalExtensionInfo(entry.name);
            if (info) infos.push(info);
        }
        infos.sort((a, b) => a.name.localeCompare(b.name));
        return infos;
    } catch {
        return [];
    }
}

function loadLocalExtensionsByFolders(folders: string[]): LocalExtensionInfo[] {
    const unique = Array.from(new Set(folders));
    const results: LocalExtensionInfo[] = [];
    for (const folder of unique) {
        const info = readLocalExtensionInfo(folder);
        if (info) results.push(info);
    }
    return results;
}

function buildLocalExtensionSettings(entries: LocalExtensionInfo[]): Record<string, any> {
    const settings: Record<string, any> = {};

    const buildPermissionSet = (manifest: any) => {
        const perms = Array.isArray(manifest?.permissions) ? manifest.permissions.filter((p: any) => typeof p === 'string') : [];
        const hosts = Array.isArray(manifest?.host_permissions) ? manifest.host_permissions.filter((p: any) => typeof p === 'string') : [];
        const explicitHosts = [
            ...hosts,
            ...perms.filter((p: string) => typeof p === 'string' && p.includes('://')),
        ];
        return {
            api: perms.filter((p: string) => typeof p === 'string' && !p.includes('://')),
            explicit_host: explicitHosts,
            scriptable_host: [],
            manifest_permissions: [],
        };
    };

    entries.forEach((entry) => {
        const manifest = JSON.parse(JSON.stringify(entry.manifest || {}));
        if (!manifest.key) manifest.key = entry.manifestKey;

        settings[entry.id] = {
            manifest,
            path: entry.path,
            install_time: `${Date.now()}`,
            location: 4,
            state: 1,
            active_bit: true,
            from_webstore: false,
            was_installed_by_default: false,
            was_installed_by_oem: false,
            disable_reasons: [],
            converted_from_user_script: false,
            allow_file_access: !!manifest?.optional_allow_file_access,
            granted_permissions: buildPermissionSet(manifest),
            granted_policy_permissions: {
                api: [],
                explicit_host: [],
                scriptable_host: [],
                manifest_permissions: [],
            },
        };
    });

    return settings;
}
