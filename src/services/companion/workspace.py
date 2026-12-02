"""小助理工作区：每个用户一个目录，放附件、读附件时的中间文件、小助理自己装的库和成果文件。

- attachments/<编号>/<原文件名>：用户随消息发来的附件；
- outputs/：小助理做给用户的成果文件（约定位置，工作区里任何文件都能作为成果文件交出）；
- .venv/：这位用户自己的 Python 环境（服务器预装的公共库挂在后面，自己装的库在这里、优先）；
- 其余随小助理自己安排。

不限大小；清空对话时整个删掉。见 docs/adr/0003。
"""
import mimetypes
import os
import re
import shutil
import subprocess
import uuid
from pathlib import Path

MAX_FILES_PER_MESSAGE = 5
MAX_FILE_BYTES = 30 * 1024 * 1024
ATTACHMENTS = 'attachments'
OUTPUTS = 'outputs'

_UNSAFE = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')
_ID = re.compile(r'^[0-9a-f]{12}$')


class WorkspaceError(ValueError):
    pass


def root():
    configured = (os.environ.get('COMPANION_WORKSPACE_ROOT') or '').strip()
    if configured:
        return Path(configured)
    upload = os.environ.get('UPLOAD_FOLDER') or '/data/uploads'
    return Path(upload).parent / 'companion-workspaces'


def path(user_id, create=True):
    folder = root() / str(int(user_id))
    if create:
        for sub in ('', ATTACHMENTS, OUTPUTS):
            (folder / sub).mkdir(parents=True, exist_ok=True)
    return folder


def shared_lib():
    """服务器预装的公共 Python 库目录（pip install --target 装的，含 pip 自己）；没配就没有。"""
    configured = (os.environ.get('COMPANION_PYLIB') or '').strip()
    return configured or None


def base_python():
    """建用户环境用的 Python：解析成真实路径（中间的链接可能在沙箱读不到的目录里）。"""
    python = (os.environ.get('COMPANION_PYTHON') or '').strip() or shutil.which('python3') or 'python3'
    return str(Path(shutil.which(python) or python).resolve())


def ensure_venv(user_id):
    """这位用户自己的 Python 环境：公共库用 .pth 挂进来，自己装的库进这里、优先于公共库（清空对话时一起删）。"""
    venv = path(user_id) / '.venv'
    if not (venv / 'bin' / 'python').exists():
        subprocess.run([base_python(), '-m', 'venv', '--without-pip', str(venv)],
                       check=True, timeout=60, capture_output=True)
    lib = shared_lib()
    if lib:
        for site in venv.glob('lib/python*/site-packages'):
            pth = site / 'zz-shared.pth'
            if not pth.exists() or pth.read_text().strip() != lib:
                pth.write_text(lib + '\n')
    return venv


def clear(user_id):
    shutil.rmtree(path(user_id, create=False), ignore_errors=True)


def clean_name(name):
    name = _UNSAFE.sub('_', os.path.basename(str(name or '').replace('\\', '/'))).strip().strip('.')
    if not name:
        name = 'file'
    stem, ext = os.path.splitext(name)
    return stem[:100] + ext[:20]


def save_attachment(user_id, filename, stream):
    """保存一个附件，超过大小上限就删掉并报错。返回附件信息。"""
    attachment_id = uuid.uuid4().hex[:12]
    name = clean_name(filename)
    folder = path(user_id) / ATTACHMENTS / attachment_id
    folder.mkdir(parents=True)
    target = folder / name
    size = 0
    try:
        with open(target, 'wb') as out:
            while True:
                chunk = stream.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_FILE_BYTES:
                    raise WorkspaceError(f'单个附件不能超过 {MAX_FILE_BYTES // 1024 // 1024}MB。')
                out.write(chunk)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    if size == 0:
        shutil.rmtree(folder, ignore_errors=True)
        raise WorkspaceError('这个文件是空的。')
    return describe(user_id, f'{ATTACHMENTS}/{attachment_id}/{name}', attachment_id=attachment_id)


def attachment(user_id, attachment_id):
    """按编号找到已上传的附件。"""
    if not isinstance(attachment_id, str) or not _ID.match(attachment_id):
        return None
    folder = path(user_id, create=False) / ATTACHMENTS / attachment_id
    files = [f for f in folder.iterdir() if f.is_file()] if folder.is_dir() else []
    if not files:
        return None
    return describe(user_id, f'{ATTACHMENTS}/{attachment_id}/{files[0].name}', attachment_id=attachment_id)


def resolve(user_id, relative):
    """工作区内的相对路径 → 真实路径；越出工作区（.. 或链接）返回 None。"""
    base = path(user_id, create=False).resolve()
    text = str(relative or '').strip()
    if not text:
        return None
    candidate = Path(text)
    if not candidate.is_absolute():
        candidate = base / candidate
    try:
        real = candidate.resolve()
    except (OSError, RuntimeError):
        return None
    if real != base and base not in real.parents:
        return None
    return real


def relative(user_id, real):
    return str(Path(real).relative_to(path(user_id, create=False).resolve()))


def describe(user_id, rel, attachment_id=None):
    real = resolve(user_id, rel)
    if real is None or not real.is_file():
        raise WorkspaceError(f'工作区里没有这个文件：{rel}')
    mime = mimetypes.guess_type(real.name)[0] or 'application/octet-stream'
    info = {'path': relative(user_id, real), 'name': real.name, 'size': real.stat().st_size, 'mime': mime}
    if attachment_id:
        info['id'] = attachment_id
    return info


def size_text(size):
    if size >= 1024 * 1024:
        return f'{size / 1024 / 1024:.1f}MB'
    if size >= 1024:
        return f'{size / 1024:.0f}KB'
    return f'{size}B'


def kind_text(mime, name):
    ext = os.path.splitext(name)[1].lower()
    if mime.startswith('image/'):
        return '图片'
    return {'.pdf': 'PDF', '.doc': 'Word', '.docx': 'Word', '.xls': 'Excel', '.xlsx': 'Excel', '.csv': 'CSV 表格',
            '.ppt': 'PPT', '.pptx': 'PPT', '.txt': '文本', '.md': '文本', '.zip': '压缩包'}.get(ext, ext.lstrip('.').upper() or '文件')


def prompt_lines(attachments):
    """告诉小助理这条消息带了哪些附件、放在工作区的哪里。"""
    if not attachments:
        return ''
    lines = [f'[附件] 用户随这条消息发来 {len(attachments)} 个附件，已放在你的工作区（当前目录）：']
    for item in attachments:
        lines.append(f"- {item['path']}（{kind_text(item['mime'], item['name'])}，{size_text(item['size'])}）")
    lines.append('怎么读见 skill「assistant-companion」里「附件」一节。')
    return '\n'.join(lines)
