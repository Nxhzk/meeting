"""小助理的页面接口：/api/assistant/*"""
import json
import queue
import re
import time

from flask import Blueprint, Response, jsonify, request, stream_with_context
from flask_login import current_user, login_required

from src.models.companion import CompanionMessage
from src.services.companion import credits, hub, service, workspace

companion_bp = Blueprint('companion', __name__, url_prefix='/api/assistant')
PAGE = 40
HEARTBEAT = 10          # 心跳：页面断开后最多 10 秒就能发现，及时让出线程（nginx 180 秒没数据也会断开）
STREAM_LIFETIME = 600   # 事件流 10 分钟主动断开，让页面重连，避免僵死连接一直占着线程


_CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]')


def _json(data, status=200):
    response = jsonify(data)
    response.headers['Cache-Control'] = 'no-store'
    return response, status


def _messages(before=None):
    query = CompanionMessage.query.filter_by(user_id=current_user.id)
    if before:
        query = query.filter(CompanionMessage.id < before)
    rows = query.order_by(CompanionMessage.id.desc()).limit(PAGE + 1).all()
    return [service.message_json(m) for m in reversed(rows[:PAGE])], (rows[PAGE - 1].id if len(rows) > PAGE else None)


@companion_bp.get('/state')
@login_required
def state():
    service.ensure_brief(current_user.id)
    # 先取快照再查消息：回复如果在这之间结束，消息里已经有它，页面按回复编号去重
    with hub.guard(current_user.id):
        live = service.live_snapshot(current_user.id)
    messages, more = _messages()
    return _json({'messages': messages, 'more': more, 'running': live is not None, 'live': live,
                  'unread': service.unread_count(current_user.id), 'credits': credits.get()})


@companion_bp.get('/messages')
@login_required
def messages():
    rows, more = _messages(request.args.get('before', type=int))
    return _json({'messages': rows, 'more': more})


@companion_bp.post('/messages')
@login_required
def send():
    data = request.get_json(silent=True) or {}
    text = data.get('text') if isinstance(data, dict) else None
    client_id = data.get('client_id') if isinstance(data, dict) else None
    if not isinstance(client_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,64}', client_id):
        client_id = None
    if text is None:
        text = ''
    if isinstance(text, str):
        text = _CONTROL.sub('', text)   # 看不见的控制字符（\0 等）不算内容，也不送给模型
    ids = data.get('attachments') if isinstance(data, dict) else None
    ids = ids if isinstance(ids, list) else []
    if len(ids) > workspace.MAX_FILES_PER_MESSAGE:
        return _json({'error': f'一条消息最多带 {workspace.MAX_FILES_PER_MESSAGE} 个附件。'}, 400)
    attachments = []
    for attachment_id in ids:
        item = workspace.attachment(current_user.id, attachment_id)
        if item is None:
            return _json({'error': '有附件找不到了，请重新选择。'}, 400)
        if all(a['id'] != item['id'] for a in attachments):
            attachments.append(item)
    if not isinstance(text, str) or (not text.strip() and not attachments):
        return _json({'error': '说点什么吧。'}, 400)
    if len(text) > 4000:
        return _json({'error': '一条消息最多 4000 字。'}, 400)
    try:
        message = service.send(current_user.id, text, client_id, attachments=attachments)
    except service.Busy as exc:
        return _json({'error': str(exc)}, 409)
    except Exception as exc:
        from src.services.meeting_assistant.runner import AssistantUnavailable
        if isinstance(exc, AssistantUnavailable):
            return _json({'error': str(exc)}, 503)
        raise
    return _json({'message': service.message_json(message)}, 201)


@companion_bp.post('/attachments')
@login_required
def upload_attachment():
    """上传一个附件到小助理工作区，返回编号；发消息时带上编号。"""
    upload = request.files.get('file')
    if upload is None or not upload.filename:
        return _json({'error': '没有收到文件。'}, 400)
    try:
        item = workspace.save_attachment(current_user.id, upload.filename, upload.stream)
    except workspace.WorkspaceError as error:
        return _json({'error': str(error)}, 400)
    return _json({'attachment': item}, 201)


