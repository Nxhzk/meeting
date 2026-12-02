"""用 MinerU（上海人工智能实验室 OpenDataLab）在线 API 把文档解析成 Markdown。

在服务器上调用，token（MINERU_API_TOKEN）不进小助理的沙箱。文件会上传到 MinerU 的服务器，
这是用户同意的（见 docs/adr/0003）。

- 有 token：精准解析接口（单个文件 200MB、200 页以内，每天 1000 页优先额度）；
- 没有 token、token 失效或额度用完：改走不需要 token 的轻量接口（10MB、20 页以内，按 IP 限流）；
- 都不行就报错，由小助理自己写脚本读。

结果写回工作区 parsed/<文件名>/：full.md 和里面引用的图片。
"""
import io
import logging
import os
import shutil
import time
import zipfile
from pathlib import Path

import httpx

logger = logging.getLogger(__name__)

BASE = 'https://mineru.net'
SUPPORTED = {'.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx',
             '.png', '.jpg', '.jpeg', '.jp2', '.webp', '.gif', '.bmp'}
LIGHT_SUPPORTED = {'.pdf', '.docx', '.pptx', '.xlsx', '.png', '.jpg', '.jpeg', '.jp2', '.webp', '.gif', '.bmp'}
LIGHT_MAX_BYTES = 10 * 1024 * 1024
POLL_SECONDS = 3
WAIT_SECONDS = 15 * 60


class ParseError(RuntimeError):
    pass


def _token():
    return (os.environ.get('MINERU_API_TOKEN') or '').strip()


def _client():
    return httpx.Client(timeout=httpx.Timeout(60, connect=15), follow_redirects=True)


def _check(response, what):
    if response.status_code >= 400:
        raise ParseError(f'{what}失败（HTTP {response.status_code}）')
    data = response.json()
    if data.get('code') not in (0, None):
        raise ParseError(f"{what}失败：{data.get('msg') or data.get('code')}")
    return data.get('data') or {}


def _precise(client, source):
    headers = {'Authorization': f'Bearer {_token()}'}
    data = _check(client.post(f'{BASE}/api/v4/file-urls/batch', headers=headers,
                              json={'files': [{'name': source.name, 'data_id': 'jst'}], 'model_version': 'vlm'}),
                  '申请上传')
    batch, upload = data['batch_id'], data['file_urls'][0]
    with open(source, 'rb') as handle:
        # 预签名地址：不能带 Content-Type，否则签名对不上（403）；httpx 传 content 时不会加
        put = client.put(upload, content=handle.read())
    if put.status_code >= 400:
        raise ParseError(f'上传失败（HTTP {put.status_code}）')
    deadline = time.monotonic() + WAIT_SECONDS
    while time.monotonic() < deadline:
        time.sleep(POLL_SECONDS)
        result = _check(client.get(f'{BASE}/api/v4/extract-results/batch/{batch}', headers=headers), '查询进度')
        item = (result.get('extract_result') or [{}])[0]
        if item.get('state') == 'done':
            return 'zip', item['full_zip_url']
        if item.get('state') == 'failed':
            raise ParseError(f"解析失败：{item.get('err_msg') or '未知原因'}")
    raise ParseError('解析超时')


def _light(client, source):
    if source.suffix.lower() not in LIGHT_SUPPORTED:
        raise ParseError(f'轻量接口不支持 {source.suffix} 格式')
    if source.stat().st_size > LIGHT_MAX_BYTES:
        raise ParseError('轻量接口只能解析 10MB 以内的文件')
    data = _check(client.post(f'{BASE}/api/v1/agent/parse/file', json={'file_name': source.name}), '申请上传')
    task, upload = data['task_id'], data['file_url']
    with open(source, 'rb') as handle:
        put = client.put(upload, content=handle.read())
    if put.status_code >= 400:
        raise ParseError(f'上传失败（HTTP {put.status_code}）')
    deadline = time.monotonic() + WAIT_SECONDS
    while time.monotonic() < deadline:
        time.sleep(POLL_SECONDS)
        item = _check(client.get(f'{BASE}/api/v1/agent/parse/{task}'), '查询进度')
        if item.get('state') == 'done':
            return 'md', item['markdown_url']
        if item.get('state') == 'failed':
            raise ParseError(f"解析失败：{item.get('err_msg') or '未知原因'}")
    raise ParseError('解析超时')


def _save(client, kind, url, target):
    response = client.get(url)
    if response.status_code >= 400:
        raise ParseError(f'下载解析结果失败（HTTP {response.status_code}）')
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)
    if kind == 'md':
        (target / 'full.md').write_bytes(response.content)
        return
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        for member in archive.infolist():
            name = member.filename
            # 只要 Markdown 和它引用的图片；路径不许越出目标目录
            if member.is_dir() or not (name == 'full.md' or name.startswith('images/')):
                continue
            dest = (target / name).resolve()
            if target.resolve() not in dest.parents:
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(archive.read(member))
    if not (target / 'full.md').exists():
        raise ParseError('解析结果里没有 full.md')


def parse(source: Path, target: Path):
    """解析 source，结果写到 target/full.md。返回 {'engine', 'note'}。"""
    if source.suffix.lower() not in SUPPORTED:
        raise ParseError(f'MinerU 不支持 {source.suffix or "这种"} 格式，请自己写脚本读。')
    problems = []
    with _client() as client:
        if _token():
            try:
                _save(client, *_precise(client, source), target)
                return {'engine': 'MinerU 精准解析'}
            except (ParseError, httpx.HTTPError, KeyError, ValueError) as error:
                logger.warning('MinerU precise parse failed for %s: %s', source.name, error)
                problems.append(f'精准解析：{error}')
        try:
            _save(client, *_light(client, source), target)
            return {'engine': 'MinerU 轻量解析', 'note': '；'.join(problems) or None}
        except (ParseError, httpx.HTTPError, KeyError, ValueError) as error:
            logger.warning('MinerU light parse failed for %s: %s', source.name, error)
            problems.append(f'轻量解析：{error}')
    raise ParseError('MinerU 没能解析这个文件（' + '；'.join(problems) + '），请自己写脚本读。')
