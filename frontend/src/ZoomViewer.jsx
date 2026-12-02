import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Icon } from './ui.jsx';

/* 看图：双指缩放、双击放大/复原、放大后拖动、没放大时左右滑翻页（多张时）。
   App 里的网页不能用系统的双指缩放，所以这里自己实现。 */
const MAX = 6;

export function ZoomViewer({ images, start = 0, download, onClose }) {
    const [index, setIndex] = useState(start);
    const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
    const [animating, setAnimating] = useState(false);
    const stage = useRef(null);
    const pointers = useRef(new Map());
    const gesture = useRef(null);
    const lastTap = useRef(0);
    const viewRef = useRef(view);
    viewRef.current = view;
    const count = images.length;

    useEffect(() => {
        const back = window.__jstBack;
        window.__jstBack = () => { onClose(); return true; };   // 安卓返回键先关看图
        const key = event => {
            if (event.key === 'Escape') onClose();
            if (event.key === 'ArrowRight') go(1);
            if (event.key === 'ArrowLeft') go(-1);
        };
        window.addEventListener('keydown', key);
        return () => { window.removeEventListener('keydown', key); window.__jstBack = back; };
    });

    const reset = (smooth = true) => { setAnimating(smooth); setView({ scale: 1, x: 0, y: 0 }); };
    function go(step) {
        const next = index + step;
        if (next < 0 || next >= count) { reset(); return; }
        setIndex(next);
        reset(false);
    }

    // 缩放时保持手指（或双击点）下面的那一点不动
    function zoomAt(scale, cx, cy, from = viewRef.current) {
        const rect = stage.current.getBoundingClientRect();
        const px = cx - rect.left - rect.width / 2;
        const py = cy - rect.top - rect.height / 2;
        const s = Math.min(MAX, Math.max(1, scale));
        const k = s / from.scale;
        return clamp({ scale: s, x: px - (px - from.x) * k, y: py - (py - from.y) * k });
    }
    function clamp(next) {
        if (next.scale <= 1.001) return { scale: 1, x: 0, y: 0 };
        const rect = stage.current.getBoundingClientRect();
        const mx = (rect.width * (next.scale - 1)) / 2;
        const my = (rect.height * (next.scale - 1)) / 2;
        return { ...next, x: Math.min(mx, Math.max(-mx, next.x)), y: Math.min(my, Math.max(-my, next.y)) };
    }

    function down(event) {
        stage.current.setPointerCapture?.(event.pointerId);
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        setAnimating(false);
        const pts = [...pointers.current.values()];
        if (pts.length === 2) {
            const [a, b] = pts;
            gesture.current = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, from: viewRef.current };
        } else if (pts.length === 1) {
            gesture.current = { kind: 'pan', sx: event.clientX, sy: event.clientY, from: viewRef.current, moved: false, t: performance.now() };
        }
    }
    function move(event) {
        if (!pointers.current.has(event.pointerId)) return;
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const g = gesture.current;
        if (!g) return;
        const pts = [...pointers.current.values()];
        if (g.kind === 'pinch' && pts.length >= 2) {
            const [a, b] = pts;
            const dist = Math.hypot(a.x - b.x, a.y - b.y);
            const cx = (a.x + b.x) / 2;
            const cy = (a.y + b.y) / 2;
            const next = zoomAt(g.from.scale * dist / g.dist, g.cx, g.cy, g.from);
            setView(clamp({ ...next, x: next.x + (cx - g.cx), y: next.y + (cy - g.cy) }));
        } else if (g.kind === 'pan') {
            const dx = event.clientX - g.sx;
            const dy = event.clientY - g.sy;
            if (Math.abs(dx) + Math.abs(dy) > 6) g.moved = true;
            if (g.from.scale > 1) setView(clamp({ ...g.from, x: g.from.x + dx, y: g.from.y + dy }));
            else setView({ scale: 1, x: count > 1 ? dx : 0, y: 0 });   // 没放大：跟着手指左右滑，松手时翻页
        }
    }
    function up(event) {
        pointers.current.delete(event.pointerId);
        const g = gesture.current;
        if (g?.kind === 'pinch') {
            // 两指松开一指：剩下那根手指接着拖
            const rest = [...pointers.current.values()][0];
            gesture.current = rest ? { kind: 'pan', sx: rest.x, sy: rest.y, from: viewRef.current, moved: true } : null;
            if (viewRef.current.scale < 1.05) reset();
            return;
        }
        gesture.current = null;
        if (!g) return;
        if (g.from.scale <= 1 && g.moved) {
            const dx = event.clientX - g.sx;
            if (count > 1 && Math.abs(dx) > 70) go(dx < 0 ? 1 : -1);
            else reset();
            return;
        }
        if (!g.moved) {
            const now = performance.now();
            if (now - lastTap.current < 300) {   // 双击：放大到 2.5 倍 / 复原
                lastTap.current = 0;
                setAnimating(true);
                setView(viewRef.current.scale > 1 ? { scale: 1, x: 0, y: 0 } : zoomAt(2.5, event.clientX, event.clientY));
            } else lastTap.current = now;
        }
    }
    function wheel(event) {
        setAnimating(false);
        setView(zoomAt(viewRef.current.scale * Math.exp(-event.deltaY / 300), event.clientX, event.clientY));
    }

    const image = images[index];
    return createPortal(<motion.div className="zoom-viewer" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
        <div ref={stage} className="zoom-stage" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onWheel={wheel}>
            <img key={image.src} src={image.src} alt={image.alt || ''} draggable={false}
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transition: animating ? 'transform .22s ease' : 'none' }} />
        </div>
        <div className="zoom-bar">
            <button type="button" className="zoom-btn" onClick={onClose} aria-label="关闭"><Icon name="close" /></button>
            <span className="zoom-count">{count > 1 ? `${index + 1} / ${count}` : view.scale > 1 ? `${Math.round(view.scale * 100)}%` : '双指或双击放大'}</span>
            {download ? <a className="zoom-btn" href={download.href} download={download.name} aria-label="下载"><Icon name="download" /></a> : <span className="zoom-btn ghost" />}
        </div>
        {count > 1 && index > 0 && <button type="button" className="zoom-nav prev" onClick={() => go(-1)} aria-label="上一张"><Icon name="back" /></button>}
        {count > 1 && index < count - 1 && <button type="button" className="zoom-nav next" onClick={() => go(1)} aria-label="下一张"><Icon name="chevron" /></button>}
    </motion.div>, document.body);
}

/** 带开关的看图：children 是触发点击的内容，open(index) 打开。 */
export function useZoomViewer() {
    const [state, setState] = useState(null);
    const viewer = <AnimatePresence>{state && <ZoomViewer key="zv" {...state} onClose={() => setState(null)} />}</AnimatePresence>;
    return [viewer, (images, start = 0, download) => setState({ images, start, download })];
}
