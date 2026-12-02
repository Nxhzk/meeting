"""在线查看工作区里的文件（附件、成果文件），不用下载、不用装新 App。

- PDF：服务器把每一页渲染成图片（手机 WebView 打不开 PDF）；
- Word（docx）：转成 HTML，页面放进禁用脚本的 iframe 里显示；
- Excel（xlsx）/ CSV：转成表格（每张表最多 MAX_ROWS 行、MAX_COLS 列）；
- PPT（pptx）：按页列出文字；
- 文本（txt、md、json 等）：直接显示；
- 其他格式：提示下载。

文件来自用户和小助理，可能是畸形或恶意的：解析在单独的子进程里做（公共库那套 Python），
有超时和内存上限，同一时间只做一个。结果缓存在工作区 .preview/ 下，清空对话时一起删。
"""
import hashlib
import json
import os
import resource
import shutil
import subprocess
import threading
from pathlib import Path

from src.services.companion import workspace

TEXT_EXT = {'.txt', '.md', '.json', '.log', '.xml', '.yaml', '.yml', '.py', '.js', '.html', '.htm', '.ini', '.conf'}
CONVERT_EXT = {'.pdf', '.docx', '.xlsx', '.xlsm', '.csv', '.pptx'}
IMAGE_EXT = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'}
MAX_TEXT = 200_000
MAX_PAGES = 200
TIMEOUT = 90
MEMORY = 1024 * 1024 * 1024

_lock = threading.Semaphore(1)


class PreviewError(RuntimeError):
    pass


# 在子进程里运行：argv = [源文件, 输出目录, 最多页数]
_SCRIPT = r'''
import html, json, os, sys
src, out, max_pages = sys.argv[1], sys.argv[2], int(sys.argv[3])
ext = os.path.splitext(src)[1].lower()
MAX_ROWS, MAX_COLS = 500, 50
def esc(v):
    if v is None: return ''
    if isinstance(v, float) and v.is_integer(): v = int(v)
    return html.escape(str(v))
def table(rows):
    body = ''.join('<tr>' + ''.join(f'<td>{esc(c)}</td>' for c in r[:MAX_COLS]) + '</tr>' for r in rows)
    return f'<table>{body}</table>'
meta = {}
if ext == '.pdf':
    import pymupdf
    doc = pymupdf.open(src)
    n = min(doc.page_count, max_pages)
    for i in range(n):
        page = doc[i]
        zoom = min(2.0, 1600 / max(page.rect.width, 1))
        page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom)).save(os.path.join(out, f'page-{i + 1}.png'))
    meta = {'kind': 'pages', 'pages': n, 'total': doc.page_count}
elif ext == '.docx':
    import mammoth
    with open(src, 'rb') as f:
        result = mammoth.convert_to_html(f)
    open(os.path.join(out, 'content.html'), 'w', encoding='utf-8').write(result.value)
    meta = {'kind': 'html'}
elif ext in ('.xlsx', '.xlsm'):
    import openpyxl
    wb = openpyxl.load_workbook(src, read_only=True, data_only=True)
    sheets = []
    for ws in wb.worksheets[:20]:
        rows, more = [], False
        for i, r in enumerate(ws.iter_rows(values_only=True)):
            if i >= MAX_ROWS: more = True; break
            rows.append(list(r))
        while rows and all(c is None for c in rows[-1]): rows.pop()
        sheets.append({'name': ws.title, 'html': table(rows), 'more': more})
    meta = {'kind': 'sheets', 'sheets': sheets}
elif ext == '.csv':
    import csv
    raw = open(src, 'rb').read()
    for enc in ('utf-8-sig', 'gb18030'):
        try: text = raw.decode(enc); break
        except UnicodeDecodeError: continue
    rows = []
    for i, r in enumerate(csv.reader(text.splitlines())):
        if i >= MAX_ROWS: break
        rows.append(r)
    meta = {'kind': 'sheets', 'sheets': [{'name': os.path.basename(src), 'html': table(rows), 'more': i >= MAX_ROWS if rows else False}]}
elif ext == '.pptx':
    import pptx
    deck = pptx.Presentation(src)
    slides = []
    for i, slide in enumerate(deck.slides):
        if i >= max_pages: break
        lines = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                lines += [p.text for p in shape.text_frame.paragraphs if p.text.strip()]
            if getattr(shape, 'has_table', False) and shape.has_table:
                lines += [' | '.join(c.text for c in row.cells) for row in shape.table.rows]
        slides.append(lines)
    meta = {'kind': 'slides', 'slides': slides}
json.dump(meta, open(os.path.join(out, 'meta.json'), 'w', encoding='utf-8'), ensure_ascii=False)
'''


