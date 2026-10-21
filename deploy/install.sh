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
# must already be on the box, in /etc/letsencrypt/live/$CERT_NAME/ (CERT_NAME:
# certbot's name for it, which is PUBLIC_NAME unless you say otherwise).
# Opening the port in any firewall or router in front of the box is up to you.
#
# What is installed is remembered -- the mode and both ports: run again
# without PUBLIC_NAME and it stays public, without PORT and it keeps its port.
# --local takes it back to loopback.
#
# It is idempotent -- running it again just rewrites both files and reloads.
# --restart restarts nginx instead, which a switch between local and public
# needs (a reload cannot move a port between loopback and every interface):
# a restart drops every site's connections for a moment, so it is never done
# unasked.  It is also the way out if nginx's sockets ever disagree with its
# files.
#
# The one rule this script exists to enforce: *never* leave a file in
# sites-enabled that nginx cannot parse, or that nginx is not running.  A
# broken site there is not merely this app failing; it fails the next
# `systemctl reload nginx` for every other site on the box, whenever that
# happens, possibly weeks later and to someone who has no idea this was ever
# installed.  So the site is validated with `nginx -t` before any reload, the
# reload is checked to have taken, and the previous file is put back if either
# fails.

set -euo pipefail

PORT="${PORT:-}"                  # nginx, the address you open; default: as installed, else 8080
API_PORT="${API_PORT:-}"          # uvicorn, loopback only; default: as installed, else 8000
PUBLIC_NAME="${PUBLIC_NAME:-}"    # set: public, under this name
CERT_NAME="${CERT_NAME:-}"        # certbot's name for its certificate; default PUBLIC_NAME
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

UNINSTALL="" LOCAL="" RESTART=""
for arg in "$@"; do
    case "$arg" in
        --uninstall) UNINSTALL=1;;
        --local)     LOCAL=1;;
        --restart)   RESTART=1;;
        *) die "unknown argument: $arg (I take --uninstall, --local and --restart)";;
    esac
done

# --------------------------------------------------------------- uninstall --

if [ -n "$UNINSTALL" ]; then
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

# -------------------------------------------------------------------- mode --

# shellcheck source=deploy/site.sh
. "$HERE/site.sh"  # site_listen, site_public, site_api_port

OLD_LISTEN="" OLD_PUBLIC="" old_class="" old_port="" old_api=""
if [ -f "$SITE_FILE" ]; then
    OLD_LISTEN="$(site_listen "$SITE_FILE")"
    OLD_PUBLIC="$(site_public "$SITE_FILE")"
    old_api="$(site_api_port "$SITE_FILE")"
    [ -z "$OLD_LISTEN" ] || read -r old_class old_port <<<"$OLD_LISTEN"
fi
PORT="${PORT:-${old_port:-8080}}"
API_PORT="${API_PORT:-${old_api:-8000}}"
for v in PORT API_PORT; do
    # They go into both templates and into `ss` filters, so check them here
    # rather than meet them as nginx's or ss's complaint.
    case "${!v}" in
        ''|*[!0-9]*) die "$v is not a port number: '${!v}'";;
    esac
    [ "${!v}" -ge 1 ] && [ "${!v}" -le 65535 ] || die "$v is not a port number: ${!v}"
done

[ -z "$LOCAL" ] || [ -z "$PUBLIC_NAME" ] || die "--local and PUBLIC_NAME=$PUBLIC_NAME contradict each other"
if [ -z "$LOCAL" ] && [ -z "$PUBLIC_NAME" ] && [ -n "$OLD_PUBLIC" ]; then
    read -r PUBLIC_NAME old_cert <<<"$OLD_PUBLIC"
    CERT_NAME="${CERT_NAME:-$old_cert}"
    say "keeping the installed public mode: PUBLIC_NAME=$PUBLIC_NAME (--local to go back to loopback)"
fi
[ -n "$PUBLIC_NAME" ] || CERT_NAME=""
CERT_NAME="${CERT_NAME:-$PUBLIC_NAME}"

if [ -n "$PUBLIC_NAME" ]; then
    case "$PUBLIC_NAME" in
        # Letters, digits, hyphens and dots; no empty label, and no label that
        # starts or ends with a hyphen.
        *[!A-Za-z0-9.-]*|.*|*.|*..*|-*|*-|*.-*|*-.*)
            die "PUBLIC_NAME is not a host name: $PUBLIC_NAME";;
    esac
    case "$CERT_NAME" in
        # certbot's name for a certificate is a directory name, not a host
        # name (`--cert-name my_cert`): only what is safe in a path and in
        # nginx's and sed's syntax is required of it.
        *[!A-Za-z0-9._-]*|.*)
            die "CERT_NAME is not a name certbot gives a certificate: $CERT_NAME";;
    esac
    # nginx -t would catch a missing certificate too, but only after the site
    # is written, and its message names a file rather than the cause.
    for f in fullchain.pem privkey.pem; do
        [ -r "/etc/letsencrypt/live/$CERT_NAME/$f" ] ||
            die "no /etc/letsencrypt/live/$CERT_NAME/$f.  A public install needs that
