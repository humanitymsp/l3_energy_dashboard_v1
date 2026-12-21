#!/usr/bin/env bash
#
# Install the boot banner on a site server.
#
#   sudo ./deploy/install-banner.sh
#
# Puts the banner in three places, because each is seen at a different moment:
#
#   /etc/issue            the console login prompt - this is the "boot screen"
#                         somebody sees on a monitor plugged into the server
#   /etc/motd             shown after any login, console or SSH
#   /etc/issue.net        shown by SSH BEFORE authentication
#
# The third is optional and off by default. A pre-authentication banner tells
# an unauthenticated stranger what the machine is and who runs it, which is
# information you may not want to volunteer on a box that handles payments.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BANNER="$REPO_ROOT/deploy/banner.txt"
PRE_AUTH="${1:-}"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[0;32m-\033[0m %s\n' "$1"; }
warn() { printf '    \033[0;33m!\033[0m %s\n' "$1"; }
die()  { printf '\n\033[0;31mERROR: %s\033[0m\n\n' "$1" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run with sudo."
[[ -f "$BANNER" ]] || die "No banner at $BANNER. Generate it first:
     node scripts/make-banner.mjs frontend/public/l3-logo.png --width 76"

say "Installing the console banner"

# Keep whatever was there, once. Re-running must not overwrite the real
# original with our own previous output.
[[ -f /etc/issue && ! -f /etc/issue.original ]] && cp /etc/issue /etc/issue.original
[[ -f /etc/motd  && ! -f /etc/motd.original  ]] && cp /etc/motd  /etc/motd.original

# /etc/issue is printed by getty before the login prompt. Escapes like \n and
# \l are expanded by agetty, so a stray backslash in the art would corrupt it;
# the artwork uses none, but strip any to be safe.
sed 's/\\/\//g' "$BANNER" > /etc/issue
{
  echo ''
  echo '  \n  |  \l  |  \d'
  echo ''
} >> /etc/issue
ok "/etc/issue  (console login screen)"

say "Installing the login message"

# Ubuntu assembles /etc/motd from update-motd.d at login. A static /etc/motd
# alone would be appended to, not replace, the dynamic header - so disable the
# noisy default fragments instead.
cp "$BANNER" /etc/motd
ok "/etc/motd"

if [[ -d /etc/update-motd.d ]]; then
  for fragment in 10-help-text 50-motd-news 00-header; do
    if [[ -f "/etc/update-motd.d/$fragment" ]]; then
      chmod -x "/etc/update-motd.d/$fragment"
      ok "disabled dynamic fragment $fragment"
    fi
  done
fi

# A live status line is genuinely useful on a laundry server: it answers "is
# this thing working?" the moment anyone logs in.
cat > /etc/update-motd.d/99-platform-status <<'EOF'
#!/bin/sh
# Platform status, shown at login. Must stay fast and must never fail the
# login if the stack is down - hence the timeouts and the fallbacks.
printf '\n'
if command -v docker >/dev/null 2>&1; then
  running=$(docker ps --filter 'name=sabin-' --format '{{.Names}}' 2>/dev/null | wc -l)
  printf '  Services : %s container(s) running\n' "$running"
fi
health=$(curl -fsS -m 2 http://localhost/health 2>/dev/null \
         || curl -fsS -m 2 http://localhost:4000/health 2>/dev/null || echo '')
case "$health" in
  *'"status":"healthy"'*) printf '  Platform : healthy\n' ;;
  '')                     printf '  Platform : not responding\n' ;;
  *)                      printf '  Platform : degraded\n' ;;
esac
printf '  Address  : %s\n\n' "$(hostname -I 2>/dev/null | awk '{print $1}')"
EOF
chmod +x /etc/update-motd.d/99-platform-status
ok "added a live status line to the login message"

if [[ "$PRE_AUTH" == "--pre-auth" ]]; then
  say "Enabling the pre-authentication SSH banner"
  cp "$BANNER" /etc/issue.net
  if grep -q '^#*Banner' /etc/ssh/sshd_config; then
    sed -i 's|^#*Banner.*|Banner /etc/issue.net|' /etc/ssh/sshd_config
  else
    echo 'Banner /etc/issue.net' >> /etc/ssh/sshd_config
  fi
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  warn "This banner is shown BEFORE authentication, so it is visible to anyone"
  warn "who can reach port 22. Only appropriate on a trusted network."
  ok "/etc/issue.net"
fi

say "Done"
cat <<EOF

  Visible:
    - on the monitor at the login prompt        (reboot or press Enter at the console)
    - after logging in, console or SSH

  Preview now:   cat /etc/issue
  Restore:       sudo cp /etc/issue.original /etc/issue

EOF
