#!/bin/sh
# Roza CRM'i başlatır. İlk seferde birkaç dakika sürebilir. Kapatmak için bu pencerede Ctrl+C.
cd "$(dirname "$0")"
(sleep 40; open http://localhost:3000) &
docker compose up --build
