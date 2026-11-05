import React, { useEffect, useState, useCallback } from 'react';
import { Modal, List, Checkbox, Button, Space, Tag, Alert, Typography, Empty, App, Tabs, Select, Progress } from 'antd';
import { ReloadOutlined, FolderOpenOutlined, CheckCircleOutlined, InboxOutlined } from '@ant-design/icons';
import { IPC } from '@renderer/IPC';

const { Text } = Typography;

type LocalExtension = {
    id: string;
    name: string;
    version: string;
    path: string;
    folder: string;
    icon?: string;
    manifestKeySource: 'manifest' | 'stored' | 'generated';
};

interface BatchExtensionInstallModalProps {
    visible: boolean;
    onCancel: () => void;
    targetIds?: number[];
    allAccounts?: any[];
}

export default function BatchExtensionInstallModal({ visible, onCancel, allAccounts = [] }: BatchExtensionInstallModalProps) {
    const { message } = App.useApp();
    const [extensions, setExtensions] = useState<LocalExtension[]>([]);
    const [selectedFolders, setSelectedFolders] = useState<string[]>([]);
    const [loading, setLoading] = useState(false);
    const [installing, setInstalling] = useState(false);
    const [results, setResults] = useState<{ email: string; success: boolean; error?: string }[]>([]);

    // 拖拽安装相关状态
    const [draggedPaths, setDraggedPaths] = useState<string[]>([]);
    const [selectedTargetAccounts, setSelectedTargetAccounts] = useState<string[]>([]);
    const [installProgress, setInstallProgress] = useState({ current: 0, total: 0 });

    const loadExtensions = async () => {
        setLoading(true);
        try {
            const list = await IPC.send('getLocalExtensions');
            const normalized = Array.isArray(list) ? list : [];
            setExtensions(normalized);
            setSelectedFolders(normalized.map((ext) => ext.folder));
        } catch (error) {
            console.error(error);
            message.error('加载插件列表失败');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (visible) {
            setResults([]);
            setDraggedPaths([]);
            setInstallProgress({ current: 0, total: 0 });
            loadExtensions();
        } else {
            setExtensions([]);
            setSelectedFolders([]);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible]);

    const handleToggle = (folder: string, checked: boolean) => {
        setSelectedFolders((prev) => {
            if (checked) {
                if (prev.includes(folder)) return prev;
                return [...prev, folder];
            }
            return prev.filter((f) => f !== folder);
        });
    };

    const handleSelectAll = () => setSelectedFolders(extensions.map((ext) => ext.folder));
    const handleInvertSelect = () => {
        const current = new Set(selectedFolders);
        setSelectedFolders(extensions.filter((ext) => !current.has(ext.folder)).map((ext) => ext.folder));
    };
    const handleClear = () => setSelectedFolders([]);

    const handleOpenFolder = async () => {
        try {
            await IPC.send('openExtensionFolder');
        } catch (error) {
            console.error(error);
            message.error('无法打开插件文件夹');
        }
    };

    const handleVerify = async () => {
        if (!selectedFolders.length) {
            return message.warning('请先选择至少一个插件');
        }
        setInstalling(true);
        try {
            const res = await IPC.send('installLocalExtensions', {
                extensionFolders: selectedFolders,
            });
            const normalized = Array.isArray(res) ? res : [];
            setResults(normalized);
            const successCount = normalized.filter((item) => item.success).length;
            if (normalized.length) {
                if (successCount === normalized.length) {
                    message.success(`${successCount} 个插件验证通过，将在下次启动浏览器时自动加载`);
                } else if (successCount > 0) {
                    message.warning(`${successCount}/${normalized.length} 个插件验证通过`);
                } else {
                    message.error('插件验证失败，请检查 manifest.json');
                }
            }
        } catch (error: any) {
            console.error(error);
            message.error(error?.message || '验证失败');
        } finally {
            setInstalling(false);
        }
    };

    // 处理拖拽文件
    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();

        const items = e.dataTransfer.items;
        const paths: string[] = [];

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file && (file as any).path) {
                    paths.push((file as any).path);
                }
            }
        }

        if (paths.length > 0) {
            setDraggedPaths(prev => [...prev, ...paths.filter(p => !prev.includes(p))]);
            message.success(`已添加 ${paths.length} 个插件路径`);
        }
    }, [message]);

    // 拖拽安装到选定账号
    const handleInstallDragged = async () => {
        if (draggedPaths.length === 0) {
            return message.warning('请先拖拽插件文件夹到此处');
        }
        if (selectedTargetAccounts.length === 0) {
            return message.warning('请选择至少一个目标账号');
        }

        setInstalling(true);
        setInstallProgress({ current: 0, total: selectedTargetAccounts.length });
        const installResults: { email: string; success: boolean; error?: string }[] = [];

        try {
            for (let i = 0; i < selectedTargetAccounts.length; i++) {
                const email = selectedTargetAccounts[i];
                setInstallProgress({ current: i + 1, total: selectedTargetAccounts.length });

                try {
                    await IPC.send('installExtensionFromPath', {
                        extensionPaths: draggedPaths,
                        targetEmail: email,
                    });
                    installResults.push({ email, success: true });
                } catch (e: any) {
                    installResults.push({ email, success: false, error: e.message });
                }
            }

            setResults(installResults);
            const successCount = installResults.filter(r => r.success).length;
            message.success(`安装完成: ${successCount}/${selectedTargetAccounts.length} 个账号成功`);
        } catch (error: any) {
            message.error(error?.message || '安装失败');
        } finally {
            setInstalling(false);
        }
    };

    const manifestSourceLabel = (source: LocalExtension['manifestKeySource']) => {
        if (source === 'manifest') return '自带密钥';
        if (source === 'stored') return '缓存密钥';
        return '自动生成';
    };

    const accountOptions = allAccounts.map((acc: any) => ({
        label: acc.email,
        value: acc.email,
    }));

    const tabItems = [
        {
            key: 'shared',
            label: '共享插件（推荐）',
            children: (
                <>
                    <Alert
                        type="success"
                        showIcon
                        icon={<CheckCircleOutlined />}
                        message="插件自动加载机制"
                        description={
                            <div>
                                <p style={{ margin: '4px 0' }}>
                                    <strong>工作原理：</strong>将插件放入"扩展插件文件夹"后，<strong>所有账号</strong>启动浏览器时会自动通过 CDP 协议加载这些插件。
                                </p>
                                <p style={{ margin: '4px 0', color: '#52c41a' }}>
                                    <strong>优势：</strong>100% 可靠，完全绕过 Chrome 的签名验证机制。
                                </p>
                                <p style={{ margin: '4px 0', color: '#fa8c16' }}>
                                    <strong>注意：</strong>插件设置不会自动复制，每个账号需要单独配置插件设置。
                                </p>
                            </div>
                        }
                        style={{ marginBottom: 16 }}
                    />

                    <Space style={{ marginBottom: 12 }} wrap>
                        <Button icon={<FolderOpenOutlined />} onClick={handleOpenFolder}>
                            打开扩展插件文件夹
                        </Button>
                        <Button icon={<ReloadOutlined />} onClick={loadExtensions} loading={loading}>
                            刷新列表
                        </Button>
                        <Text type="secondary">
                            已检测到 {extensions.length} 个插件
                        </Text>
                    </Space>

                    {extensions.length > 0 && (
                        <Space style={{ marginBottom: 8 }}>
                            <Button size="small" onClick={handleSelectAll}>全选</Button>
                            <Button size="small" onClick={handleInvertSelect}>反选</Button>
                            <Button size="small" onClick={handleClear}>取消全选</Button>
                        </Space>
                    )}

                    {extensions.length === 0 && !loading && (
                        <Empty description="未找到插件，请将解压后的插件放入扩展插件文件夹后刷新" />
                    )}

                    <List
                        size="small"
                        bordered
                        dataSource={extensions}
                        loading={loading}
                        renderItem={(item) => (
                            <List.Item key={item.folder} style={{ padding: '10px 12px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', width: '100%' }}>
                                    <Checkbox
                                        checked={selectedFolders.includes(item.folder)}
                                        onChange={(e) => handleToggle(item.folder, e.target.checked)}
                                        style={{ marginRight: 12 }}
                                    />
                                    {item.icon ? (
                                        <img src={item.icon} alt="" style={{ width: 28, height: 28, marginRight: 12, objectFit: 'contain' }} />
                                    ) : (
                                        <div style={{ width: 28, height: 28, marginRight: 12, borderRadius: 4, background: '#eee' }} />
                                    )}
                                    <div style={{ flex: 1 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                            <span style={{ fontWeight: 600 }}>{item.name}</span>
                                            <Tag color="blue">{item.version}</Tag>
                                            <Tag>{item.folder}</Tag>
                                            <Tag color="purple">{manifestSourceLabel(item.manifestKeySource)}</Tag>
                                        </div>
                                        <div style={{ fontSize: 12, color: '#666', marginTop: 2 }}>
                                            <Text type="secondary">ID: {item.id}</Text>
                                        </div>
                                    </div>
                                </div>
                            </List.Item>
                        )}
                        style={{ maxHeight: 280, overflow: 'auto' }}
                    />

                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
                        <Button
                            type="primary"
                            disabled={!selectedFolders.length}
                            loading={installing}
                            onClick={handleVerify}
                        >
                            验证并确认
                        </Button>
                    </div>
                </>
            ),
        },
        {
            key: 'drag',
            label: '拖拽安装',
            children: (
                <>
                    <Alert
                        type="info"
                        showIcon
                        icon={<InboxOutlined />}
                        message="拖拽插件文件夹"
                        description={
                            <div>
                                <p style={{ margin: '4px 0' }}>
                                    直接将插件文件夹拖拽到下方区域，选择目标账号后安装。
                                </p>
                                <p style={{ margin: '4px 0', color: '#fa8c16' }}>
                                    <strong>注意：</strong>由于 Chrome 的签名验证限制，安装后需要手动启动浏览器才能加载插件。
                                </p>
                            </div>
                        }
                        style={{ marginBottom: 16 }}
                    />

                    <div
                        onDrop={handleDrop}
                        onDragOver={(e) => e.preventDefault()}
                        style={{
                            border: '2px dashed #d9d9d9',
                            borderRadius: 8,
                            padding: 24,
                            textAlign: 'center',
                            background: draggedPaths.length > 0 ? '#f6ffed' : '#fafafa',
                            marginBottom: 16,
                            minHeight: 120,
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'center',
                            alignItems: 'center',
                            cursor: 'pointer',
                        }}
                    >
                        <InboxOutlined style={{ fontSize: 48, color: '#1890ff', marginBottom: 8 }} />
                        {draggedPaths.length === 0 ? (
                            <Text>拖拽插件文件夹到此处</Text>
                        ) : (
                            <div>
                                <Text strong style={{ color: '#52c41a' }}>
                                    已添加 {draggedPaths.length} 个插件
                                </Text>
                                <div style={{ marginTop: 8, maxWidth: 500 }}>
                                    {draggedPaths.map((p, i) => (
                                        <Tag
                                            key={i}
                                            closable
                                            onClose={() => setDraggedPaths(prev => prev.filter((_, idx) => idx !== i))}
                                            style={{ marginBottom: 4 }}
                                        >
                                            {p.split('/').pop()}
                                        </Tag>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>

                    <div style={{ marginBottom: 16 }}>
                        <Text strong>目标账号：</Text>
                        <Select
                            mode="multiple"
                            placeholder="选择要安装到的账号"
                            style={{ width: '100%', marginTop: 8 }}
                            options={accountOptions}
                            value={selectedTargetAccounts}
                            onChange={setSelectedTargetAccounts}
                            maxTagCount={5}
                        />
                        <Space style={{ marginTop: 8 }}>
                            <Button size="small" onClick={() => setSelectedTargetAccounts(allAccounts.map((a: any) => a.email))}>
                                全选
                            </Button>
                            <Button size="small" onClick={() => setSelectedTargetAccounts([])}>
                                清空
                            </Button>
                        </Space>
                    </div>

                    {installProgress.total > 0 && (
                        <Progress
                            percent={Math.round((installProgress.current / installProgress.total) * 100)}
                            status={installing ? 'active' : 'success'}
                            style={{ marginBottom: 16 }}
                        />
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <Button
                            type="primary"
                            icon={<InboxOutlined />}
                            disabled={draggedPaths.length === 0 || selectedTargetAccounts.length === 0}
                            loading={installing}
                            onClick={handleInstallDragged}
                        >
                            安装到选定账号
                        </Button>
                    </div>
                </>
            ),
        },
    ];

    return (
        <Modal
            title="浏览器插件管理"
            open={visible}
            onCancel={onCancel}
            footer={null}
            width={780}
            destroyOnHidden
        >
            <Tabs items={tabItems} />

            {results.length > 0 && (
                <div style={{ marginTop: 16 }}>
                    <Alert
                        type={results.every(r => r.success) ? 'success' : 'warning'}
                        showIcon
                        message={`完成：${results.filter(r => r.success).length}/${results.length} 成功`}
                        style={{ marginBottom: 8 }}
                    />
                    <List
                        size="small"
                        dataSource={results}
                        renderItem={(item) => (
                            <List.Item>
                                <span style={{ color: item.success ? '#389e0d' : '#cf1322' }}>
                                    {item.email}: {item.success ? '✓ 成功' : `✗ ${item.error || '未知错误'}`}
                                </span>
                            </List.Item>
                        )}
                        style={{ maxHeight: 150, overflow: 'auto', border: '1px solid #f0f0f0' }}
                    />
                </div>
            )}
        </Modal>
    );
}
