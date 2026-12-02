#!/bin/sh
set -eu

case "$1" in
  round-robin|least-conn|ip-hash) ;;
  *) echo 'Expected round-robin, least-conn or ip-hash' >&2; exit 1 ;;
esac

# The demo proxies use the same settings and API replicas. The ready path
# checks Nginx itself so its health checks don't add traffic to the experiment.
awk -v algorithm="$1" '
  /^[[:space:]]*least_conn;[[:space:]]*$/ {
    found = 1
    if (algorithm == "round-robin") next
    if (algorithm == "ip-hash") sub(/least_conn;/, "ip_hash;")
  }
  { print }
  /^[[:space:]]*listen 80;[[:space:]]*$/ {
    print "        location = /__distribution-ready { return 204; }"
  }
  /^[[:space:]]*proxy_pass http:\/\/main_api;[[:space:]]*$/ {
    print "            add_header X-Demo-Upstream $upstream_addr always;"
  }
  END { if (!found) exit 1 }
' /demo/scaling.conf > /tmp/nginx-distribution.conf

exec nginx -c /tmp/nginx-distribution.conf -g 'daemon off;'
