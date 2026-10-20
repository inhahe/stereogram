#!/usr/bin/env bash
#
# Install the stereogram as two services: uvicorn under systemd (the API) and
# an nginx site in front of it (the static files).  Run it from anywhere:
#
#   sudo deploy/install.sh
#   sudo deploy/install.sh --uninstall
#
# Ports can be overridden:  sudo PORT=9090 API_PORT=9000 deploy/install.sh
#
# Public rather than loopback-only:  sudo PUBLIC_NAME=example.com deploy/install.sh
# listens on every interface with TLS, using the Let's Encrypt certificate that
# must already be in /etc/letsencrypt/live/<name>/ (see deploy/nginx.conf).
# Opening the port in any firewall or router in front of the box is up to you.
#
# It is idempotent -- running it again just rewrites both files and reloads.
#
# The one rule this script exists to enforce: *never* leave a file in
# sites-enabled that nginx cannot parse.  A broken site there is not merely
# this app failing; it fails the next `systemctl reload nginx` for every other
# site on the box, whenever that happens, possibly weeks later and to someone
# who has no idea this was ever installed.  So the site is validated with
# `nginx -t` before any reload, and rolled back if it does not pass.

set -euo pipefail

PORT="${PORT:-8080}"          # nginx, the address you actually open
API_PORT="${API_PORT:-8000}"  # uvicorn, loopback only, behind nginx
PUBLIC_NAME="${PUBLIC_NAME:-}"  # empty: nginx on loopback only
UNIT=stereogram
SITE=stereogram

HERE="$(cd -- "$(dirname -- "$0")" && pwd)"
PROJECT="$(cd -- "$HERE/.." && pwd)"

UNIT_FILE="/etc/systemd/system/$UNIT.service"
SITE_FILE="/etc/nginx/sites-available/$SITE"
SITE_LINK="/etc/nginx/sites-enabled/$SITE"

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run me with sudo -- I write to /etc"

# `sed 's|@X@|...|'` is how the templates get filled in, so a path containing
# the delimiter would corrupt them silently.  Vanishingly unlikely; still.
case "$PROJECT" in *'|'*) die "project path contains '|', which I use as a sed delimiter: $PROJECT";; esac

if [ -n "$PUBLIC_NAME" ]; then
    case "$PUBLIC_NAME" in
        # Letters, digits, hyphens and dots; no empty label, and no label
        # that starts or ends with a hyphen.
        *[!A-Za-z0-9.-]*|.*|*.|*..*|-*|*-|*.-*|*-.*)
            die "PUBLIC_NAME is not a host name: $PUBLIC_NAME";;
    esac
    # nginx -t would catch a missing certificate too, but only after the site
    # is written, and its message names a file rather than the cause.
    for f in fullchain.pem privkey.pem; do
        [ -r "/etc/letsencrypt/live/$PUBLIC_NAME/$f" ] ||
            die "no /etc/letsencrypt/live/$PUBLIC_NAME/$f: PUBLIC_NAME needs that name's
certificate on this box already (certbot certonly ... -d $PUBLIC_NAME)"
    done
fi

# --------------------------------------------------------------- uninstall --

if [ "${1:-}" = "--uninstall" ]; then
    step "removing the systemd unit"
    systemctl disable --now "$UNIT" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl daemon-reload 2>/dev/null || true

    step "removing the nginx site"
    rm -f "$SITE_LINK" "$SITE_FILE"
    if command -v nginx >/dev/null && nginx -t >/dev/null 2>&1; then
        systemctl reload nginx 2>/dev/null || true
    fi

    say ""
    say "Gone.  The project directory, its .venv and its .cache/ are untouched."
    exit 0
fi

[ "${1:-}" = "" ] || die "unknown argument: $1 (I take --uninstall, or nothing)"

# ---------------------------------------------------------------- preflight --

step "checking the environment"

# WSL only runs systemd if it has been asked to, and the failure mode without
# it is a confusing "System has not been booted with systemd as init system".
[ -d /run/systemd/system ] || die "systemd is not running.  Under WSL, put

    [boot]
    systemd=true

