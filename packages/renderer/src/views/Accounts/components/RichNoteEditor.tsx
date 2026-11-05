import React, { useRef, useEffect, useState } from 'react';
import { Button, Tooltip, Dropdown } from 'antd';
import { Icon } from '@iconify/react';

interface RichNoteEditorProps {
    value: string;
    onChange: (html: string) => void;
    onBlur: () => void;
    placeholder?: string;
    onSetThumbnail?: (base64Data: string) => void;
}

function readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string'
            ? resolve(reader.result)
            : reject(new Error('无法读取图片'));
        reader.onerror = () => reject(reader.error || new Error('无法读取图片'));
        reader.readAsDataURL(file);
    });
}

async function prepareInlineImage(file: File): Promise<string> {
    const original = await readFileAsDataUrl(file);
    if (file.size <= 512 * 1024 || file.type === 'image/gif') return original;

    return new Promise((resolve) => {
        const image = new Image();
        image.onload = () => {
            const maxDimension = 1600;
            const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
            const context = canvas.getContext('2d');
            if (!context) return resolve(original);
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const compressed = canvas.toDataURL('image/webp', 0.82);
            resolve(compressed.length < original.length ? compressed : original);
        };
        image.onerror = () => resolve(original);
        image.src = original;
    });
}

export default function RichNoteEditor({ value, onChange, onBlur, placeholder = '添加备注...', onSetThumbnail }: RichNoteEditorProps) {
    const editorRef = useRef<HTMLDivElement>(null);
    const [isFocused, setIsFocused] = useState(false);
    const [activeImg, setActiveImg] = useState<HTMLImageElement | null>(null);
    const [resizerPos, setResizerPos] = useState<{ left: number; top: number } | null>(null);

    // Keep editor content in sync with value prop, but only when not focused to prevent cursor jumping
    useEffect(() => {
        if (editorRef.current && document.activeElement !== editorRef.current) {
            if (editorRef.current.innerHTML !== (value || '')) {
                editorRef.current.innerHTML = value || '';
            }
        }
    }, [value]);

    useEffect(() => {
        const handleGlobalClick = (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            if (target.tagName === 'IMG' && editorRef.current?.contains(target)) {
                const img = target as HTMLImageElement;
                const rect = img.getBoundingClientRect();
                setActiveImg(img);
                setResizerPos({
                    left: rect.left + rect.width / 2,
                    top: rect.top - 35
                });
            } else {
                if (target.closest('.nv-img-resizer')) return;
                setActiveImg(null);
                setResizerPos(null);
            }
        };

        const handleMouseDown = (e: MouseEvent) => {
            const target = e.target as HTMLElement;
            if (target.tagName === 'IMG' && editorRef.current?.contains(target)) {
                e.preventDefault(); // Keep editor focused, prevent blur
            }
        };

        const handleScroll = () => {
            setActiveImg(null);
            setResizerPos(null);
        };

        document.addEventListener('click', handleGlobalClick);
        const editorEl = editorRef.current;
        if (editorEl) {
            editorEl.addEventListener('mousedown', handleMouseDown);
            editorEl.addEventListener('scroll', handleScroll);
        }

        return () => {
            document.removeEventListener('click', handleGlobalClick);
            if (editorEl) {
                editorEl.removeEventListener('mousedown', handleMouseDown);
                editorEl.removeEventListener('scroll', handleScroll);
            }
        };
    }, []);

    const executeCommand = (command: string, argument: string = '') => {
        document.execCommand(command, false, argument);
        if (editorRef.current) {
            onChange(editorRef.current.innerHTML);
        }
    };

    const handleInput = () => {
        if (editorRef.current) {
            onChange(editorRef.current.innerHTML);
        }
    };

    const handlePaste = (e: React.ClipboardEvent) => {
        const items = Array.from(e.clipboardData.items);
        const imageItem = items.find(item => item.type.startsWith('image/'));
        if (imageItem) {
            e.preventDefault();
            e.stopPropagation();
            const file = imageItem.getAsFile();
            if (file) void prepareInlineImage(file).then((base64) => {
                document.execCommand('insertImage', false, base64);
                if (editorRef.current) onChange(editorRef.current.innerHTML);
            }).catch((error) => console.error('Failed to prepare pasted image:', error));
        }
    };

    const handleBlurInternal = () => {
        setIsFocused(false);
        onBlur();
    };

    const handleResize = (size: string) => {
        if (!activeImg) return;
        activeImg.style.width = size;
        activeImg.style.height = 'auto';
        if (editorRef.current) {
            onChange(editorRef.current.innerHTML);
        }
        // Reposition resizer
        const rect = activeImg.getBoundingClientRect();
        setResizerPos({
            left: rect.left + rect.width / 2,
            top: rect.top - 35
        });
    };

    const handleSetThumbnail = () => {
        if (!activeImg || !onSetThumbnail) return;

        const canvas = document.createElement('canvas');
        const maxDim = 120;
        let w = activeImg.naturalWidth || activeImg.width || 120;
        let h = activeImg.naturalHeight || activeImg.height || 120;
        if (w > h) {
            h = Math.round(h * maxDim / w);
            w = maxDim;
        } else {
            w = Math.round(w * maxDim / h);
            h = maxDim;
        }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        try {
            ctx.drawImage(activeImg, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
            onSetThumbnail(dataUrl);
            setActiveImg(null);
            setResizerPos(null);
        } catch (err) {
            console.error('Failed to compress image:', err);
            if (activeImg.src.startsWith('data:')) {
                onSetThumbnail(activeImg.src);
                setActiveImg(null);
                setResizerPos(null);
            }
        }
    };

    const colors = [
        { label: '默认', value: '#1e293b' },
        { label: '红色', value: '#ef4444' },
        { label: '橙色', value: '#f97316' },
        { label: '黄色', value: '#eab308' },
        { label: '绿色', value: '#22c55e' },
        { label: '蓝色', value: '#3b82f6' },
        { label: '紫色', value: '#a855f7' },
        { label: '灰色', value: '#64748b' },
    ];

    const colorMenu = {
        items: colors.map(c => ({
            key: c.value,
            label: (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ width: 12, height: 12, borderRadius: '50%', backgroundColor: c.value, border: '1px solid rgba(0,0,0,0.1)' }} />
                    <span>{c.label}</span>
                </div>
            ),
            onClick: () => executeCommand('foreColor', c.value)
        }))
    };

    return (
        <div 
            className={`nv-rich-editor ${isFocused ? 'nv-rich-editor--focused' : ''}`}
            style={{
                position: 'relative',
                border: '1px solid #cbd5e1',
                borderRadius: 8,
                background: '#fff',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                transition: 'all 0.2s',
                borderColor: isFocused ? '#3b82f6' : '#cbd5e1',
                boxShadow: isFocused ? '0 0 0 2px rgba(59, 130, 246, 0.1)' : 'none',
            }}
        >
            {/* Toolbar */}
            <div 
                className="nv-rich-editor-toolbar"
                style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '4px 8px',
                    borderBottom: '1px solid #e2e8f0',
                    background: '#f8fafc',
                    flexWrap: 'wrap',
                }}
            >
                <Tooltip title="加粗">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-bold" width={16} />} 
                        onClick={() => executeCommand('bold')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
                <Tooltip title="斜体">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-italic" width={16} />} 
                        onClick={() => executeCommand('italic')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
                <Tooltip title="下划线">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-underline" width={16} />} 
                        onClick={() => executeCommand('underline')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
                <Tooltip title="删除线">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-strikethrough" width={16} />} 
                        onClick={() => executeCommand('strikeThrough')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
                
                <span style={{ width: 1, height: 16, backgroundColor: '#e2e8f0', margin: '0 4px' }} />

                <Tooltip title="无序列表">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-list-bulleted" width={16} />} 
                        onClick={() => executeCommand('insertUnorderedList')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
                <Tooltip title="有序列表">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-list-numbered" width={16} />} 
                        onClick={() => executeCommand('insertOrderedList')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>

                <span style={{ width: 1, height: 16, backgroundColor: '#e2e8f0', margin: '0 4px' }} />

                <Dropdown menu={colorMenu} trigger={['click']}>
                    <Tooltip title="文字颜色">
                        <Button 
                            type="text" 
                            size="small" 
                            icon={<Icon icon="mdi:format-color-text" width={16} />} 
                            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                        />
                    </Tooltip>
                </Dropdown>

                <Tooltip title="清除格式">
                    <Button 
                        type="text" 
                        size="small" 
                        icon={<Icon icon="mdi:format-clear" width={16} />} 
                        onClick={() => executeCommand('removeFormat')}
                        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                </Tooltip>
            </div>

            {/* Editable Area */}
            <div 
                ref={editorRef}
                contentEditable
                onInput={handleInput}
                onFocus={() => setIsFocused(true)}
                onBlur={handleBlurInternal}
                onPaste={handlePaste}
                data-placeholder={placeholder}
                style={{
                    padding: '8px 12px',
                    minHeight: 80,
                    maxHeight: 240,
                    overflowY: 'auto',
                    outline: 'none',
                    fontSize: 13,
                    lineHeight: '1.6',
                    color: '#1e293b',
                    background: '#fff',
                }}
            />

            {/* Float Resizer Overlay */}
            {activeImg && resizerPos && (
                <div 
                    className="nv-img-resizer"
                    style={{
                        position: 'fixed',
                        left: resizerPos.left,
                        top: resizerPos.top,
                        transform: 'translateX(-50%)',
                        background: 'rgba(15, 23, 42, 0.95)',
                        padding: '3px 5px',
                        borderRadius: 6,
                        display: 'flex',
                        gap: 4,
                        zIndex: 10000,
                        alignItems: 'center',
                        boxShadow: '0 4px 12px rgba(0,0,0,0.2)',
                        border: '1px solid rgba(255,255,255,0.15)',
                        boxSizing: 'border-box',
                    }}
                >
                    <button 
                        type="button"
                        onClick={() => handleResize('30%')}
                        style={{ background: 'transparent', border: 'none', color: '#fff', fontSize: 11, fontWeight: 'bold', cursor: 'pointer', padding: '2px 6px', borderRadius: 4, transition: 'background 0.2s' }}
                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(255, 255, 255, 0.15)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    >
                        小 (30%)
                    </button>
                    <button 
                        type="button"
                        onClick={() => handleResize('60%')}
                        style={{ background: 'transparent', border: 'none', color: '#fff', fontSize: 11, fontWeight: 'bold', cursor: 'pointer', padding: '2px 6px', borderRadius: 4, transition: 'background 0.2s' }}
                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(255, 255, 255, 0.15)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    >
                        中 (60%)
                    </button>
                    <button 
                        type="button"
                        onClick={() => handleResize('100%')}
                        style={{ background: 'transparent', border: 'none', color: '#fff', fontSize: 11, fontWeight: 'bold', cursor: 'pointer', padding: '2px 6px', borderRadius: 4, transition: 'background 0.2s' }}
                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(255, 255, 255, 0.15)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                    >
                        原图
                    </button>
                    {onSetThumbnail && (
                        <>
                            <div style={{ width: 1, height: 12, backgroundColor: 'rgba(255, 255, 255, 0.2)', margin: '0 2px' }} />
                            <button 
                                type="button"
                                onClick={handleSetThumbnail}
                                style={{ background: '#3b82f6', border: 'none', color: '#fff', fontSize: 11, fontWeight: 'bold', cursor: 'pointer', padding: '2px 6px', borderRadius: 4, transition: 'background 0.2s', whiteSpace: 'nowrap' }}
                                onMouseEnter={e => e.currentTarget.style.background = '#2563eb'}
                                onMouseLeave={e => e.currentTarget.style.background = '#3b82f6'}
                            >
                                设为缩略图
                            </button>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
