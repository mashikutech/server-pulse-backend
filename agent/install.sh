#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 && $# == 5 ]] || { echo 'Usage as root: bash install.sh USER HTTPS_BASE_URL PM2_HOME NODE_PATH PM2_PATH'; exit 1; }
user=$1
[[ $user =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ && $2 =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/api)?/?$ ]]
for path in "$3" "$4" "$5"; do [[ $path =~ ^/[a-zA-Z0-9_./-]+$ ]]; done
[[ -x $4 && -x $5 && -S $3/rpc.sock ]] || { echo 'Check executable paths and running PM2 socket'; exit 1; }
[[ ! -e /etc/serverpulse-agent.conf && ! -e /var/lib/serverpulse/agent.token && ! -e /etc/systemd/system/serverpulse-agent.service ]] || { echo 'Existing installation detected'; exit 1; }
install -d -m755 /opt/serverpulse-agent
install -m644 index.js monitor.js logs.js http.js /opt/serverpulse-agent/
install -d -m700 -o "$user" /var/lib/serverpulse
read -rsp 'One-time enrollment token: ' key
echo
printf '%s' "$key" | runuser -u "$user" -- env SP_API="$2" "$4" /opt/serverpulse-agent/index.js enroll
unset key
umask 077
cat >/etc/serverpulse-agent.conf <<CONF
SP_API=$2
PM2_HOME=$3
PM2_BIN=$5
PATH=$(dirname "$4"):/usr/local/bin:/usr/bin:/bin
SP_CONTROLS=false
SP_LOGS=false
CONF
sed -e "s/^User=.*/User=$user/" -e "s|^ExecStart=/usr/bin/node |ExecStart=$4 |" serverpulse-agent.service >/etc/systemd/system/serverpulse-agent.service
chmod 644 /etc/systemd/system/serverpulse-agent.service
systemctl daemon-reload
systemctl enable --now serverpulse-agent
