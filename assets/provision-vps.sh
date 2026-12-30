#!/bin/bash
set -Eeuo pipefail
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

# 2026-10-21: dedicated loopback service only. Never edit SSH, firewall, VPN or
# distro tinyproxy configuration. Existing byte-identical deployments are reused.
stage() { printf 'CODEX_COMPANION_PROVISION_V1 {"event":"stage","stage":"%s"}\n' "$1"; }
fail() { printf 'CODEX_COMPANION_PROVISION_V1 {"event":"error","code":"%s"}\n' "$1"; exit 1; }
result() { printf 'CODEX_COMPANION_PROVISION_V1 {"event":"result","status":"%s"}\n' "$1"; }
trap 'fail SERVICE_FAILED' ERR

CONFIG_DIR=/etc/codex-http-proxy
CONFIG_FILE=/etc/codex-http-proxy/tinyproxy.conf
UNIT_FILE=/etc/systemd/system/codex-http-proxy.service
SERVICE=codex-http-proxy.service
LOCK_DIR=/run/codex-companion-provision.lock
LOCK_HELD=0
cleanup() { if [[ "$LOCK_HELD" == 1 ]]; then rmdir "$LOCK_DIR" 2>/dev/null || true; fi; }
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

CONFIG=$(cat <<'CONF'
Port 8899
Listen 127.0.0.1
Timeout 600
Allow 127.0.0.1
MaxClients 64
ConnectPort 443
LogLevel Warning
ViaProxyName "codex-http-proxy"
CONF
)
UNIT=$(cat <<'UNIT'
[Unit]
Description=Loopback HTTP proxy for Codex over SSH
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
ExecStart=/usr/bin/tinyproxy -d -c /etc/codex-http-proxy/tinyproxy.conf
Restart=on-failure
RestartSec=3
TimeoutStopSec=10
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
MemoryMax=64M
TasksMax=96
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
)

stage preflight
[[ "$(id -u)" == 0 ]] || fail RIGHTS_REQUIRED
[[ -r /etc/os-release ]] || fail UNSUPPORTED_OS
os_id=$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"\047')
case "$os_id" in ubuntu|debian) ;; *) fail UNSUPPORTED_OS ;; esac
for command_name in apt-get dpkg dpkg-query systemctl systemd-analyze ss timeout stat cmp readlink awk grep install mkdir rmdir; do
  command -v "$command_name" >/dev/null 2>&1 || fail MISSING_TOOLS
done
[[ -d /run/systemd/system ]] || fail MISSING_TOOLS
systemctl show --property=Version --value >/dev/null 2>&1 || fail MISSING_TOOLS

