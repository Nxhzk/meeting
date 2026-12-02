import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Icon, NavButton, softSpring } from './ui.jsx';
import { JstLoader } from './JstMark.jsx';
import { useZoomViewer } from './ZoomViewer.jsx';
import { fileExt, fileKind, fileUrl, sizeText } from './files.js';

/* 在线查看小助理工作区里的文件。全部在手机上解析，服务器只把原文件传过来：
   PDF 用 pdf.js 画成图片；Word 用 docx-preview；PPT 用 pptx-preview；Excel/CSV 用 SheetJS 转成表格。
   Word 和 PPT 的内容来自用户文件，渲染进「不许运行脚本」的 iframe 里（外面的页面代为排版、接住点击）。
   解析库都按需加载：第一次打开这种文件时才下载。 */

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
const TEXT_EXT = ['txt', 'md', 'json', 'log', 'xml', 'yaml', 'yml', 'ini', 'conf'];
const SHEET_EXT = ['xlsx', 'xlsm', 'xls', 'csv', 'ods'];
const MAX_ROWS = 500;
const MAX_COLS = 50;
const MAX_PDF_PAGES = 300;

// ------------------------------------------------------------ 下载原文件（带进度）
async function download(path, onProgress) {
    const response = await fetch(fileUrl(path), { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(response.status === 404 ? '文件不存在，可能已经清空了。' : '文件没能下载下来。');
    const total = Number(response.headers.get('Content-Length')) || 0;
    if (!response.body || !total) return new Uint8Array(await response.arrayBuffer());
    const reader = response.body.getReader();
    const chunks = [];
    let done = 0;
    for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        chunks.push(value);
        done += value.length;
        onProgress(Math.min(99, Math.round(done * 100 / total)));
    }
    const out = new Uint8Array(done);
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
}

function decodeText(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, ''); } catch { /* 不是 UTF-8 */ }
    try { return new TextDecoder('gb18030').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

// ------------------------------------------------------------ 禁脚本的 iframe
const FRAME_HEAD = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data: blob:">
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
:root{color-scheme:light dark;--fg:#1c1c1e;--fg2:#6e6e73;--line:#e5e5ea;--head:#f2f2f7;--paper:#fff;--bg:#f2f2f7;--stripe:#fafafc}
@media (prefers-color-scheme: dark){:root{--fg:#f2f2f7;--fg2:#a1a1a6;--line:#38383a;--head:#2c2c2e;--paper:#1c1c1e;--bg:#000;--stripe:#232325}}
html,body{margin:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-text-size-adjust:100%}
</style>`;

// 表格：表头、行号、第一列固定，数字靠右、等宽，隔行浅色
const SHEET_STYLE = `<style>
body{background:var(--paper)}
table{border-collapse:separate;border-spacing:0;font-size:14px;line-height:1.4}
th,td{padding:8px 12px;white-space:nowrap;border-right:1px solid var(--line);border-bottom:1px solid var(--line);text-align:left;max-width:280px;overflow:hidden;text-overflow:ellipsis}
thead th{position:sticky;top:0;z-index:2;background:var(--head);font-weight:600;border-bottom:1.5px solid var(--line)}
th.rn{position:sticky;left:0;z-index:1;background:var(--head);color:var(--fg2);font-weight:400;font-size:12px;text-align:center;box-sizing:border-box;width:38px;min-width:38px;max-width:38px;padding:8px 4px}
thead th.rn{z-index:4}
tr>:nth-child(2){position:sticky;left:38px;z-index:1;background:var(--paper);box-shadow:1px 0 0 var(--line)}
thead tr>:nth-child(2){z-index:4;background:var(--head)}
tbody tr:nth-child(even)>:nth-child(2),tbody tr:nth-child(even) td{background:var(--stripe)}
td.n{text-align:right;font-variant-numeric:tabular-nums}
.empty{padding:40px;text-align:center;color:var(--fg2)}
</style>`;

// Word：跟着屏幕宽度重新排版（按 A4 原样缩小的话字太小），像在手机上看文章；保留文档自己的字体样式、表格、图片
const DOCX_STYLE = `<style>
body{background:var(--bg)}
.docx-wrapper{background:transparent!important;padding:10px 10px 28px!important;display:block!important}
.docx-wrapper>section.docx{box-sizing:border-box;width:auto!important;min-height:0!important;max-width:760px;margin:0 auto 10px!important;padding:20px 18px 24px!important;
  border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.1)!important;background:#fff!important;color:#000;font-size:16px}
section.docx p,section.docx span{max-width:100%}
section.docx table{max-width:100%;display:block;overflow-x:auto}
section.docx img{max-width:100%!important;height:auto!important;cursor:zoom-in}
section.docx header,section.docx footer{display:none}
</style>`;

const PPTX_STYLE = `<style>
body{background:var(--bg)}
#pptx{padding:12px;box-sizing:border-box}
#pptx>div{margin:0 auto}
.pptx-preview-wrapper{background:var(--bg)!important}
.pptx-preview-slide-wrapper{border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.12);margin-bottom:12px!important}
</style>`;

/** 一个禁脚本、同源的 iframe：外面的页面往里面画内容，并接住里面的点击（图片、链接）。 */
function Frame({ head, title, onReady, onImage }) {
    const ref = useRef(null);
    const ready = useRef(onReady);
    ready.current = onReady;
    const load = () => {
        const doc = ref.current?.contentDocument;
        if (!doc) return;
        doc.addEventListener('click', click => {
            if (click.target.closest('a')) click.preventDefault();   // 文档里的链接不在这里打开
            const img = click.target.closest('img');
            if (!img || !onImage) return;
            const all = [...doc.querySelectorAll('img')].filter(item => item.naturalWidth > 24);
            onImage(all.map(item => ({ src: item.src, alt: item.alt })), Math.max(0, all.indexOf(img)));
        });
        ready.current?.(doc);
    };
    return <iframe ref={ref} className="preview-frame" sandbox="allow-same-origin" title={title}
        srcDoc={`<!doctype html><html><head>${FRAME_HEAD}${head}</head><body></body></html>`} onLoad={load} />;
}

// ------------------------------------------------------------ 各种文件
function useAsync(run, deps) {
    const [state, setState] = useState({ loading: true });
    useEffect(() => {
        let alive = true;
        setState({ loading: true });
        run().then(value => { if (alive) setState({ value }); }, error => { if (alive) setState({ error }); });
        return () => { alive = false; };
    }, deps); // eslint-disable-line react-hooks/exhaustive-deps
    return state;
}

function PdfView({ bytes, onImage, onFail, setFooter }) {
    const [pages, setPages] = useState([]);   // [{ ratio, src }]
    const [total, setTotal] = useState(0);
    useEffect(() => {
        let cancelled = false;
        let task = null;
        const urls = [];
        (async () => {
            const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
            const worker = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
            pdfjs.GlobalWorkerOptions.workerSrc = worker;
            const base = new URL(/* @vite-ignore */ '../pdfjs/', import.meta.url).href;   // 构建时把 pdf.js 的资源拷到 static/meeting/pdfjs/
            task = pdfjs.getDocument({
                data: bytes, cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`,
                wasmUrl: `${base}wasm/`, isEvalSupported: false, enableXfa: false,
            });
            const doc = await task.promise;
            if (cancelled) return;
            const count = Math.min(doc.numPages, MAX_PDF_PAGES);
            setTotal(doc.numPages);
            const sizes = [];
            for (let i = 1; i <= count; i++) {
                const page = await doc.getPage(i);
                const view = page.getViewport({ scale: 1 });
                sizes.push({ ratio: view.width / view.height, src: null });
            }
            if (cancelled) return;
            setPages(sizes);
            // 一页页画成图片：宽度按屏幕像素算，最多 1600 像素（够双指放大看清，又不太吃内存）
            const width = Math.min(1600, Math.round(Math.min(window.innerWidth, 900) * Math.min(window.devicePixelRatio || 1, 3) * 1.5));
            for (let i = 1; i <= count && !cancelled; i++) {
                const page = await doc.getPage(i);
                const view = page.getViewport({ scale: 1 });
                const viewport = page.getViewport({ scale: width / view.width });
                const canvas = document.createElement('canvas');
                canvas.width = Math.round(viewport.width);
                canvas.height = Math.round(viewport.height);
                const context = canvas.getContext('2d');
                context.fillStyle = '#fff';
                context.fillRect(0, 0, canvas.width, canvas.height);
                await page.render({ canvasContext: context, canvas, viewport }).promise;
                const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
                const url = URL.createObjectURL(blob);
                urls.push(url);
                page.cleanup();
                if (!cancelled) setPages(list => list.map((item, k) => (k === i - 1 ? { ...item, src: url } : item)));
            }
        })().catch(error => { if (!cancelled) onFail(error); });
        return () => { cancelled = true; task?.destroy(); urls.forEach(url => URL.revokeObjectURL(url)); };
    }, [bytes]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        setFooter(total ? <div className="preview-hint">共 {total} 页 · 点页面可以放大</div> : null);
    }, [total]); // eslint-disable-line react-hooks/exhaustive-deps
    if (!pages.length) return <Loading text="正在打开…" />;
    const ready = pages.map((item, i) => ({ src: item.src, alt: `第 ${i + 1} 页` }));
    return <div className="preview-pages">
        {pages.map((item, i) => <figure key={i} onClick={() => item.src && onImage(ready.filter(p => p.src), ready.filter(p => p.src).findIndex(p => p.src === item.src))}>
            {item.src ? <img src={item.src} alt={`第 ${i + 1} 页`} style={{ aspectRatio: item.ratio }} />
                : <div className="page-placeholder" style={{ aspectRatio: item.ratio }}><JstLoader size={22} /></div>}
            <figcaption>{i + 1} / {total}</figcaption>
        </figure>)}
        {total > pages.length && <p className="preview-note">只显示了前 {pages.length} 页，完整内容请下载。</p>}
    </div>;
}

