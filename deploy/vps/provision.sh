#!/usr/bin/env bash
# One-time hardening + Docker setup for the dedicated Proofyr VPS (Ubuntu 26.04).
# Idempotent: safe to run again. Run as root:  bash provision.sh
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

echo "== packages"
apt-get update -q
apt-get -y -q upgrade
apt-get -y -q install docker.io docker-compose-v2 docker-buildx unattended-upgrades fail2ban ca-certificates curl jq

echo "== automatic security updates"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

echo "== ssh: keys only"
install -d -m 755 /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/10-proofyr-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
MaxAuthTries 4
X11Forwarding no
EOF
sshd -t
systemctl reload ssh || systemctl reload sshd

echo "== fail2ban (ssh)"
cat >/etc/fail2ban/jail.d/proofyr-sshd.conf <<'EOF'
[sshd]
enabled = true
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

echo "== docker"
mkdir -p /etc/docker
cat >/etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" },
  "live-restore": true,
  "no-new-privileges": true
}
EOF
systemctl enable --now docker
systemctl restart docker

echo "== layout"
install -d -m 700 /opt/proofyr
install -d -m 755 /var/proofyr-work

echo "== done"
docker --version
docker compose version
sshd -T | grep -Ei '^(passwordauthentication|permitrootlogin)'
