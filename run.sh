#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d node_modules/@stellar/stellar-sdk ]; then
  npm ci
fi
exec npm start
