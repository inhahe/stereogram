#!/usr/bin/env bash
#
# Smoke-test a running install.  No root, no writes, no restarts -- it only
# makes HTTP requests, so it is safe to run against a live one.
#
#   bash deploy/verify.sh
#   PORT=9090 API_PORT=9000 bash deploy/verify.sh
#
# A public install is recognised from the installed site (or say which, with
# PUBLIC_NAME=example.com).  Every request still goes to this box's nginx (curl
# --resolve pins the name to 127.0.0.1), but over https under the real name, so
# the certificate is checked too -- and plain http on the port must redirect.
#
# Exits non-zero if anything fails, so it can go in a cron or a post-deploy
# hook.  The interesting half is the "must not be served" block: the project
# directory is also nginx's document root, so the allow-list is the only thing
# between the web and server.py, the docs, the tests and the .venv.  That is
# exactly the sort of rule that looks right in the config and does not apply --
# a bare `location ~ \.mjs$` once outranked `location / { return 404; }` here
# and quietly served the test suite.  Curl it; do not read it.

set -uo pipefail

# Whatever is not given is read from the installed site, as install.sh does.
SITE_FILE=/etc/nginx/sites-available/stereogram
if [ -r "$SITE_FILE" ]; then
    : "${PORT:=$(sed -n 's/^[[:space:]]*listen[[:space:]]\{1,\}\([^;]*\);.*/\1/p' "$SITE_FILE" |
                 awk 'NR == 1 { a = $1; sub(/^.*:/, "", a); print a }')}"
    : "${API_PORT:=$(sed -n 's|^[[:space:]]*proxy_pass[[:space:]]\{1,\}http://127\.0\.0\.1:\([0-9]\{1,\}\);.*|\1|p' "$SITE_FILE" |
                     awk 'NR == 1')}"
    if [ -z "${PUBLIC_NAME:-}" ] && grep -q '^[[:space:]]*listen[[:space:]].*[[:space:]]ssl' "$SITE_FILE"; then
        PUBLIC_NAME="$(sed -n 's/^[[:space:]]*server_name[[:space:]]\{1,\}\([^ ;]*\).*/\1/p' "$SITE_FILE" | awk 'NR == 1')"
    fi
fi
PORT="${PORT:-8080}"
API_PORT="${API_PORT:-8000}"
PUBLIC_NAME="${PUBLIC_NAME:-}"
A="http://127.0.0.1:$API_PORT"
if [ -n "$PUBLIC_NAME" ]; then
    B="https://$PUBLIC_NAME:$PORT"
    CURL=(curl --resolve "$PUBLIC_NAME:$PORT:127.0.0.1")
else
    B="http://127.0.0.1:$PORT"
    CURL=(curl)
fi

pass=0; fail=0

want() {  # want <expected-status> <label> <url>
    local exp="$1" label="$2" url="$3" got
    got="$("${CURL[@]}" -s -o /dev/null -m 30 -w '%{http_code}' "$url")"
    if [ "$got" = "$exp" ]; then
        printf '  ok    %-28s %s\n' "$label" "$got"; pass=$((pass + 1))
    else
        printf '  FAIL  %-28s %s (wanted %s)\n' "$label" "$got" "$exp"; fail=$((fail + 1))
    fi
}

want_header() {  # want_header <regex> <label> <url>
    local re="$1" label="$2" url="$3" headers
    # Read them all first.  `curl | grep -q` fails at random under pipefail:
    # grep exits at its match, and curl, writing the next line, gets EPIPE.
    headers="$("${CURL[@]}" -s -D- -o /dev/null -m 30 "$url")"
    if grep -qiE "$re" <<<"$headers"; then
        printf '  ok    %-28s %s\n' "$label" "matched"; pass=$((pass + 1))
    else
        printf '  FAIL  %-28s no header matching /%s/\n' "$label" "$re"; fail=$((fail + 1))
    fi
}

echo "the app, through nginx on :$PORT"
want 200 "/"                       "$B/"
want 200 "/index.html"             "$B/index.html"
want 200 "/css/styles.css"         "$B/css/styles.css"
want 200 "/js/main.js"             "$B/js/main.js"
want 200 "/js/depth/procedural.js" "$B/js/depth/procedural.js"
if [ -n "$PUBLIC_NAME" ]; then
    want_header "^location: https://${PUBLIC_NAME//./\\.}:$PORT/js/main\.js" "plain http redirects" \
        "http://127.0.0.1:$PORT/js/main.js"
fi

echo
echo "must NOT be served (the project directory is the document root)"
want 404 "/server.py"              "$B/server.py"
want 404 "/asgi.py"                "$B/asgi.py"
want 404 "/design.md"              "$B/design.md"
want 404 "/.venv/pyvenv.cfg"       "$B/.venv/pyvenv.cfg"
want 404 "/tests/depth.test.mjs"   "$B/tests/depth.test.mjs"
want 404 "/deploy/nginx.conf"      "$B/deploy/nginx.conf"
want 404 "/.cache/"                "$B/.cache/"
want 404 "traversal"               "$B/css/../server.py"
want 404 "encoded traversal"       "$B/css/%2e%2e/server.py"
want 404 "double-encoded"          "$B/%252e%252e/etc/passwd"

echo
echo "the API, through nginx"
want 200 "/api/models"             "$B/api/models"
want 200 "/api/patterns"           "$B/api/patterns"
want 403 "proxy, blocked host"     "$B/api/proxy?url=http://evil.com/x.png"
want 403 "proxy, lookalike suffix" "$B/api/proxy?url=http://s3.amazonaws.com.evil.com/x"
want 403 "proxy, loopback"         "$B/api/proxy?url=http://127.0.0.1:$API_PORT/x"
want 400 "proxy, file scheme"      "$B/api/proxy?url=file:///etc/passwd"
# An allowed host is not enough: only the app's own prefixes, and no query
# string, which would make one file into endless cache entries.
want 403 "proxy, another bucket"   "$B/api/proxy?url=https://s3.amazonaws.com/another-bucket/x.html"
want 403 "proxy, another repo"     "$B/api/proxy?url=https://raw.githubusercontent.com/someone/repo/main/x.html"
want 403 "proxy, query string" \
    "$B/api/proxy?url=https%3A%2F%2Fwww.transparenttextures.com%2Fpatterns%2Fknitted-netting.png%3Fn%3D1"

echo
echo "uvicorn on :$API_PORT answers the API and nothing else (STEREO_STATIC=0)"
want 200 "api direct"              "$A/api/models"
want 404 "static direct"           "$A/js/main.js"

echo
echo "headers"
want_header '^content-type:.*javascript' "module content-type" "$B/js/sirds.js"
want_header '^cache-control:.*no-cache'  "app is not cached"    "$B/js/main.js"
want_header '^cache-control:.*max-age=86400' "asset is cached" \
    "$B/api/proxy?url=https://www.transparenttextures.com/patterns/knitted-netting.png"
want_header '^access-control-allow-origin: \*' "proxied asset is CORS-clean" \
    "$B/api/proxy?url=https://www.transparenttextures.com/patterns/knitted-netting.png"
want_header '^x-content-type-options: nosniff' "proxied asset is nosniff" \
    "$B/api/proxy?url=https://www.transparenttextures.com/patterns/knitted-netting.png"

echo
if [ "$fail" -eq 0 ]; then
    echo "$pass passed, 0 failed"
else
    echo "$pass passed, $fail FAILED"
fi
exit $(( fail > 0 ))
