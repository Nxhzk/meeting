# 部署到腾讯云（jstai.com.cn/jst-meeting/）

2026-12-02 起是两台北京轻量服务器，走内网：

| | AI网站服务器 `lhins-rneavzka` | Ubuntu-NwoJ `lhins-kzlusw3w` |
|---|---|---|
| 公网 / 内网 | 43.143.132.128 / 10.2.8.12 | 43.138.124.126 / 10.2.0.12 |
| 系统 | OpenCloudOS 9，宝塔 | Ubuntu 24.04 |
| 会议助手相关 | 只做入口：宝塔 nginx 的 HTTPS、证书、`/jst-meeting/` 和 `/jst-llm-…/` 转发到 10.2.0.12 | `jst-meeting`（gunicorn 127.0.0.1:18899）、`jst-wb2api`（127.0.0.1:7863/7864）、全部数据 |
| 同机其他服务（别碰） | jstai.com.cn 根站（捷士通管理系统前端） | 「捷士通 AI 内容生产工厂」（nginx :80 + ubuntu 用户 pm2 的 node :8787） |

Ubuntu-NwoJ 上用 `lan-proxy.sh` 建的 systemd-socket-proxyd 把 18899、17863、17864 开在内网地址上；
轻量防火墙只对 10.2.8.12/32 放行这三个端口（防火墙对内网也生效），公网访问不到。
AI网站服务器上旧的 `jst-meeting`、`jst-wb2api` 已停止并 disable，文件留着备回退；nginx 迁移前的配置是
`jst-meeting.conf.bak-migrate-20261202154754`。转写用阿里云百炼。

### 迁移到 Ubuntu-NwoJ 时和老服务器不一样的地方

- 会议助手的依赖锁定了 numpy 1.24.3，没有 Python 3.12 的包，所以跑在独立的 Python 3.11
  （`uv python install 3.11`，装在 `/opt/jst-meeting/python/`），venv 用它建；系统 Python 3.12 不动。
- 小助理脚本环境用系统的 `/usr/bin/python3.12`（`COMPANION_PYTHON`），公共库 `/opt/jst-meeting/pylib` 按 3.12 装。
- Ubuntu 24.04 默认禁止非特权用户命名空间，沙箱用的 bubblewrap 靠 `/etc/apparmor.d/jst-bwrap`（只给 `/usr/bin/bwrap` 放行 `userns`）。
- 系统包：`apt-get install --no-install-recommends python3.12-venv ffmpeg bubblewrap socat ripgrep fonts-noto-cjk libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libgdk-pixbuf-2.0-0 shared-mime-info libpq5 libgomp1 sqlite3`，
  装的时候加 `NEEDRESTART_MODE=l`，免得 needrestart 顺手重启同机的内容生产工厂。
- pip 镜像：服务本身用 mirrors.tencent.com；沙箱里（小助理装库）用 mirrors.aliyun.com。

发布新代码：把包传到 Ubuntu-NwoJ，解压替换 `/opt/jst-meeting/app`，`systemctl restart jst-meeting`。
`install.sh` 是给原来的 OpenCloudOS 写的（dnf、python3.11），不要在 Ubuntu-NwoJ 上直接跑。

| 文件 | 作用 |
|---|---|
| `install.sh` | 装系统库、建用户和目录、解压代码、建虚拟环境、装依赖、写 systemd 单元 |
| `meeting.env.example` | 环境变量模板，安装后在 `/etc/jst-meeting/meeting.env` |
| `jst-meeting.service` | gunicorn 的 systemd 单元，监听 `127.0.0.1:18899` |
| `create-admin.sh` | 创建管理员账号，随机初始密码只显示一次 |
| `setup-https.sh` | 申请证书、加 nginx 转发；`nginx -t` 失败自动还原 |
| `nginx-*.conf` | 上一条脚本用到的 nginx 片段 |

## 发布

1. 本机构建并打包：`npm --prefix frontend run build`，再把 `src templates static VERSION requirements.lock` 打成 `jst-meeting.tar.gz`（不含 `__pycache__`）。
2. 把代码包和本目录放到服务器，执行 `bash install.sh jst-meeting.tar.gz`。
3. 编辑 `/etc/jst-meeting/meeting.env`，填 `ALIYUN_ASR_API_KEY`（百炼 API Key）和 `S3_*`（COS）。
4. `bash create-admin.sh <用户名> <邮箱>`，`bash setup-https.sh`，`systemctl restart jst-meeting`。

升级只需重复第 1、2 步和 `systemctl restart jst-meeting`；数据库、录音、会话密钥在 `/var/lib/jst-meeting`，不会被覆盖。
上一版代码保留在 `/opt/jst-meeting/app.old`，需要回滚时把它改回 `app` 再重启。

## 模型设置

- 摘要：`cn:deepseek-v4.1-flash`，思考档位 `max`（`TEXT_MODEL_EXTRA_BODY`），上下文 1,000,000 tokens，输出上限 393,216 tokens。
  转写文本不截断，各类调用的输出预算默认取模型最大值；要调低就设 `SUMMARY_MAX_TOKENS` 等环境变量。
- 转写：阿里云百炼 `fun-asr`（中英、带说话人分离）。录音先传到 COS，再把预签名链接交给阿里云识别，识别完即删。
