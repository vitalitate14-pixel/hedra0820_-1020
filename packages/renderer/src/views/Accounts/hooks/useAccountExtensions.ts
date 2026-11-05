/**
 * 账号插件数据管理 Hook
 * 批量获取并缓存所有账号的插件数据
 * 在打开软件/切换分组时自动刷新
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { IPC } from '@renderer/IPC';

interface ExtensionInfo {
    id: string;
    name: string;
    version: string;
    icon?: string;
    path?: string;
}

interface ExtensionData {
    extensions: ExtensionInfo[];
    lastUpdated: number;
}

// 全局缓存
const extensionDataCache: Record<string, ExtensionData> = {};
const CACHE_TTL = 5 * 60 * 1000; // 5分钟缓存

export function useAccountExtensions(emails: string[], selectedGroup: string) {
    const [extensionMap, setExtensionMap] = useState<Record<string, ExtensionInfo[]>>({});
    const [loading, setLoading] = useState<Record<string, boolean>>({});
    const [lastRefreshGroup, setLastRefreshGroup] = useState<string>('');
    const isInitialMount = useRef(true);
    const refreshingRef = useRef(false);

    // 批量获取插件数据
    const refreshExtensions = useCallback(async (emailList: string[], force = false) => {
        if (refreshingRef.current || emailList.length === 0) return;
        refreshingRef.current = true;

        const now = Date.now();
        const toFetch: string[] = [];
        const fromCache: Record<string, ExtensionInfo[]> = {};

        // 检查哪些需要获取，哪些可以用缓存
        for (const email of emailList) {
            const cached = extensionDataCache[email];
            if (!force && cached && (now - cached.lastUpdated < CACHE_TTL)) {
                fromCache[email] = cached.extensions;
            } else {
                toFetch.push(email);
            }
        }

        // 先用缓存更新
        if (Object.keys(fromCache).length > 0) {
            setExtensionMap(prev => ({ ...prev, ...fromCache }));
        }

        if (toFetch.length === 0) {
            refreshingRef.current = false;
            return;
        }

        // 设置 loading 状态
        setLoading(prev => {
            const next = { ...prev };
            toFetch.forEach(email => { next[email] = true; });
            return next;
        });

        // 并行获取，但限制并发数
        const BATCH_SIZE = 5;
        const results: Record<string, ExtensionInfo[]> = {};

        for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
            const batch = toFetch.slice(i, i + BATCH_SIZE);
            const promises = batch.map(async (email) => {
                try {
                    const exts = await IPC.send('getProfileExtensions', email);
                    return { email, extensions: exts || [] };
                } catch (e) {
                    console.error(`Failed to get extensions for ${email}:`, e);
                    return { email, extensions: [] };
                }
            });

            const batchResults = await Promise.all(promises);
            batchResults.forEach(({ email, extensions }) => {
                results[email] = extensions;
                extensionDataCache[email] = { extensions, lastUpdated: Date.now() };
            });

            // 每批完成后更新状态
            setExtensionMap(prev => ({ ...prev, ...results }));
            setLoading(prev => {
                const next = { ...prev };
                batch.forEach(email => { next[email] = false; });
                return next;
            });
        }

        refreshingRef.current = false;
    }, []);

    // 初始化和分组切换时刷新
    useEffect(() => {
        if (isInitialMount.current) {
            isInitialMount.current = false;
            // 首次加载，获取所有账号的插件
            refreshExtensions(emails, false);
            setLastRefreshGroup(selectedGroup);
        } else if (selectedGroup !== lastRefreshGroup) {
            // 分组切换，刷新当前分组的账号
            refreshExtensions(emails, false);
            setLastRefreshGroup(selectedGroup);
        }
    }, [emails, selectedGroup, refreshExtensions, lastRefreshGroup]);

    // 手动刷新方法
    const forceRefresh = useCallback(() => {
        refreshExtensions(emails, true);
    }, [emails, refreshExtensions]);

    // 获取单个账号的插件（优先从缓存）
    const getExtensions = useCallback((email: string): ExtensionInfo[] => {
        return extensionMap[email] || extensionDataCache[email]?.extensions || [];
    }, [extensionMap]);

    // 检查是否正在加载
    const isLoading = useCallback((email: string): boolean => {
        return loading[email] || false;
    }, [loading]);

    return {
        extensionMap,
        getExtensions,
        isLoading,
        forceRefresh,
        loading: Object.values(loading).some(Boolean),
    };
}

export default useAccountExtensions;
