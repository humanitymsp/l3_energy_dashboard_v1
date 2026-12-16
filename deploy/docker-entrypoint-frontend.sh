#!/bin/sh
# Pick the nginx config at start time so one image serves both profiles.
#
# TLS_ENABLED=true requires /etc/nginx/certs/web.crt and web.key to be mounted.
# If TLS is requested but the certificate is missing we fail loudly rather than
# silently falling back to plaintext - a deployment that believes it is
# encrypted but is not is worse than one that refuses to start.
set -e

if [ "$TLS_ENABLED" = "true" ]; then
  if [ ! -f /etc/nginx/certs/web.crt ] || [ ! -f /etc/nginx/certs/web.key ]; then
    echo "ERROR: TLS_ENABLED=true but /etc/nginx/certs/web.crt or web.key is missing." >&2
    echo "Run ./deploy/install-site.sh to generate a self-signed pair, or mount a real one." >&2
    exit 1
  fi
  echo "Starting nginx with TLS (443)"
  cp /etc/nginx/templates/site-tls.conf /etc/nginx/conf.d/default.conf
else
  echo "Starting nginx without TLS (80). Do not take payments over plaintext HTTP."
  cp /etc/nginx/templates/site.conf /etc/nginx/conf.d/default.conf
fi

exec nginx -g 'daemon off;'