in /etc/wsl.conf, then \`wsl --shutdown\` from Windows and start it again."

command -v nginx >/dev/null || die "nginx is not installed (apt install nginx)"
[ -d /etc/nginx/sites-enabled ] || die "no /etc/nginx/sites-enabled -- this nginx
is packaged with conf.d only.  Fill in the placeholders in deploy/nginx.conf by
hand and drop the result in /etc/nginx/conf.d/stereogram.conf instead."

[ -f "$PROJECT/asgi.py" ] || die "no asgi.py in $PROJECT -- am I in the right place?"

# Who owns the app.  Under sudo that is the invoking user; if this ran as root
# from cron or a root shell, fall back to whoever owns the checkout, because
# running uvicorn as root would be a poor way to serve a demo.
RUN_USER="${SUDO_USER:-$(stat -c '%U' "$PROJECT")}"
[ "$RUN_USER" != "root" ] || die "refusing to run the API as root; set SUDO_USER
or chown the project to the account it should run as"
RUN_GROUP="$(id -gn "$RUN_USER")"
say "app runs as $RUN_USER:$RUN_GROUP"

# nginx serves the files itself, as its own user, so it needs to be able to
# traverse every directory down to the project.  On a native /home path that
# is usually 0750 and the result is a wall of 403s with nothing in the error
# log to suggest why.  Check it here instead.
NGINX_USER="$(awk '$1 == "user" { gsub(/;/, "", $2); print $2; exit }' /etc/nginx/nginx.conf)"
NGINX_USER="${NGINX_USER:-www-data}"
if ! sudo -u "$NGINX_USER" test -r "$PROJECT/index.html" 2>/dev/null; then
    die "nginx runs as '$NGINX_USER', which cannot read $PROJECT/index.html.
Give it a path in: chmod o+x on each directory above the project (and o+rx on
the project itself), or move the checkout somewhere world-traversable."
fi

# Stop our own service before the port check, so a reinstall does not trip over
# the copy it is about to replace.
if systemctl list-unit-files "$UNIT.service" >/dev/null 2>&1 &&
   systemctl is-active --quiet "$UNIT"; then
    say "stopping the running $UNIT service first"
    systemctl stop "$UNIT"
fi

listener_on() {  # -> the program listening on $1, or empty
    command -v ss >/dev/null || return 0
    ss -ltnpH "sport = :$1" 2>/dev/null |
        sed -n 's/.*users:((\"\([^"]*\)\".*/\1/p' | head -n1
}

busy="$(listener_on "$API_PORT")"
[ -z "$busy" ] || die "port $API_PORT is already taken by '$busy'.
That is the API port.  Re-run with API_PORT=<other> if that process is meant
to be there."

busy="$(listener_on "$PORT")"
if [ -n "$busy" ] && [ "$busy" != nginx ]; then
    die "port $PORT is already taken by '$busy'.
That is the port you would open in a browser.  Re-run with PORT=<other>."
fi

# ---------------------------------------------------------------- the venv --

if [ ! -x "$PROJECT/.venv/bin/uvicorn" ]; then
    step "creating $PROJECT/.venv"
    case "$PROJECT" in /mnt/*)
        say "(the project is on a Windows drive; expect this to take ~45s"
        say " rather than ~3s -- every file goes through the 9p mount)";;
    esac
    python3 -c 'import venv' 2>/dev/null || die "python3 has no venv module (apt install python3-venv)"
    # As the app's user, not root: otherwise the venv lands root-owned and the
    # first `pip install` the user tries by hand fails.
    sudo -u "$RUN_USER" python3 -m venv "$PROJECT/.venv"
    sudo -u "$RUN_USER" "$PROJECT/.venv/bin/pip" install --quiet --upgrade pip
    sudo -u "$RUN_USER" "$PROJECT/.venv/bin/pip" install --quiet uvicorn
else
    say "using the existing $PROJECT/.venv"
fi
[ -x "$PROJECT/.venv/bin/uvicorn" ] || die "no uvicorn in $PROJECT/.venv after all that"

# --------------------------------------------------------------- the units --

fill() {  # fill placeholders: fill <template>
    # Local or public: deploy/nginx.conf marks the lines of each.
    local mode=(-e '/^[[:space:]]*#public /d')
    [ -z "$PUBLIC_NAME" ] ||
        mode=(-e '/# local-only$/d' -e 's|^\([[:space:]]*\)#public |\1|')
    sed "${mode[@]}" \
        -e "s|@PROJECT@|$PROJECT|g" \
        -e "s|@USER@|$RUN_USER|g" \
        -e "s|@GROUP@|$RUN_GROUP|g" \
        -e "s|@PORT@|$PORT|g" \
        -e "s|@API_PORT@|$API_PORT|g" \
        -e "s|@PUBLIC_NAME@|$PUBLIC_NAME|g" "$1"
}

step "installing $UNIT_FILE"
fill "$HERE/$UNIT.service" > "$UNIT_FILE"
chmod 644 "$UNIT_FILE"
# Advisory: it warns about things that are fine (a hardened unit, a User= that
# is not root), so report but do not abort on it.
systemd-analyze verify "$UNIT_FILE" 2>&1 | sed 's/^/  systemd-analyze: /' || true

systemctl daemon-reload
systemctl enable --now "$UNIT"

# systemd returns from `start` as soon as it has exec'd, so a unit that dies on
# a bad path still looks like a success for a moment.  Give it a beat.
sleep 1
systemctl is-active --quiet "$UNIT" || {
    systemctl --no-pager --lines=20 status "$UNIT" || true
    die "$UNIT started and then stopped -- see above, and \`journalctl -u $UNIT\`"
}
say "$UNIT is running on 127.0.0.1:$API_PORT"

# ---------------------------------------------------------------- the site --

step "installing $SITE_FILE"

# Keep whatever was there, so a config that fails validation can be put back
# rather than leaving nginx holding a file we know to be broken.
BACKUP=""
if [ -f "$SITE_FILE" ]; then
    BACKUP="$(mktemp)"
    cp -p "$SITE_FILE" "$BACKUP"
fi

fill "$HERE/nginx.conf" > "$SITE_FILE"
chmod 644 "$SITE_FILE"
ln -sfn "$SITE_FILE" "$SITE_LINK"

if ! nginx -t; then
    say ""
    say "nginx rejected the site (output above).  Rolling back."
    if [ -n "$BACKUP" ]; then
        cp -p "$BACKUP" "$SITE_FILE"
        rm -f "$BACKUP"
    else
        rm -f "$SITE_LINK" "$SITE_FILE"
    fi
    nginx -t >/dev/null 2>&1 ||
        say "WARNING: nginx -t still fails after the rollback; something else is broken."
    die "nothing was reloaded, so the running nginx is unaffected"
fi
[ -z "$BACKUP" ] || rm -f "$BACKUP"

# reload, never restart: restart drops every connection nginx is serving, and
# on this kind of box that may include something that matters.
systemctl reload nginx

# A reload keeps the running config whenever nginx cannot open the new one's
# sockets, and it cannot move a port between loopback and every interface
# while the old socket holds it ("bind() ... Address already in use" in its
# error log) -- yet `systemctl reload` succeeds all the same.  So look at what
# is actually listening.
want_addr="127.0.0.1:$PORT"
[ -z "$PUBLIC_NAME" ] || want_addr="0.0.0.0:$PORT"
sleep 1
if command -v ss >/dev/null &&
   ! ss -ltnH "sport = :$PORT" | awk '{print $4}' | grep -qxF "$want_addr"; then
    die "nginx reloaded but kept its old sockets: nothing listens on $want_addr.
Moving the port between loopback and every interface takes a restart, which
drops every site's connections for a moment:  sudo systemctl restart nginx
(the reason, if it is another one, is at the end of /var/log/nginx/error.log)"
fi

# ------------------------------------------------------------------- done  --

say ""
say "Installed."
say ""
if [ -n "$PUBLIC_NAME" ]; then
    say "  https://$PUBLIC_NAME:$PORT/          the app"
else
    say "  http://127.0.0.1:$PORT/          the app"
fi
say "  systemctl status $UNIT           the API"
say "  journalctl -u $UNIT -f           its log"
say "  sudo $0 --uninstall              undo all of this"
say ""
say "Both survive a reboot: the unit is enabled, the site is in sites-enabled."
if [ -n "$PUBLIC_NAME" ]; then
    say "nginx listens on every interface, port $PORT, with TLS for $PUBLIC_NAME."
    say "Open that port in any firewall or router in front of this box."
else
    say "nginx listens on loopback only.  To publish it, run me again with"
    say "PUBLIC_NAME=<a name this box has a certificate for>."
fi
