#!/bin/sh
# Builds the two include files from env, then runs nginx in the foreground.
#   BACKEND_SERVERS  space/comma separated host:port list (the ALB internal listener's two zone addresses; the BE servers directly in the Zone B pilot). Required.
#   REAL_IP_FROM     space/comma separated CIDRs of trusted hops (ALB/WAF ranges). Required.
set -eu

: "${BACKEND_SERVERS:?Set BACKEND_SERVERS to the BE nodes, e.g. 172.28.92.68:13000,172.28.103.207:13000}"
: "${REAL_IP_FROM:?Set REAL_IP_FROM to the trusted hop CIDRs, e.g. 172.28.80.0/20,172.28.96.0/20}"

: > /etc/nginx/ha-upstream.inc
for s in $(echo "$BACKEND_SERVERS" | tr ',' ' '); do
  echo "server $s max_fails=2 fail_timeout=10s;" >> /etc/nginx/ha-upstream.inc
done

: > /etc/nginx/ha-realip.inc
for c in $(echo "$REAL_IP_FROM" | tr ',' ' '); do
  echo "set_real_ip_from $c;" >> /etc/nginx/ha-realip.inc
done

nginx -t
exec nginx -g 'daemon off;'