owned=0
inspect_files() {
  local load_state fragment='' dropins='' unit_paths unit_dir candidate
  # An unloaded service can already have drop-ins. Inspect the real system unit
  # search path, including runtime/generator locations, before creating a unit.
  unit_paths=$(systemd-analyze unit-paths 2>/dev/null) || fail MISSING_TOOLS
  [[ -n "$unit_paths" ]] || fail MISSING_TOOLS
  while IFS= read -r unit_dir; do
    [[ "$unit_dir" == /* ]] || fail MISSING_TOOLS
    candidate="$unit_dir/$SERVICE"
    if [[ "$candidate" != "$UNIT_FILE" && ( -e "$candidate" || -L "$candidate" ) ]]; then fail CONFLICT; fi
    for candidate in "$unit_dir/$SERVICE.d" "$unit_dir/codex-http-.service.d" "$unit_dir/codex-.service.d" "$unit_dir/service.d"; do
      [[ ! -e "$candidate" && ! -L "$candidate" ]] || fail CONFLICT
    done
  done <<< "$unit_paths"
  # Some systemd versions return a nonzero status for an unknown unit. Its
  # explicit not-found state is expected on a fresh VPS, not an ownership clash.
  load_state=$(systemctl show "$SERVICE" --property=LoadState --value 2>/dev/null) || [[ "$load_state" == not-found ]] || fail CONFLICT
  case "$load_state" in
    not-found) ;;
    loaded)
      fragment=$(systemctl show "$SERVICE" --property=FragmentPath --value 2>/dev/null) || fail CONFLICT
      dropins=$(systemctl show "$SERVICE" --property=DropInPaths --value 2>/dev/null) || fail CONFLICT
      ;;
    *) fail CONFLICT ;;
  esac
  [[ -z "$dropins" ]] || fail CONFLICT
  [[ -z "$fragment" || "$fragment" == "$UNIT_FILE" ]] || fail CONFLICT
  owned=0
  if [[ -e "$CONFIG_DIR" || -L "$CONFIG_DIR" || -e "$UNIT_FILE" || -L "$UNIT_FILE" ]]; then
    [[ -d "$CONFIG_DIR" && ! -L "$CONFIG_DIR" ]] || fail CONFLICT
    [[ -f "$CONFIG_FILE" && ! -L "$CONFIG_FILE" && -f "$UNIT_FILE" && ! -L "$UNIT_FILE" ]] || fail CONFLICT
    local entries
    shopt -s nullglob dotglob
    entries=("$CONFIG_DIR"/*)
    shopt -u nullglob dotglob
    [[ ${#entries[@]} == 1 && "${entries[0]}" == "$CONFIG_FILE" ]] || fail CONFLICT
    [[ "$(stat -c '%u:%g:%a' "$CONFIG_DIR")" == 0:0:755 ]] || fail CONFLICT
    [[ "$(stat -c '%u:%g:%a' "$CONFIG_FILE")" == 0:0:644 ]] || fail CONFLICT
    [[ "$(stat -c '%u:%g:%a' "$UNIT_FILE")" == 0:0:644 ]] || fail CONFLICT
    cmp -s "$CONFIG_FILE" <(printf '%s\n' "$CONFIG") || fail CONFLICT
    cmp -s "$UNIT_FILE" <(printf '%s\n' "$UNIT") || fail CONFLICT
    owned=1
  fi
  local wanted=/etc/systemd/system/multi-user.target.wants/codex-http-proxy.service
  if [[ -e "$wanted" || -L "$wanted" ]]; then
    [[ -L "$wanted" && "$(readlink -f "$wanted")" == "$UNIT_FILE" ]] || fail CONFLICT
  fi
}

listeners() { ss -H -lntp 'sport = :8899'; }
ensure_free_port() {
  local sockets
  sockets=$(listeners) || fail MISSING_TOOLS
  [[ -z "$sockets" ]] || fail CONFLICT
}
verify_listener() {
  local sockets pid address lines
  systemctl is-active --quiet "$SERVICE" || return 1
  [[ "$(systemctl show "$SERVICE" --property=NeedDaemonReload --value)" == no ]] || return 1
  pid=$(systemctl show "$SERVICE" --property=MainPID --value)
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$(readlink -f "/proc/$pid/exe")" == /usr/bin/tinyproxy ]] || return 1
  sockets=$(listeners) || return 1
  lines=$(printf '%s\n' "$sockets" | awk 'NF {n++} END {print n+0}')
  address=$(printf '%s\n' "$sockets" | awk 'NF {print $4}')
  [[ "$lines" == 1 && "$address" == 127.0.0.1:8899 && "$sockets" == *"pid=$pid,"* ]]
}
verify_https_connect() {
  # CONNECT opens only a TCP connection to the public HTTPS endpoint; no tokens.
  timeout --kill-after=2s 12s bash -c '
    exec 3<>/dev/tcp/127.0.0.1/8899
    printf "CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n" >&3
    IFS= read -r reply <&3
    [[ "$reply" == "HTTP/1.0 200 "* || "$reply" == "HTTP/1.1 200 "* ]]
  ' >/dev/null 2>&1
}

ensure_clean_dpkg() {
  local audit
  # Installing another package must not finish unrelated pending postinst work.
  audit=$(dpkg --audit 2>&1) || fail PACKAGE_FAILED
  [[ -z "$audit" ]] || fail PACKAGE_FAILED
}
safe_package_plan() {
  # Only packages newly installed in this plan may be configured. Reject upgrades,
  # removals and Conf entries for already unpacked/unconfigured foreign packages.
  awk '
    $1 == "Remv" { unsafe = 1 }
    $1 == "Inst" {
      if (NF < 3 || $3 ~ /^\[/) unsafe = 1
      else installs[$2] = 1
    }
    $1 == "Conf" { configurations[$2] = 1 }
    END {
      for (package in configurations) if (!(package in installs)) unsafe = 1
      exit unsafe ? 1 : 0
    }
  '
}

inspect_files
if [[ "$owned" == 1 ]] && systemctl is-active --quiet "$SERVICE"; then
  stage reuse
  verify_listener && verify_https_connect || fail VERIFY_FAILED
  result reused
  exit 0
fi
ensure_free_port
[[ ! -e "$LOCK_DIR" && ! -L "$LOCK_DIR" ]] || fail BUSY
package_installed=0
if [[ "$(dpkg-query -W -f='${Status}' tinyproxy-bin 2>/dev/null || true)" == 'install ok installed' ]]; then
  package_installed=1
  [[ -x /usr/bin/tinyproxy && ! -L /usr/bin/tinyproxy ]] || fail PACKAGE_FAILED
else
  [[ ! -e /usr/bin/tinyproxy && ! -L /usr/bin/tinyproxy ]] || fail CONFLICT
fi

# All OS/privilege/ownership/port checks above are read-only. Serialize only our
# own subsequent setup and repeat collision checks before any configuration write.
mkdir "$LOCK_DIR" 2>/dev/null || fail BUSY
LOCK_HELD=1
inspect_files
ensure_free_port

if [[ "$package_installed" == 0 ]]; then
  stage packages
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
  ensure_clean_dpkg
  timeout --kill-after=10s 55s apt-get update -o Acquire::Retries=0 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 >/dev/null 2>&1 || fail PACKAGE_FAILED
  plan=$(apt-get --simulate --no-install-recommends --no-upgrade --no-remove install tinyproxy-bin 2>/dev/null) || fail PACKAGE_FAILED
  printf '%s\n' "$plan" | safe_package_plan || fail PACKAGE_FAILED
  ensure_clean_dpkg
  timeout --kill-after=10s 75s apt-get install -y --no-install-recommends --no-upgrade --no-remove tinyproxy-bin >/dev/null 2>&1 || fail PACKAGE_FAILED
fi

[[ -x /usr/bin/tinyproxy ]] || fail PACKAGE_FAILED
inspect_files
ensure_free_port
if [[ "$owned" == 0 ]]; then
  stage configure
  mkdir -m 0755 "$CONFIG_DIR" || fail CONFLICT
  # Noclobber also protects against a file appearing after the preflight check.
  (set -o noclobber; printf '%s\n' "$CONFIG" > "$CONFIG_FILE") || fail CONFLICT
  (set -o noclobber; printf '%s\n' "$UNIT" > "$UNIT_FILE") || fail CONFLICT
  completion=installed
else
  completion=started
fi
systemd-analyze verify "$UNIT_FILE" >/dev/null 2>&1 || fail SERVICE_FAILED
stage start
systemctl daemon-reload >/dev/null 2>&1 || fail SERVICE_FAILED
systemctl enable --now "$SERVICE" >/dev/null 2>&1 || fail SERVICE_FAILED
stage verify
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if verify_listener; then break; fi
  sleep 0.3
done
verify_listener && verify_https_connect || fail VERIFY_FAILED
result "$completion"
