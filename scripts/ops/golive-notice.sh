#!/usr/bin/env bash
# 本番の運用の開始 (2026-12-01 0:00) のお知らせを全社員に送る (src/lib/golive-notice.ts・/api/cron/golive-notice。1 回だけ)
# ichijoya のユーザーの crontab から 12/1 0:01 に呼ぶ (deploy/testweek-chat.cron)。試験期間の終わり (end) で画面が本番に戻ってから送る。
# 本番 (3000) の応答がないとき・試験期間の画面の切り替えが残っているときは 0:30 まで待ってやり直す。ログ /var/log/ichijoya/golive-notice.log
set -uo pipefail
ENV_FILE=/etc/ichijoya/ichijoya.env
BASE=${GOLIVE_BASE:-http://127.0.0.1:3000}
. "$(dirname "$(readlink -f "$0")")/../../deploy/lib.sh"
load_env "$ENV_FILE" || exit 1
[[ -n "${CRON_SECRET:-}" ]] || { echo "[$(date '+%F %T')] CRON_SECRET が未設定"; exit 1; }
deadline=$(( $(date +%s) + ${GOLIVE_WAIT_SEC:-1800} ))
while :; do
  if [[ ! -f /etc/nginx/snippets/ichijoya-host-testweek.conf ]]; then
    out=$(curl -sS -m 60 -X POST -H "Authorization: Bearer $CRON_SECRET" "$BASE/api/cron/golive-notice" 2>&1)
    echo "[$(date '+%F %T')] golive-notice: $out"
    grep -q '"sent":true\|"already":true' <<<"$out" && exit 0
  else
    echo "[$(date '+%F %T')] 試験期間の画面の切り替えが残っています (待ちます)"
  fi
  (( $(date +%s) > deadline )) && { echo "[$(date '+%F %T')] 送れませんでした"; exit 1; }
  sleep 30
done
