#!/bin/sh
# Docker's internal read-readiness probe. No Caddy, external DNS, proxy,
# credentials, or redirects, even when DOMAIN is configured.
set -eu
port=${PORT-3030}
port=${port#+}
case "$port" in ''|*[!0-9]*) port=0 ;; esac
if ! { [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; } 2>/dev/null; then
    printf '%s\n' 'Readiness requires a fixed decimal PORT from 1 to 65535.' >&2
    exit 1
fi

# BusyBox nc half-closes the socket on stdin EOF. Keep the request's write
# side open for the server's bounded read budget rather than racing Hyper's
# HTTP connection shutdown. Docker also enforces a five-second total timeout.
# The fixed destination, -n and raw request prohibit redirects and proxy use.
# Bound bytes admitted to the parser; never print arbitrary response content.
if ! { printf 'GET /api/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'; sleep 2; } |
    nc -n -w 2 127.0.0.1 "$port" 2>/dev/null |
    head -c 4096 |
    LC_ALL=C awk '
      NR == 1 {
        sub(/\r$/, "")
        status_ok = ($0 ~ /^HTTP\/1\.[01] 200( |$)/)
        next
      }
      !headers_done {
        sub(/\r$/, "")
        if ($0 == "") headers_done = 1
        next
      }
      { body_lines++; if ($0 != "ready") bad_body = 1 }
      END {
        exit !(status_ok && headers_done && body_lines == 1 && !bad_body)
      }'; then
    printf '%s\n' 'Nodarc control database is not read-ready.' >&2
    exit 1
fi