def _limits():
    # 内存上限在 Linux（服务器）上生效；macOS 不支持限制虚拟内存，跳过
    for kind, value in ((resource.RLIMIT_AS, MEMORY), (resource.RLIMIT_CPU, TIMEOUT)):
        try:
            resource.setrlimit(kind, (value, value))
        except (ValueError, OSError):
            pass
    os.nice(5)


def _cache_dir(user_id, real):
    stat = real.stat()
    key = hashlib.sha1(f'{workspace.relative(user_id, real)}|{stat.st_size}|{stat.st_mtime_ns}'.encode()).hexdigest()[:16]
    return workspace.path(user_id) / '.preview' / key


def _read_text(real):
    raw = real.read_bytes()[:MAX_TEXT * 3]
    for encoding in ('utf-8-sig', 'gb18030'):
        try:
            return raw.decode(encoding)[:MAX_TEXT]
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', errors='replace')[:MAX_TEXT]


def build(user_id, rel):
    """返回预览信息（JSON 可序列化）。PDF 的页面图片用 page_path 取。"""
    real = workspace.resolve(user_id, rel)
    if real is None or not real.is_file():
        raise PreviewError('文件不存在，可能已经清空了。')
    ext = real.suffix.lower()
    info = workspace.describe(user_id, str(real))
    if ext in IMAGE_EXT:
        return {**info, 'kind': 'image'}
    if ext in TEXT_EXT:
        text = _read_text(real)
        return {**info, 'kind': 'text', 'text': text, 'more': real.stat().st_size > len(text.encode('utf-8'))}
    if ext not in CONVERT_EXT:
        return {**info, 'kind': 'none'}
    cache = _cache_dir(user_id, real)
    meta_file = cache / 'meta.json'
    if not meta_file.exists():
        with _lock:
            if not meta_file.exists():
                _convert(real, cache)
    meta = json.loads(meta_file.read_text(encoding='utf-8'))
    if meta.get('kind') == 'html':
        meta['html'] = (cache / 'content.html').read_text(encoding='utf-8')
    return {**info, **meta}


def _convert(real, cache):
    tmp = cache.with_name(cache.name + '.tmp')
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    lib = workspace.shared_lib()
    script = (f'import sys; sys.path.insert(0, {lib!r})\n' if lib else '') + _SCRIPT
    try:
        result = subprocess.run([workspace.base_python(), '-I', '-c', script, str(real), str(tmp), str(MAX_PAGES)],
                                capture_output=True, timeout=TIMEOUT, preexec_fn=_limits, cwd=tmp,
                                env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': str(tmp)})
    except subprocess.TimeoutExpired:
        shutil.rmtree(tmp, ignore_errors=True)
        raise PreviewError('文件太大或太复杂，在线打开超时了，请下载后查看。')
    if result.returncode != 0 or not (tmp / 'meta.json').exists():
        shutil.rmtree(tmp, ignore_errors=True)
        raise PreviewError('这个文件没能在线打开，请下载后查看。')
    shutil.rmtree(cache, ignore_errors=True)
    tmp.rename(cache)


def page_path(user_id, rel, number):
    """PDF 第 number 页的图片（先 build 过）。"""
    real = workspace.resolve(user_id, rel)
    if real is None or not real.is_file():
        return None
    page = _cache_dir(user_id, real) / f'page-{int(number)}.png'
    return page if page.is_file() else None