certificate on this box already: certbot certonly --nginx -d $PUBLIC_NAME, or
CERT_NAME=<certbot's name for one that covers $PUBLIC_NAME> (certbot certificates)"
    done
    # A renewed certificate reaches nginx only on a reload.  certbot's nginx
    # installer does one, and so does a hook; without either, nginx goes on
    # serving the old certificate until it expires.
    renewal="/etc/letsencrypt/renewal/$CERT_NAME.conf"
    hooks=""  # a hook script in either directory that certbot runs after every renewal
    for d in /etc/letsencrypt/renewal-hooks/deploy /etc/letsencrypt/renewal-hooks/post; do
        [ -z "$(find "$d" -mindepth 1 -print -quit 2>/dev/null)" ] || hooks=1
    done
    if [ -r "$renewal" ] && [ -z "$hooks" ] &&
       ! grep -Eq '^[[:space:]]*(installer[[:space:]]*=[[:space:]]*nginx|(renew|deploy|post)_hook[[:space:]]*=)' "$renewal"; then
        say "WARNING: nothing reloads nginx when certbot renews $CERT_NAME, so it would go on"
        say "serving the old certificate until that expired.  To add a reload:"
        say "  certbot reconfigure --cert-name $CERT_NAME --deploy-hook 'systemctl reload nginx'"
    fi
    SITE_MODE=(-e '/# local-only$/d' -e 's|^\([[:space:]]*\)#public |\1|')
    NEW_CLASS=all
    APP_URL="https://$PUBLIC_NAME:$PORT/"
else
    SITE_MODE=(-e '/^[[:space:]]*#public /d')
    NEW_CLASS=local
    APP_URL="http://127.0.0.1:$PORT/"
fi

# Decided before anything is written or stopped: a switch that would need a
# restart either has --restart, or changes nothing at all.  (With nginx not
# running there is nothing to drop: it is simply started.)
if [ -z "$RESTART" ] && [ -n "$old_class" ] && [ "$old_class" != "$NEW_CLASS" ] &&
   [ "$old_port" = "$PORT" ] && systemctl is-active --quiet nginx 2>/dev/null; then
    die "the installed site listens on port $PORT on $old_class addresses,
and this would make it $NEW_CLASS.  nginx cannot move a port between loopback and
every interface on a reload, only on a restart, which drops every site's
connections for a moment.  Run me again with --restart to do that."
fi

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

# A value as sed replacement text: `\`, `&` and the `|` delimiter escaped, so a
# project path holding any of them comes through as itself.
esc() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

fill() {  # fill <template> [sed arguments...]: the template, placeholders filled in
    local template="$1"; shift
    sed "$@" \
        -e "s|@PROJECT@|$(esc "$PROJECT")|g" \
        -e "s|@USER@|$(esc "$RUN_USER")|g" \
        -e "s|@GROUP@|$(esc "$RUN_GROUP")|g" \
        -e "s|@PORT@|$PORT|g" \
        -e "s|@API_PORT@|$API_PORT|g" \
        -e "s|@PUBLIC_NAME@|$PUBLIC_NAME|g" \
        -e "s|@CERT_NAME@|$CERT_NAME|g" "$template"
}

# Keep whatever was installed, so a site nginx rejects, or does not take, can
# be put back -- together with the unit, whose API port the old site points
# at -- rather than left for the next reload to trip over.
UNIT_BACKUP="" BACKUP=""
if [ -f "$UNIT_FILE" ]; then
    UNIT_BACKUP="$(mktemp)"
    cp -p "$UNIT_FILE" "$UNIT_BACKUP"
fi
if [ -f "$SITE_FILE" ]; then
    BACKUP="$(mktemp)"
    cp -p "$SITE_FILE" "$BACKUP"
fi

restore_previous() {  # put the previous unit and site back (or remove our site if there was none)
    if [ -n "$UNIT_BACKUP" ]; then
        cp -p "$UNIT_BACKUP" "$UNIT_FILE"
        rm -f "$UNIT_BACKUP"
        systemctl daemon-reload
        systemctl restart "$UNIT" || say "WARNING: the previous $UNIT unit would not start either."
    fi
    if [ -n "$BACKUP" ]; then
        cp -p "$BACKUP" "$SITE_FILE"
        rm -f "$BACKUP"
    else
        rm -f "$SITE_LINK" "$SITE_FILE"
    fi
    nginx -t >/dev/null 2>&1 ||
        say "WARNING: nginx -t still fails after the rollback; something else is broken."
}

roll_back() { restore_previous; die "$1"; }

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

fill "$HERE/nginx.conf" "${SITE_MODE[@]}" > "$SITE_FILE"
chmod 644 "$SITE_FILE"
ln -sfn "$SITE_FILE" "$SITE_LINK"