function DocxView({ bytes, onImage, onFail, title }) {
    const [busy, setBusy] = useState(true);
    const ready = async doc => {
        try {
            const { renderAsync } = await import('docx-preview');
            // 样式容器单独给一个（docx-preview 会清空它，不能直接给 head，否则我们自己的排版样式也被删了）
            const styles = doc.createElement('div');
            const host = doc.createElement('div');
            doc.body.append(styles, host);
            await renderAsync(bytes, host, styles, {
                inWrapper: true, ignoreWidth: true, ignoreHeight: true, breakPages: false, ignoreLastRenderedPageBreak: true, useBase64URL: true,
                renderHeaders: false, renderFooters: false, renderFootnotes: true, renderEndnotes: true, renderComments: false, renderChanges: false,
            });
            fixSymbolBullets(doc);
            // 图片外面那层写死了宽度（按纸张的 pt）：限制在屏幕宽度以内
            for (const img of doc.querySelectorAll('section.docx img')) {
                for (let node = img.parentElement; node && node.tagName !== 'ARTICLE'; node = node.parentElement) {
                    if (node.style.width || node.style.minWidth || node.style.height) { node.style.maxWidth = '100%'; node.style.minWidth = '0'; node.style.height = 'auto'; }
                }
            }
        } catch (error) {
            onFail(error);
        } finally {
            setBusy(false);
        }
    };
    return <div className="preview-stack">
        <Frame head={DOCX_STYLE} title={title} onReady={ready} onImage={onImage} />
        {busy && <div className="preview-cover"><Loading text="正在排版…" /></div>}
    </div>;
}

