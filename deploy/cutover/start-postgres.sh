#!/bin/sh
# The cutover app role has an eight-connection budget (#46), below driver max 16.
# Fail before startup even if someone bypasses the offline evidence preflight.
set -eu
case "${MTL_DATABASE_POOL_SIZE:-}" in
    1|2|3|4|5|6|7|8) ;;
    *) printf '%s\n' 'PostgreSQL cutover requires MTL_DATABASE_POOL_SIZE between 1 and 8.' >&2
       exit 78 ;;
esac
exec mtl-service "$@"
