import { useState, useCallback, useRef, useEffect, useMemo } from 'react';

/**
 * 轻量虚拟滚动 hook
 * @param itemCount  总行数
 * @param itemHeight 每行高度 (px)
 * @param overscan   上下额外渲染的行数
 */
export function useVirtualScroll(itemCount: number, itemHeight: number, overscan = 5) {
    const containerRef = useRef<HTMLDivElement>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [containerHeight, setContainerHeight] = useState(600);

    // 监听滚动
    const onScroll = useCallback(() => {
        if (containerRef.current) {
            setScrollTop(containerRef.current.scrollTop);
        }
    }, []);

    // 监听容器高度变化
    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;

        const measure = () => setContainerHeight(el.clientHeight);
        measure();

        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const { startIndex, endIndex, totalHeight, offsetY } = useMemo(() => {
        const total = itemCount * itemHeight;
        const start = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
        const visibleCount = Math.ceil(containerHeight / itemHeight);
        const end = Math.min(itemCount - 1, start + visibleCount + overscan * 2);
        return {
            startIndex: start,
            endIndex: end,
            totalHeight: total,
            offsetY: start * itemHeight,
        };
    }, [itemCount, itemHeight, scrollTop, containerHeight, overscan]);

    return {
        containerRef,
        onScroll,
        startIndex,
        endIndex,
        totalHeight,
        offsetY,
    };
}
