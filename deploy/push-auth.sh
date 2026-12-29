#!/bin/sh
# Servidor principal (B2Chat): manda auth.json y users.json a un espejo si han cambiado (cron cada minuto).
# Uso: push-auth.sh <destino ssh> <clave>
set -eu
DATA="${BLUECHAT_DATA_DIR:-$HOME/Utils/BlueChat/data}"
# Una marca por destino: con varios espejos, cada uno recibe cada cambio
STAMP="$DATA/.auth-mirror-sum-$(printf %s "$1" | tr -c 'A-Za-z0-9.' _)"
SUM=$(cat "$DATA/auth.json" "$DATA/users.json" 2>/dev/null | md5sum | cut -d' ' -f1)
[ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$SUM" ] && exit 0
[ -f "$DATA/users.json" ] || echo '{}' > "$DATA/users.json"
tar -c -C "$DATA" auth.json users.json | ssh -i "$2" -o BatchMode=yes -o ConnectTimeout=15 "$1"
echo "$SUM" > "$STAMP"