if ! nginx -t; then
    say ""
    say "nginx rejected the site (output above).  Rolling back."
    roll_back "nothing was reloaded, so the running nginx is unaffected"
fi

nginx_workers() {  # -> the PIDs of nginx's worker processes, sorted
    local master
    master="$(systemctl show -p MainPID --value nginx 2>/dev/null || true)"
    [ -n "$master" ] && [ "$master" != 0 ] || return 0
    pgrep -P "$master" 2>/dev/null | LC_ALL=C sort || true
}

nginx_error_log() {  # -> the file nginx's main error_log writes to, or empty if not a file
    # The main-level `error_log` (outside every block) in the config nginx
    # actually loads; nginx's compiled-in default when there is none.
    local log
    log="$(nginx -T 2>/dev/null | sed 's/#.*//' | awk '
        depth == 0 && $1 == "error_log" { sub(/;.*/, "", $2); print $2; exit }
        { opens = gsub(/\{/, "{"); closes = gsub(/\}/, "}"); depth += opens - closes }')"
    log="${log:-/var/log/nginx/error.log}"
    case "$log" in /*) printf '%s\n' "$log";; esac  # not stderr, syslog:, memory:
}

keep_backups() {  # move the backups somewhere lasting, and say how to put them back
    local dir
    dir="/var/backups/stereogram-$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$dir"
    say "  The previous files are kept in $dir; to put them back:"
    if [ -n "$UNIT_BACKUP" ]; then
        mv "$UNIT_BACKUP" "$dir/$UNIT.service"
        UNIT_BACKUP=""
        say "    sudo cp '$dir/$UNIT.service' $UNIT_FILE && sudo systemctl daemon-reload && sudo systemctl restart $UNIT"
    fi
    if [ -n "$BACKUP" ]; then
        mv "$BACKUP" "$dir/$SITE"
        BACKUP=""
        say "    sudo cp '$dir/$SITE' $SITE_FILE && sudo systemctl reload nginx"
    fi
}

ERROR_LOG="$(nginx_error_log)"

if ! systemctl is-active --quiet nginx; then
    # Nothing running, so nothing to drop.
    systemctl start nginx || roll_back "nginx would not start with the new site (journalctl -u nginx)"
elif [ -n "$RESTART" ]; then
    say "restarting nginx, as asked (--restart)"
    if ! systemctl restart nginx; then
        say "nginx would not start with the new site.  Rolling back."
        restore_previous
        systemctl start nginx || say "WARNING: nginx would not start with the previous site either."
        die "see journalctl -u nginx"
    fi
else
    # Reload, never restart: restart drops every connection nginx is serving,
    # and on this kind of box that may include something that matters.  But
    # `systemctl reload` succeeds even when nginx rejects the new config (it
    # could not bind a socket, say) and goes on running the old one.  So watch
    # for the outcome: a reload that took starts a worker that was not there
    # before; one that failed writes an [emerg] to the error log (wherever
    # nginx's config puts it).  When neither can be seen -- no workers to
    # watch, or neither outcome within 30 s (a slow re-parse, a resolver that
    # is not answering) -- nothing is rolled back, since the reload may yet
    # take, but the previous files are kept, with how to put them back.
    before="$(nginx_workers)"
    log_from=$(( $(stat -c %s "${ERROR_LOG:-/dev/null}" 2>/dev/null || echo 0) + 1 ))
    systemctl reload nginx || roll_back "systemctl reload nginx failed (journalctl -u nginx)"
    outcome=""
    if command -v pgrep >/dev/null && [ -n "$before" ]; then
        for _ in $(seq 300); do
            if [ -n "$(LC_ALL=C comm -13 <(printf '%s\n' "$before") <(nginx_workers) | grep .)" ]; then
                outcome=took
                break
            fi
            if [ -n "$ERROR_LOG" ] &&
               grep -q '\[emerg\]' < <(tail -c "+$log_from" "$ERROR_LOG" 2>/dev/null); then
                outcome=failed
                break
            fi
            sleep 0.1
        done
    fi
    case "$outcome" in
        took) ;;
        failed) roll_back "nginx did not take the new site: its reload failed, so it is still
running the previous config -- and the previous files are back to match.  Its
reason, from $ERROR_LOG:
$(tail -c "+$log_from" "$ERROR_LOG" | grep '\[emerg\]' | tail -n 3)
If nginx's sockets disagree with its files, run me again with --restart." ;;
        *)  say "WARNING: I could not tell whether nginx took the new site: no new worker"
            say "appeared and no error was logged${ERROR_LOG:+ to $ERROR_LOG} (or I cannot see its workers)."
            say "If it did not, the next reload of nginx will fail the same way."
            keep_backups ;;
    esac
fi
rm -f "$BACKUP" "$UNIT_BACKUP"

# ------------------------------------------------------------------- done  --

say ""
say "Installed."
say ""
say "  $APP_URL          the app"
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
