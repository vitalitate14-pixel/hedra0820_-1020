/**
 * 可自定义颜色的标签组件
 * 右键点击触发父组件的颜色设置弹窗
 */

import React, { useCallback, useMemo } from 'react';
import { Tag } from 'antd';

interface ColorableTagProps {
    tagName: string;
    isGroup?: boolean;
    style?: React.CSSProperties;
    className?: string;
    color?: string;
    onColorChange?: (tagName: string, color: string) => void;
    onOpenColorModal?: (tagName: string) => void;
}

export function ColorableTag({
    tagName,
    isGroup = false,
    style,
    className,
    color,
    onOpenColorModal,
}: ColorableTagProps) {
    const handleContextMenu = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenColorModal?.(tagName);
    }, [tagName, onOpenColorModal]);

    // 如果有自定义颜色，使用 CSS 变量 + tag--custom class
    const hasCustomColor = !!color;

    const finalClassName = useMemo(() => {
        const classes = [className];
        if (hasCustomColor) {
            classes.push('tag--custom');
        }
        return classes.filter(Boolean).join(' ');
    }, [className, hasCustomColor]);

    const finalStyle = useMemo(() => {
        if (hasCustomColor) {
            return {
                ...style,
                '--custom-tag-bg': `${color}20`,
                '--custom-tag-color': color,
                '--custom-tag-border': color,
                cursor: 'default',
            } as React.CSSProperties;
        }
        return {
            ...style,
            cursor: 'default',
        };
    }, [color, style, hasCustomColor]);

    return (
        <Tag
            className={finalClassName}
            style={finalStyle}
            onContextMenu={handleContextMenu}
        >
            {tagName}
        </Tag>
    );
}

export default ColorableTag;