@companion_bp.get('/files')
@login_required
def download_file():
    """下载工作区里的文件：附件、成果文件。只能是自己的工作区。"""
    from flask import send_file
    real = workspace.resolve(current_user.id, request.args.get('path'))
    if real is None or not real.is_file():
        return _json({'error': '文件不存在，可能已经清空了。'}, 404)
    inline = request.args.get('inline') == '1' and (workspace.describe(current_user.id, str(real))['mime'].startswith('image/'))
    response = send_file(real, as_attachment=not inline, download_name=real.name, max_age=0)
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    if not inline:
        response.headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
    return response


@companion_bp.get('/preview')
@login_required
def preview_file():
    """在线查看工作区里的文件：PDF 渲染成图片、Word 转网页、表格转表格、PPT 列文字。"""
    from src.services.companion import preview
    try:
        return _json({'preview': preview.build(current_user.id, request.args.get('path'))})
    except preview.PreviewError as error:
        return _json({'error': str(error)}, 422)


@companion_bp.get('/preview/page')
@login_required
def preview_page():
    from flask import send_file
    from src.services.companion import preview
    page = preview.page_path(current_user.id, request.args.get('path'), request.args.get('n', type=int) or 0)
    if page is None:
        return _json({'error': '这一页还没准备好。'}, 404)
    response = send_file(page, mimetype='image/png', max_age=0)
    response.headers['Cache-Control'] = 'private, max-age=3600'
    return response


@companion_bp.post('/transcribe')
@login_required
def transcribe():
    """语音输入：按住说话录下的一段短语音 → 文字（放进输入框，用户确认后再发）。"""
    from src.services import voice_input
    try:
        text = voice_input.transcribe(current_user.id, request.get_data(cache=False), request.mimetype)
    except voice_input.VoiceInputError as error:
        return _json({'error': str(error)}, 400)
    return _json({'text': text})


@companion_bp.post('/stop')
@login_required
def stop():
    return _json({'stopped': bool(service.stop(current_user.id))})


@companion_bp.post('/clear')
@login_required
def clear():
    try:
        service.clear(current_user.id)
    except service.Busy as exc:
        return _json({'error': str(exc)}, 409)
    return _json({'cleared': True})


@companion_bp.post('/read')
@login_required
def read():
    service.mark_read(current_user.id)
    return _json({'unread': 0})


@companion_bp.get('/credits')
@login_required
def get_credits():
    return _json({'credits': credits.get(force=request.args.get('force') == '1')})


@companion_bp.get('/notifications')
@login_required
def notifications():
    """安卓 App 后台定时拉取：since 之后小助理主动发的消息。"""
    since = request.args.get('since', 0, type=int)
    rows = (CompanionMessage.query.filter(CompanionMessage.user_id == current_user.id,
                                          CompanionMessage.role == 'assistant', CompanionMessage.kind == 'proactive',
                                          CompanionMessage.id > since)
            .order_by(CompanionMessage.id).limit(10).all())
    latest = CompanionMessage.query.filter_by(user_id=current_user.id).order_by(CompanionMessage.id.desc()).first()
    return _json({'messages': [{'id': m.id, 'text': m.content[:300], 'read': m.read_at is not None} for m in rows],
                  'latest_id': latest.id if latest else 0})


@companion_bp.get('/events')
@login_required
def events():
    """SSE：流式回复、工具调用、主动消息、积分变化。每个页面一条。"""
    user_id = current_user.id
    # 订阅和取快照放在一起：快照之后的每个事件都会进这条流，不重复也不缺
    with hub.guard(user_id):
        q = hub.subscribe(user_id)
        live = service.live_snapshot(user_id)

    def stream():
        started = time.time()
        try:
            yield 'retry: 3000\n\n'
            yield _sse('hello', {'running': live is not None, 'live': live})
            while time.time() - started < STREAM_LIFETIME:
                try:
                    item = q.get(timeout=HEARTBEAT)
                except queue.Empty:
                    yield ': ping\n\n'
                    continue
                if item is hub.RESET:
                    return      # 页面读得太慢丢了事件：断开，页面会自动重连并拿到新的快照
                if item is hub.BYE:
                    # 同一个人开的页面太多或服务器上的事件流太多：让出位置，页面回到前台时再连
                    yield _sse('bye', {})
                    return
                yield _sse(item['event'], item['data'])
        finally:
            hub.unsubscribe(user_id, q)

    response = Response(stream_with_context(stream()), mimetype='text/event-stream')
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Accel-Buffering'] = 'no'
    return response


def _sse(event, data):
    return f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n'
