# Readers of an installed stereogram site file -- what install.sh wrote from
# deploy/nginx.conf -- shared by install.sh and verify.sh, which both need to
# know what is installed.  Sourced, not run.

# (awk 'NR == 1' rather than head: head exits early, and under pipefail the
# writer's SIGPIPE would fail the whole command.)

site_listen() {  # <site file> -> "local <port>" or "all <port>": its first listen
    sed -n 's/^[[:space:]]*listen[[:space:]]\{1,\}\([^;]*\);.*/\1/p' "$1" |
        awk 'NR == 1 { a = $1
                       if (a ~ /^(127\.0\.0\.1|\[::1\]):/) { sub(/^.*:/, "", a); print "local", a }
                       else { sub(/^.*:/, "", a); print "all", a } }'
}

site_public() {  # <site file> -> "<server name> <cert name>" if it is a public install
    grep -q '^[[:space:]]*listen[[:space:]].*[[:space:]]ssl' "$1" || return 0
    local name cert
    name="$(sed -n 's/^[[:space:]]*server_name[[:space:]]\{1,\}\([^ ;]*\).*/\1/p' "$1" | awk 'NR == 1')"
    cert="$(sed -n 's|^[[:space:]]*ssl_certificate[[:space:]]\{1,\}/etc/letsencrypt/live/\([^/]*\)/fullchain\.pem;.*|\1|p' "$1" | awk 'NR == 1')"
    if [ -n "$name" ] && [ -n "$cert" ]; then printf '%s %s\n' "$name" "$cert"; fi
}

site_api_port() {  # <site file> -> the port its /api/ is proxied to
    sed -n 's|^[[:space:]]*proxy_pass[[:space:]]\{1,\}http://127\.0\.0\.1:\([0-9]\{1,\}\);.*|\1|p' "$1" |
        awk 'NR == 1'
}
