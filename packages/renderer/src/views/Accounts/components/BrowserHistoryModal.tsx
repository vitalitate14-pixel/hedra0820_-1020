/**
 * 浏览历史弹窗组件
 * 在父组件层级管理，避免被列表刷新影响
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Modal, List, Spin } from 'antd';
import { IPC } from '@renderer/IPC';

interface HistoryEntry {
    id: number;
    url: string;
    title: string;
    visitCount: number;
    lastVisitTime: string;
}

interface BrowserHistoryModalProps {
    email: string | null;
    onClose: () => void;
}

export function BrowserHistoryModal({ email, onClose }: BrowserHistoryModalProps) {
    const [historyList, setHistoryList] = useState<HistoryEntry[]>([]);
    const [loading, setLoading] = useState(false);
    const [loadedEmail, setLoadedEmail] = useState<string | null>(null);
    const requestSeqRef = useRef(0);
    const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const loadHistory = useCallback(async (targetEmail: string) => {
        if (!targetEmail) return;
        const reqId = ++requestSeqRef.current;
        setLoading(true);
        try {
            const entries = await IPC.send('getBrowserHistory', {
                email: targetEmail,
                limit: 20
            });
            if (reqId !== requestSeqRef.current) return;
            setHistoryList(entries || []);
            setLoadedEmail(targetEmail);
        } catch (e) {
            if (reqId !== requestSeqRef.current) return;
            console.error('Failed to load history:', e);
            setHistoryList([]);
        } finally {
            if (reqId !== requestSeqRef.current) return;
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (email && email !== loadedEmail) {
            loadHistory(email);
        }
    }, [email, loadedEmail, loadHistory]);

    // 关闭时清空
    const handleClose = () => {
        // 让当前未完成请求失效，避免返回后覆盖新账号数据
        requestSeqRef.current += 1;
        onClose();
        if (clearTimerRef.current) {
            clearTimeout(clearTimerRef.current);
            clearTimerRef.current = null;
        }
        // 延迟清空数据，避免关闭动画时显示空白
        clearTimerRef.current = setTimeout(() => {
            setHistoryList([]);
            setLoadedEmail(null);
            clearTimerRef.current = null;
        }, 300);
    };

    useEffect(() => {
        return () => {
            requestSeqRef.current += 1;
            if (clearTimerRef.current) {
                clearTimeout(clearTimerRef.current);
                clearTimerRef.current = null;
            }
        };
    }, []);

    return (
        <Modal
            title={email ? `${email} 的浏览历史` : '浏览历史'}
            open={!!email}
            onCancel={handleClose}
            footer={null}
            width={550}
            destroyOnHidden={false}
        >
            {loading ? (
                <div style={{ textAlign: 'center', padding: 40 }}>
                    <Spin size="default" />
                    <div style={{ marginTop: 12, color: '#999' }}>加载历史记录...</div>
                </div>
            ) : historyList.length === 0 ? (
                <div style={{ color: '#999', padding: 40, textAlign: 'center' }}>
                    暂无浏览记录
                </div>
            ) : (
                <div style={{ maxHeight: 450, overflowY: 'auto' }}>
                    <List
                        size="small"
                        dataSource={historyList}
                        renderItem={(item) => (
                            <List.Item style={{ padding: '10px 0' }}>
                                <div style={{ width: '100%' }}>
                                    <div style={{
                                        fontSize: 13,
                                        fontWeight: 500,
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        marginBottom: 4,
                                    }}>
                                        {item.title || '(无标题)'}
                                    </div>
                                    <a
                                        href={item.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        style={{
                                            fontSize: 11,
                                            color: '#1890ff',
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap',
                                            display: 'block',
                                            marginBottom: 4,
                                        }}
                                    >
                                        {item.url}
                                    </a>
                                    <div style={{ fontSize: 11, color: '#999' }}>
                                        访问 {item.visitCount} 次 · {new Date(item.lastVisitTime).toLocaleString()}
                                    </div>
                                </div>
                            </List.Item>
                        )}
                    />
                </div>
            )}
        </Modal>
    );
}

export default BrowserHistoryModal;
