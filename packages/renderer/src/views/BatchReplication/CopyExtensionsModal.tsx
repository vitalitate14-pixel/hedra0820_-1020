/**
 * 批量复制插件弹窗
 * 从打包版本 (dist/Hedra自动登入.app) 提取的简化版复制插件功能
 * 选择一个模板账号，把它的插件复制到目标账号
 */
import React, { useEffect, useState } from 'react';
import { Modal, Form, Select, Checkbox, message } from 'antd';
import { IPC } from '@renderer/IPC';

interface AccountData {
    id: number;
    email: string;
    [key: string]: any;
}

interface ExtensionItem {
    id: string;
    name: string;
    version: string;
    icon?: string;
    [key: string]: any;
}

interface CopyExtensionsModalProps {
    open: boolean;
    onCancel: () => void;
    data: AccountData[];
    targetIds: number[];
}

export default function CopyExtensionsModal({
    open,
    onCancel,
    data,
    targetIds,
}: CopyExtensionsModalProps) {
    const [form] = Form.useForm();
    const [extensions, setExtensions] = useState<ExtensionItem[]>([]);

    useEffect(() => {
        const profile = form.getFieldValue('profile');
        if (open && profile) {
            loadExtensions(profile);
        }
    }, [open]);

    function loadExtensions(profile: string) {
        if (!profile) return;
        IPC.send('getExtensionsByProfile', profile).then((list: ExtensionItem[]) => {
            setExtensions(list || []);
        });
        form.setFieldValue('extensions', []);
    }

    function handleOk() {
        form.submit();
    }

    function handleFinish(values: {
        profile: string;
        needCopyExtData?: boolean;
        extensions: string[];
    }) {
        const targetEmails = data
            .filter((a) => targetIds.includes(a.id))
            .map((a) => a.email);

        if (!targetEmails.length) {
            message.warning('没有匹配的目标账号');
            return;
        }

        message.info('正在复制，请稍候...');
        IPC.send(
            'copyExtensionsToProfile',
            values.extensions,
            values.profile,
            targetEmails,
            values.needCopyExtData,
        );
    }

    return (
        <Modal
            open={open}
            forceRender
            onOk={handleOk}
            onCancel={onCancel}
            title="批量复制插件"
            okText="复制插件"
            cancelText="取消"
            width={600}
        >
            <Form form={form} onFinish={handleFinish} layout="vertical">
                <div style={{ display: 'flex', gap: 16 }}>
                    <Form.Item
                        name="profile"
                        style={{ flex: 1 }}
                        label="请选择模板："
                        rules={[{ required: true, message: '请选择一个模板' }]}
                    >
                        <Select
                            showSearch
                            optionFilterProp="label"
                            options={data.map((a) => ({
                                key: a.email,
                                value: a.email,
                                label: a.email,
                            }))}
                            onChange={loadExtensions}
                            placeholder="选择作为模板的账号"
                        />
                    </Form.Item>
                </div>

                <Form.Item
                    name="extensions"
                    label="选择要复制的插件："
                    style={{ maxHeight: 400, overflowY: 'auto' }}
                >
                    <Checkbox.Group style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {extensions.map((ext) => (
                            <Checkbox key={ext.id} value={ext.id}>
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    {ext.icon && (
                                        <img
                                            src={`file://${ext.icon}`}
                                            alt=""
                                            style={{ width: 16, height: 16 }}
                                            onError={(e) => {
                                                (e.target as HTMLImageElement).style.display = 'none';
                                            }}
                                        />
                                    )}
                                    <span>{ext.name || ext.id}</span>
                                    <span style={{ color: '#999', fontSize: 12 }}>v{ext.version}</span>
                                </span>
                            </Checkbox>
                        ))}
                        {extensions.length === 0 && (
                            <span style={{ color: '#999' }}>
                                请先选择模板账号，加载其已安装的插件
                            </span>
                        )}
                    </Checkbox.Group>
                </Form.Item>

                <Form.Item name="needCopyExtData" valuePropName="checked">
                    <Checkbox>同时复制插件数据</Checkbox>
                </Form.Item>
            </Form>
        </Modal>
    );
}
