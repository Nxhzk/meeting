"""安卓 App 内自动更新：App 打开时取 /app/version.json，有新版本就下载 /app/<安装包>.apk 安装。

安装包和 version.json 放在 APP_RELEASE_DIR（默认 <数据目录>/app-release），发版时由部署脚本上传：
  {"versionCode": 8, "versionName": "1.7", "file": "jst-meeting-1.7.apk", "sha256": "...",
   "size": 12345678, "notes": "小助理能收附件了", "minVersionCode": 0}
不需要登录（App 可能还没登录就要检查）；安装包本身没有密钥，签名由安卓校验。
"""
import json
import os
import re
from pathlib import Path

from flask import Blueprint, abort, jsonify, send_file

app_release_bp = Blueprint('app_release', __name__, url_prefix='/app')
_APK = re.compile(r'^[A-Za-z0-9._-]+\.apk$')


def _root():
    configured = (os.environ.get('APP_RELEASE_DIR') or '').strip()
    if configured:
        return Path(configured)
    return Path(os.environ.get('UPLOAD_FOLDER') or '/data/uploads').parent / 'app-release'


@app_release_bp.get('/version.json')
def version():
    path = _root() / 'version.json'
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        data = {}
    response = jsonify(data)
    response.headers['Cache-Control'] = 'no-store'
    return response


@app_release_bp.get('/<name>')
def package(name):
    if not _APK.match(name):
        abort(404)
    path = _root() / name
    if not path.is_file():
        abort(404)
    return send_file(path, mimetype='application/vnd.android.package-archive', as_attachment=True,
                     download_name=name, max_age=0)