/** Word 列表的圆点常用 Symbol / Wingdings 字体里的私用区字符，手机上没有这些字体会显示成方框：换成普通符号。 */
const BULLETS = { '\uf0b7': '•', '\uf0a7': '▪', '\uf0d8': '➢', '\uf076': '❖', '\uf0fc': '✓', '\uf06e': '■', '\uf0a8': '◦', 'o': null };
function fixSymbolBullets(doc) {
    for (const sheet of doc.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        for (const rule of rules) {
            const content = rule.style?.content;
            if (!content || content === 'none' || content === 'normal') continue;
            const text = content.replace(/^"|"$/g, '');
            if (!/[\uf000-\uf0ff]/.test(text)) continue;
            // 浏览器把制表符序列化成「\9 」：换成空格；再按 CSS 字符串的规则写回去
            const swapped = text.replace(/[\uf000-\uf0ff]/g, ch => BULLETS[ch] || '•').replace(/\\9 ?/g, ' ').replace(/\t/g, ' ');
            rule.style.content = `"${swapped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
            rule.style.fontFamily = 'inherit';
        }
    }
}

function PptxView({ bytes, onFail, title, onImage }) {
    const [busy, setBusy] = useState(true);
    const ready = async doc => {
        try {
            const { init } = await import('pptx-preview');
            const host = doc.createElement('div');
            host.id = 'pptx';
            doc.body.appendChild(host);
            // 列表模式：所有幻灯片竖着排，在给定高度的框里上下滚动
            const width = Math.max(280, doc.documentElement.clientWidth - 24);
            const height = Math.max(200, doc.documentElement.clientHeight - 24);
            const previewer = init(host, { width, height, mode: 'list' });
            const copy = bytes.slice().buffer;
            await previewer.preview(copy);
        } catch (error) {
            onFail(error);
        } finally {
            setBusy(false);
        }
    };
    return <div className="preview-stack">
        <Frame head={PPTX_STYLE} title={title} onReady={ready} onImage={onImage} />
        {busy && <div className="preview-cover"><Loading text="正在排版…" /></div>}
    </div>;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function sheetTable(rows) {
    if (!rows.length) return '<p class="empty">这张表是空的</p>';
    const width = Math.min(Math.max(...rows.map(r => r.length)), MAX_COLS);
    const cell = value => {
        const text = value == null ? '' : String(value);
        const numeric = /^-?[\d,]+(\.\d+)?%?$/.test(text.trim()) && text.trim() !== '';
        return `<td${numeric ? ' class="n"' : ''}>${escapeHtml(text)}</td>`;
    };
    const pad = r => Array.from({ length: width }, (_, i) => r[i]);
    const head = `<thead><tr><th class="rn"></th>${pad(rows[0]).map(c => `<th>${c == null ? '' : escapeHtml(c)}</th>`).join('')}</tr></thead>`;
    const body = rows.slice(1).map((r, i) => `<tr><th class="rn">${i + 2}</th>${pad(r).map(cell).join('')}</tr>`).join('');
    return `<table>${head}<tbody>${body}</tbody></table>`;
}

function SheetView({ bytes, ext, title, setFooter, onFail }) {
    const parsed = useAsync(async () => {
        const XLSX = await import('xlsx');
        const book = ext === 'csv'
            ? XLSX.read(decodeText(bytes), { type: 'string', raw: true })
            : XLSX.read(bytes, { type: 'array', cellDates: true, dense: true });
        return book.SheetNames.slice(0, 20).map(name => {
            const all = XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, raw: false, defval: null, blankrows: false });
            const rows = all.slice(0, MAX_ROWS);
            return { name, html: sheetTable(rows), more: all.length > MAX_ROWS, rows: all.length, cols: Math.max(0, ...rows.map(r => r.length)) };
        });
    }, [bytes]);
    const [sheet, setSheet] = useState(0);
    const sheets = parsed.value || [];
    const current = sheets[Math.min(sheet, sheets.length - 1)];
    useEffect(() => { if (parsed.error) onFail(parsed.error); }, [parsed.error]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (!current) { setFooter(null); return; }
        setFooter(<div className="preview-sheetbar">
            {sheets.length > 1 && <div className="preview-tabs">{sheets.map((item, i) =>
                <button key={i} type="button" data-active={i === sheet} onClick={() => setSheet(i)}>{item.name}</button>)}</div>}
            <span className="preview-count">{current.more ? `只显示前 ${MAX_ROWS} 行（共 ${current.rows} 行），完整内容请下载` : `${Math.max(0, current.rows - 1)} 行 · ${current.cols} 列`}</span>
        </div>);
    }, [parsed.value, sheet]); // eslint-disable-line react-hooks/exhaustive-deps
    if (!current) return <Loading text="正在打开…" />;
    return <Frame key={sheet} head={SHEET_STYLE} title={current.name || title}
        onReady={doc => { doc.body.innerHTML = current.html; }} />;
}

function Loading({ text }) {
    return <div className="preview-empty"><JstLoader size={34} /><p>{text}</p></div>;
}

// ------------------------------------------------------------ 外壳
export default function FilePreview({ file, onClose }) {
    const ext = fileExt(file.name);
    const kind = fileKind(file.name, file.mime);
    const image = IMAGE_EXT.includes(ext);
    const supported = image || ext === 'pdf' || ext === 'docx' || ext === 'pptx' || SHEET_EXT.includes(ext) || TEXT_EXT.includes(ext);
    const [progress, setProgress] = useState(0);
    const [bytes, setBytes] = useState(null);
    const [error, setError] = useState('');
    const [footer, setFooter] = useState(null);
    const [viewer, openViewer] = useZoomViewer();
    const viewing = Boolean(viewer.props.children);

    useEffect(() => {
        if (!supported || image) return undefined;
        let alive = true;
        download(file.path, p => alive && setProgress(p))
            .then(data => { if (alive) setBytes(data); })
            .catch(err => { if (alive) setError(err.message || '文件没能下载下来。'); });
        return () => { alive = false; };
    }, [file.path]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (viewing) return undefined;   // 看图时由看图接管返回键
        const key = event => { if (event.key === 'Escape') onClose(); };
        const back = window.__jstBack;
        window.__jstBack = () => { onClose(); return true; };   // 安卓返回键先关预览
        window.addEventListener('keydown', key);
        return () => { window.removeEventListener('keydown', key); window.__jstBack = back; };
    }, [onClose, viewing]);

    const fail = err => {
        console.warn('preview failed', err);
        setError('这个文件没能在线打开，请下载后查看。');
    };
    const downloadButton = <a className="btn btn-gray btn-small preview-dl" href={fileUrl(file.path)} download={file.name}><Icon name="download" />下载</a>;
    let body;
    if (error) body = <div className="preview-empty"><span className="file-icon big" data-tone={kind.tone}><Icon name={kind.icon} /></span><p>{error}</p>{downloadButton}</div>;
    else if (!supported) body = <div className="preview-empty"><span className="file-icon big" data-tone={kind.tone}><Icon name={kind.icon} /></span>
        <p>{['doc', 'ppt'].includes(ext) ? '老版本的 Word、PPT 文件不能在线查看，' : '这种文件还不能在线查看，'}<br />下载后用手机上的 App 打开。</p>{downloadButton}</div>;
    else if (image) body = <div className="preview-image" onClick={() => openViewer([{ src: fileUrl(file.path, true), alt: file.name }])}>
        <img src={fileUrl(file.path, true)} alt={file.name} /></div>;
    else if (!bytes) body = <Loading text={progress ? `正在下载 ${progress}%` : '正在下载…'} />;
    else if (ext === 'pdf') body = <PdfView bytes={bytes} onImage={openViewer} onFail={fail} setFooter={setFooter} />;
    else if (ext === 'docx') body = <DocxView bytes={bytes} onImage={openViewer} onFail={fail} title={file.name} />;
    else if (ext === 'pptx') body = <PptxView bytes={bytes} onImage={openViewer} onFail={fail} title={file.name} />;
    else if (SHEET_EXT.includes(ext)) body = <SheetView bytes={bytes} ext={ext} title={file.name} setFooter={setFooter} onFail={fail} />;
    else body = <pre className="preview-text">{decodeText(bytes.slice(0, 400000))}{bytes.length > 400000 ? '\n\n…（后面还有，完整内容请下载）' : ''}</pre>;

    return <motion.div className="preview" initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 24 }} transition={softSpring}>
        <header className="preview-head glass glass-strong">
            <NavButton icon="back" label="返回" onClick={onClose} />
            <span className="file-icon small" data-tone={kind.tone}><Icon name={kind.icon} /></span>
            <div className="preview-title"><strong>{file.name}</strong><small>{kind.label} · {sizeText(file.size || 0)}</small></div>
            {downloadButton}
        </header>
        <div className="preview-body" data-frame={!error && bytes && (ext === 'docx' || ext === 'pptx' || SHEET_EXT.includes(ext)) ? 'true' : 'false'}>{body}</div>
        {!error && footer}
        {viewer}
    </motion.div>;
}
