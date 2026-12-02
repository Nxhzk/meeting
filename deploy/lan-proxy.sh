#!/bin/bash
# 在会议助手所在的 Ubuntu-NwoJ（内网 10.2.0.12）上执行：把只绑 127.0.0.1 的服务开到内网，给 AI网站服务器的 nginx 转发。
# 用 systemd-socket-proxyd，转发后程序看到的对端仍是 127.0.0.1，meeting.env 里的 TRUSTED_PROXIES=127.0.0.1 不用改。
# 轻量服务器防火墙对内网也生效：还要在控制台/API 放行 TCP 18899、17863、17864，来源只填 10.2.8.12/32。
set -euo pipefail
LAN=${LAN:-10.2.0.12}
mk() { # 名字 内网端口 本机端口
cat > /etc/systemd/system/$1.socket <<U
[Unit]
Description=内网入口 $LAN:$2 -> 127.0.0.1:$3
[Socket]
ListenStream=$LAN:$2
FreeBind=true
[Install]
WantedBy=sockets.target
U
cat > /etc/systemd/system/$1.service <<U
[Unit]
Description=内网转发 $LAN:$2 -> 127.0.0.1:$3
Requires=$1.socket
After=$1.socket
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:$3
DynamicUser=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
U
}
mk jst-meeting-lan 18899 18899
mk jst-wb2api-lan-api 17864 7864
mk jst-wb2api-lan-panel 17863 7863
systemctl daemon-reload
systemctl enable --now jst-meeting-lan.socket jst-wb2api-lan-api.socket jst-wb2api-lan-panel.socket
