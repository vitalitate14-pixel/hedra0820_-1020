import React, { useState, useEffect } from 'react';
import { Modal, Form, Select, Checkbox, Button, Steps, List, Spin, Alert, Radio, Card, App } from 'antd';
import { IPC } from '@renderer/IPC';
import { FolderOpenOutlined } from '@ant-design/icons';

interface BatchReplicationModalProps {
    visible: boolean;
    onCancel: () => void;
    targetIds: number[];
    allAccounts: any[];
}

export default function BatchReplicationModal({ visible, onCancel, targetIds, allAccounts }: BatchReplicationModalProps) {
    const { message } = App.useApp();
    const [step, setStep] = useState(0);
    const [mode, setMode] = useState<'profile' | 'local'>('profile');

    // Profile Mode State
    const [sourceEmail, setSourceEmail] = useState<string>('');
    const [options, setOptions] = useState<{
        bookmarks: boolean;
        preferences: boolean;
        extensions: string[];
        extensionData: boolean;
        selectedBookmarkIds?: string[];
    }>({
        bookmarks: false,
        preferences: false,
        extensions: [] as string[],
        extensionData: false,
        selectedBookmarkIds: []
    });
    const [extensions, setExtensions] = useState<{ id: string; name: string; version: string; path: string; icon?: string; installTime?: string }[]>([]);
    const [bookmarks, setBookmarks] = useState<{ id: string; title: string; url: string; folder: string }[]>([]);
    const [loadingExt, setLoadingExt] = useState(false);
    const [loadingBookmarks, setLoadingBookmarks] = useState(false);
    const [bookmarksCount, setBookmarksCount] = useState<number>(-1);

    // Local Mode State
    const [localExtension, setLocalExtension] = useState<{ id: string; name: string; version: string; path: string; icon?: string } | null>(null);

    const [replicating, setReplicating] = useState(false);
    const [results, setResults] = useState<{ email: string; success: boolean; error?: string }[]>([]);

    // Reset state when visible changes
    useEffect(() => {
        if (visible) {
            setStep(0);
            setMode('profile');
            setSourceEmail('');
            setOptions({ bookmarks: false, preferences: false, extensions: [], extensionData: false, selectedBookmarkIds: [] });
            setExtensions([]);
            setBookmarks([]);
            setLocalExtension(null);
            setResults([]);
            setBookmarksCount(-1);
        }
    }, [visible]);

    const handleSourceChange = async (email: string) => {
        setSourceEmail(email);
        setExtensions([]);
        setBookmarks([]);
        setOptions(prev => ({ ...prev, extensions: [], selectedBookmarkIds: [] }));

        if (email) {
            setLoadingExt(true);
            setLoadingBookmarks(true);
            try {
                const [exts, bms] = await Promise.all([
                    IPC.send('getProfileExtensions', email),
                    IPC.send('getProfileBookmarks', email)
                ]);
                setExtensions(exts);
                setBookmarks(bms.bookmarks || []);
                setBookmarksCount(bms.count);

                // Default select all bookmarks and extensions
                setOptions(prev => ({
                    ...prev,
                    extensions: exts.map(e => e.id),
                    selectedBookmarkIds: (bms.bookmarks || []).map(b => b.id)
                }));
            } catch (e) {
                console.error(e);
                message.error('Failed to load profile data');
            } finally {
                setLoadingExt(false);
                setLoadingBookmarks(false);
            }
        }
    };

    const handleSelectLocalExtension = async () => {
        try {
            const ext = await IPC.send('selectLocalExtensionFolder');
            if (ext) {
                setLocalExtension(ext);
            }
        } catch (e: any) {
            message.error(e.message || 'Failed to select extension');
        }
    };

    const handleReplicate = async () => {
        setReplicating(true);
        try {
            const targetEmails = targetIds
                .map(id => allAccounts.find(a => a.id == id)?.email)
                .filter(Boolean) as string[];

            let res: any;
            if (mode === 'profile') {
                res = await IPC.send('replicateBrowserData', {
                    sourceEmail,
                    targetEmails,
                    options
                });
            } else {
                if (!localExtension) return;
                res = await IPC.send('batchInstallLocalExtension', {
                    sourcePath: localExtension.path,
                    targetEmails
                });
            }

            const normalizedResults = Array.isArray(res?.results)
                ? res.results
                : (Array.isArray(res) ? res : []);

            setResults(normalizedResults);
            if (!normalizedResults.length) {
                message.warning('未收到复制结果，请检查日志或重试');
            }
            setStep(2);
        } catch (e: any) {
            message.error(e.message || 'Error replicating data');
        } finally {
            setReplicating(false);
        }
    };

    const steps = [
        {
            title: '选择来源',
            content: (
                <div style={{ marginTop: 20 }}>
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 20 }}>
                        <img src="https://upload.wikimedia.org/wikipedia/commons/e/e1/Google_Chrome_icon_%28February_2022%29.svg" alt="Chrome" style={{ width: 24, height: 24, marginRight: 8 }} />
                        <h3 style={{ margin: 0 }}>Google Chrome 批量操作</h3>
                    </div>

                    <div style={{ marginBottom: 20 }}>
                        <Radio.Group value={mode} onChange={e => setMode(e.target.value)} buttonStyle="solid">
                            <Radio.Button value="profile">从已有账号复制</Radio.Button>
                            <Radio.Button value="local">安装本地插件</Radio.Button>
                        </Radio.Group>
                    </div>

                    {mode === 'profile' ? (
                        <>
                            <Form layout="inline" style={{ marginBottom: 20 }}>
                                <Form.Item label="请选择模板账号:" style={{ marginRight: 20, flex: 1 }}>
                                    <Select
                                        showSearch
                                        optionFilterProp="children"
                                        onChange={handleSourceChange}
                                        value={sourceEmail}
                                        placeholder="Select a user as template"
                                        style={{ width: '100%', minWidth: 200 }}
                                    >
                                        {allAccounts.map(acc => (
                                            <Select.Option key={acc.id} value={acc.email}>
                                                {acc.email}
                                            </Select.Option>
                                        ))}
                                    </Select>
                                </Form.Item>
                            </Form>

                            {sourceEmail && (
                                <div>
                                    <div style={{ marginBottom: 20 }}>
                                        <Checkbox
                                            checked={options.bookmarks}
                                            onChange={e => {
                                                if (e.target.checked) {
                                                    setOptions({ ...options, bookmarks: true, selectedBookmarkIds: bookmarks.map(b => b.id) });
                                                } else {
                                                    setOptions({ ...options, bookmarks: false, selectedBookmarkIds: [] });
                                                }
                                            }}
                                        >
                                            书签
                                        </Checkbox>
                                        <Checkbox
                                            checked={options.preferences}
                                            onChange={e => setOptions({ ...options, preferences: e.target.checked })}
                                        >
                                            偏好设置
                                        </Checkbox>
                                        <Checkbox
                                            checked={options.extensions.length > 0}
                                            onChange={e => {
                                                if (e.target.checked) {
                                                    setOptions({ ...options, extensions: extensions.map(ex => ex.id) });
                                                } else {
                                                    setOptions({ ...options, extensions: [] });
                                                }
                                            }}
                                        >
                                            插件
                                        </Checkbox>
                                        <Checkbox
                                            checked={options.extensionData}
                                            onChange={e => setOptions({ ...options, extensionData: e.target.checked })}
                                        >
                                            插件数据
                                        </Checkbox>
                                    </div>

                                    {/* Bookmarks List */}
                                    {options.bookmarks && (
                                        <div style={{ marginBottom: 20 }}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                                                <h4 style={{ margin: 0 }}>书签列表 ({bookmarks.length})</h4>
                                                <div>
                                                    <Button size="small" onClick={() => {
                                                        setOptions({ ...options, selectedBookmarkIds: bookmarks.map(b => b.id) });
                                                    }}>全选</Button>
                                                    <Button size="small" style={{ marginLeft: 8 }} onClick={() => {
                                                        const current = new Set(options.selectedBookmarkIds || []);
                                                        const inverted = bookmarks.filter(b => !current.has(b.id)).map(b => b.id);
                                                        setOptions({ ...options, selectedBookmarkIds: inverted });
                                                    }}>反选</Button>
                                                    <Button size="small" style={{ marginLeft: 8 }} onClick={() => {
                                                        setOptions({ ...options, selectedBookmarkIds: [] });
                                                    }}>取消全选</Button>
                                                </div>
                                            </div>
                                            {loadingBookmarks ? <Spin /> : (
                                                <List
                                                    size="small"
                                                    dataSource={bookmarks}
                                                    style={{ maxHeight: 200, overflow: 'auto', border: '1px solid #f0f0f0', borderRadius: 4 }}
                                                    renderItem={item => (
                                                        <List.Item style={{ padding: '4px 8px' }}>
                                                            <Checkbox
                                                                checked={options.selectedBookmarkIds?.includes(item.id)}
                                                                onChange={e => {
                                                                    const current = options.selectedBookmarkIds || [];
                                                                    const newIds = e.target.checked
                                                                        ? [...current, item.id]
                                                                        : current.filter(id => id !== item.id);
                                                                    setOptions({ ...options, selectedBookmarkIds: newIds });
                                                                }}
                                                            >
                                                                <span style={{ fontWeight: 500 }}>{item.title}</span>
                                                                <span style={{ color: '#999', marginLeft: 8, fontSize: 12 }}>{item.url}</span>
                                                                <span style={{ color: '#ccc', marginLeft: 8, fontSize: 12 }}>({item.folder})</span>
                                                            </Checkbox>
                                                        </List.Item>
                                                    )}
                                                />
                                            )}
                                        </div>
                                    )}

                                    {/* Extensions List */}
                                    {(options.extensions.length > 0 || extensions.length > 0) && (
                                        <div>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                                                <h4 style={{ margin: 0 }}>插件列表 ({extensions.length})</h4>
                                                <div>
                                                    <Button size="small" onClick={() => {
                                                        setOptions({ ...options, extensions: extensions.map(e => e.id) });
                                                    }}>全选</Button>
                                                    <Button size="small" style={{ marginLeft: 8 }} onClick={() => {
                                                        const current = new Set(options.extensions);
                                                        const inverted = extensions.filter(e => !current.has(e.id)).map(e => e.id);
                                                        setOptions({ ...options, extensions: inverted });
                                                    }}>反选</Button>
                                                    <Button size="small" style={{ marginLeft: 8 }} onClick={() => {
                                                        setOptions({ ...options, extensions: [] });
                                                    }}>取消全选</Button>
                                                </div>
                                            </div>
                                            {loadingExt ? <Spin /> : (
                                                <List
                                                    size="small"
                                                    dataSource={extensions}
                                                    renderItem={item => (
                                                        <List.Item style={{ padding: '8px 0', borderBottom: '1px solid #f0f0f0' }}>
                                                            <div style={{ display: 'flex', alignItems: 'center', width: '100%' }}>
                                                                <Checkbox
                                                                    checked={options.extensions.includes(item.id)}
                                                                    onChange={e => {
                                                                        const newExts = e.target.checked
                                                                            ? [...options.extensions, item.id]
                                                                            : options.extensions.filter(id => id !== item.id);
                                                                        setOptions({ ...options, extensions: newExts });
                                                                    }}
                                                                    style={{ marginRight: 12 }}
                                                                />
                                                                {item.icon ? (
                                                                    <img
                                                                        src={item.icon}
                                                                        alt=""
                                                                        style={{ width: 24, height: 24, marginRight: 12, objectFit: 'contain' }}
                                                                    />
                                                                ) : (
                                                                    <div style={{ width: 24, height: 24, marginRight: 12, background: '#eee', borderRadius: 4 }} />
                                                                )}
                                                                <span style={{ flex: 1, fontWeight: 500 }}>{item.name}</span>
                                                                <span style={{ color: '#666', marginRight: 20 }}>{item.installTime || '-'}</span>
                                                                <span style={{ color: '#333' }}>{item.version}</span>
                                                            </div>
                                                        </List.Item>
                                                    )}
                                                />
                                            )}
                                            {extensions.length === 0 && !loadingExt && (
                                                <div style={{ color: '#999', marginTop: 10 }}>无扩展程序</div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                        </>
                    ) : (
                        <div style={{ textAlign: 'center', padding: '20px 0' }}>
                            <Button icon={<FolderOpenOutlined />} onClick={handleSelectLocalExtension} size="large">
                                选择本地插件文件夹
                            </Button>
                            <div style={{ marginTop: 8, color: '#999', fontSize: 12 }}>
                                请选择包含 manifest.json 的文件夹
                            </div>

                            {localExtension && (
                                <Card style={{ marginTop: 20, textAlign: 'left' }}>
                                    <div style={{ display: 'flex', alignItems: 'center' }}>
                                        {localExtension.icon ? (
                                            <img
                                                src={localExtension.icon}
                                                alt=""
                                                style={{ width: 48, height: 48, marginRight: 16, objectFit: 'contain' }}
                                            />
                                        ) : (
                                            <div style={{ width: 48, height: 48, marginRight: 16, background: '#eee', borderRadius: 4 }} />
                                        )}
                                        <div>
                                            <h4 style={{ margin: 0, fontSize: 16 }}>{localExtension.name}</h4>
                                            <div style={{ color: '#666' }}>版本: {localExtension.version}</div>
                                            <div style={{ color: '#999', fontSize: 12 }}>路径: {localExtension.path}</div>
                                        </div>
                                    </div>
                                </Card>
                            )}
                        </div>
                    )}
                </div>
            )
        },
        {
            title: '确认',
            content: (
                <div style={{ marginTop: 20 }}>
                    <Alert
                        message={`即将把数据应用到 ${targetIds.length} 个用户`}
                        description={
                            mode === 'profile' ? (
                                <ul>
                                    {options.bookmarks && <li>书签 ({options.selectedBookmarkIds?.length || 0} 个)</li>}
                                    {options.preferences && <li>偏好设置</li>}
                                    {options.extensions.length > 0 && <li>扩展程序 ({options.extensions.length} 个)</li>}
                                    {options.extensionData && <li>插件数据</li>}
                                </ul>
                            ) : (
                                <ul>
                                    <li>安装插件: <b>{localExtension?.name}</b> ({localExtension?.version})</li>
                                </ul>
                            )
                        }
                        type="info"
                        showIcon
                    />
                    <div style={{ marginTop: 20, textAlign: 'right' }}>
                        <Button onClick={() => setStep(0)}>上一步</Button>
                        <Button type="primary" onClick={handleReplicate} loading={replicating} style={{ marginLeft: 8 }}>
                            {mode === 'profile' ? '开始复制' : '开始安装'}
                        </Button>
                    </div>
                </div>
            )
        },
        {
            title: '完成',
            content: (
                <div style={{ marginTop: 20 }}>
                    <Alert
                        message="操作完成"
                        type="success"
                        showIcon
                    />
                    <List
                        style={{ marginTop: 10, maxHeight: 300, overflow: 'auto' }}
                        size="small"
                        dataSource={results}
                        renderItem={item => (
                            <List.Item>
                                <span style={{ color: item.success ? 'green' : 'red' }}>
                                    {item.email}: {item.success ? '成功' : `失败 (${item.error})`}
                                </span>
                            </List.Item>
                        )}
                    />
                    <div style={{ marginTop: 20, textAlign: 'right' }}>
                        <Button type="primary" onClick={onCancel}>关闭</Button>
                    </div>
                </div>
            )
        }
    ];

    const canGoNext = mode === 'profile'
        ? (sourceEmail && (options.bookmarks || options.preferences || options.extensions.length > 0))
        : (!!localExtension);

    return (
        <Modal
            title={null}
            open={visible}
            onCancel={onCancel}
            footer={null}
            width={700}
            destroyOnHidden
            styles={{ body: { padding: '24px' } }}
        >
            <Steps current={step} style={{ marginBottom: 20 }}>
                {steps.map(s => <Steps.Step key={s.title} title={s.title} />)}
            </Steps>
            {steps[step].content}

            {step === 0 && (
                <div style={{ marginTop: 20, textAlign: 'right', borderTop: '1px solid #f0f0f0', paddingTop: 16 }}>
                    <Button onClick={onCancel} style={{ marginRight: 8 }}>取消</Button>
                    <Button
                        type="primary"
                        disabled={!canGoNext}
                        onClick={() => setStep(1)}
                    >
                        下一步
                    </Button>
                </div>
            )}
        </Modal>
    );
}
