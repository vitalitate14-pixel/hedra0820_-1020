/**
 * 标签颜色设置弹窗
 * 在父组件层级管理，避免被列表刷新影响
 */

import React, { useState, useCallback, useEffect } from 'react';
import { Modal, Space, Button, Divider, message, ColorPicker, Input } from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import { PRESET_TAG_COLORS } from '../constants';
import type { Color } from 'antd/es/color-picker';

interface TagColorModalProps {
    tagName: string | null;
    currentColor: string;
    onClose: () => void;
    onColorChange: (tagName: string, color: string) => void;
}

export function TagColorModal({ tagName, currentColor, onClose, onColorChange }: TagColorModalProps) {
    const [selectedColor, setSelectedColor] = useState(currentColor);
    const [hexInput, setHexInput] = useState(currentColor || '');
    const [isCompactViewport, setIsCompactViewport] = useState(false);

    const normalizeHex = useCallback((value: string) => {
        const trimmed = (value || '').trim();
        if (!trimmed) return '';
        const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
        return /^#[0-9a-fA-F]{6}$/.test(withHash) ? withHash.toLowerCase() : '';
    }, []);

    useEffect(() => {
        setSelectedColor(currentColor || '');
        setHexInput(currentColor || '');
    }, [tagName, currentColor]);

    const handleConfirm = useCallback(() => {
        if (tagName) {
            onColorChange(tagName, selectedColor);
            message.success(`已设置 "${tagName}" 的颜色`);
        }
        onClose();
    }, [tagName, selectedColor, onColorChange, onClose]);

    const handleReset = useCallback(() => {
        setSelectedColor('');
        setHexInput('');
    }, []);

    const handleColorPickerChange = useCallback((color: Color) => {
        const hex = color.toHexString();
        setSelectedColor(hex);
        setHexInput(hex);
    }, []);

    const handleNativePickerChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
        const value = e.target.value || '';
        setSelectedColor(value);
        setHexInput(value);
    }, []);

    const handleHexInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
        const next = (e.target.value || '').trim();
        setHexInput(next);
        const normalized = normalizeHex(next);
        if (normalized) {
            setSelectedColor(normalized);
        }
        if (next === '') {
            setSelectedColor('');
        }
    }, [normalizeHex]);

    const handleHexInputBlur = useCallback(() => {
        if (!hexInput) return;
        const normalized = normalizeHex(hexInput);
        if (normalized) {
            setHexInput(normalized);
            setSelectedColor(normalized);
        } else {
            setHexInput(selectedColor || '');
        }
    }, [hexInput, normalizeHex, selectedColor]);

    useEffect(() => {
        const updateViewport = () => {
            setIsCompactViewport(window.innerWidth < 1280 || window.innerHeight < 820);
        };
        updateViewport();
        window.addEventListener('resize', updateViewport);
        return () => window.removeEventListener('resize', updateViewport);
    }, []);

    return (
        <Modal
            title={`设置「${tagName || ''}」标签颜色`}
            open={!!tagName}
            onCancel={onClose}
            centered
            zIndex={1050}
            styles={{ body: { maxHeight: '68vh', overflowY: 'auto' } }}
            footer={[
                <Button key="reset" onClick={handleReset}>恢复默认</Button>,
                <Button key="cancel" onClick={onClose}>取消</Button>,
                <Button key="confirm" type="primary" onClick={handleConfirm}>确定</Button>,
            ]}
            width={isCompactViewport ? 360 : 420}
        >
            <div style={{ padding: '16px 0' }}>
                <div style={{ marginBottom: 12, color: '#666' }}>预设颜色（同名标签将使用相同颜色）：</div>
                <Space wrap size={8}>
                    {PRESET_TAG_COLORS.map((c) => (
                        <div
                            key={c.value || 'default'}
                            onClick={() => {
                                setSelectedColor(c.value);
                                setHexInput(c.value);
                            }}
                            style={{
                                width: 32,
                                height: 32,
                                borderRadius: 6,
                                backgroundColor: c.value || '#f0f0f0',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                border: selectedColor === c.value ? '3px solid #1890ff' : '2px solid #d9d9d9',
                                transition: 'all 0.2s',
                            }}
                            title={c.name}
                        >
                            {selectedColor === c.value && (
                                <CheckOutlined style={{ color: c.value ? '#fff' : '#1890ff', fontSize: 14 }} />
                            )}
                        </div>
                    ))}
                </Space>

                <Divider style={{ margin: '16px 0' }} />

                <div style={{ marginBottom: 12, color: '#666' }}>自定义颜色：</div>
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <Space align="center" size={10} wrap>
                        <input
                            type="color"
                            value={selectedColor || '#1890ff'}
                            onChange={handleNativePickerChange}
                            style={{
                                width: 44,
                                height: 32,
                                border: '1px solid #d9d9d9',
                                borderRadius: 6,
                                padding: 2,
                                cursor: 'pointer',
                                background: '#fff',
                            }}
                            title="原生颜色选择器"
                        />
                        <Input
                            placeholder="#1890ff"
                            value={hexInput}
                            onChange={handleHexInputChange}
                            onBlur={handleHexInputBlur}
                            allowClear
                            style={{ width: 140 }}
                        />
                        <span style={{ color: '#999', fontSize: 12 }}>可输入 HEX（例如 `#f5222d`）</span>
                    </Space>
                    {!isCompactViewport && (
                        <Space align="center">
                            <ColorPicker
                                value={selectedColor || '#1890ff'}
                                onChange={handleColorPickerChange}
                                showText
                                size="small"
                                disabledAlpha
                                placement="bottomLeft"
                                presets={[
                                    {
                                        label: '常用颜色',
                                        colors: [
                                            '#f5222d', '#fa541c', '#fa8c16', '#faad14', '#fadb14',
                                            '#a0d911', '#52c41a', '#13c2c2', '#1890ff', '#2f54eb',
                                            '#722ed1', '#eb2f96', '#8c8c8c', '#595959', '#262626',
                                        ],
                                    },
                                ]}
                            />
                            <span style={{ color: '#999', fontSize: 12 }}>高级面板（大屏可用）</span>
                        </Space>
                    )}
                </Space>

                <Divider style={{ margin: '16px 0' }} />

                <div style={{ marginBottom: 8, color: '#666' }}>预览效果：</div>
                <div
                    style={{
                        display: 'inline-block',
                        padding: '4px 12px',
                        borderRadius: 4,
                        backgroundColor: selectedColor ? `${selectedColor}20` : '#f5f5f5',
                        color: selectedColor || '#333',
                        border: `1px solid ${selectedColor || '#d9d9d9'}`,
                        fontSize: 13,
                    }}
                >
                    {tagName || '标签名'}
                </div>
            </div>
        </Modal>
    );
}

export default TagColorModal;
