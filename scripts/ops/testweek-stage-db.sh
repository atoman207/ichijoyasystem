#!/usr/bin/env bash
# 試験期間の終わり (12/1 0:00) のテスト用のデータベースの写しを残す (引き継ぎの道具 testweek-carryover.mjs の --test に使う)
# ------------------------------------------------------------
# 2026-11-23 に入れた end (/usr/local/sbin/ichijoya-testweek) は、期間の終わりの控え testweek-final-*.tar.gz を root だけが読める形で作り、
# そのあとテスト用のデータベース (/srv/ichijoya/testweek/data) を削除する。アプリの利用者 (ichijoya) は sudo なしでは控えを読めないため、
# end が削除するまでのあいだ、テスト用のデータベース (testweek-db.json) と期間中に増えたファイル (uploads/) を同じディスクの写しの場所へ
# ハードリンクで残し続ける (testweek-db.json は書き込みのたびに新しいファイルに置き換わるので、変わるたびに付け直す)。
# end がテスト用のサーバーを止めてから削除するまでのあいだに、最後の内容をつかむ。テスト用のデータベースがなくなったら終わる。
#   bash scripts/ops/testweek-stage-db.sh [写しの場所 (既定 /var/backups/ichijoya/testweek-stage)]
# ichijoya のユーザーの crontab から 1 分ごとに呼ぶ (flock で 1 つだけ動く。deploy/testweek-chat.cron)。ログ /var/log/ichijoya/testweek-stage.log
set -u
SRC=/srv/ichijoya/testweek/data
DST=${1:-/var/backups/ichijoya/testweek-stage}
SINCE=${TESTWEEK_SINCE:-2026-11-23 00:00}
mkdir -p "$DST/uploads" && chmod 700 "$DST"
exec 9>"$DST/.lock"
flock -n 9 || exit 0
[[ -f "$SRC/testweek-db.json" ]] || { [[ -f "$DST/testweek-db.json" ]] && exit 0; echo "$(date '+%F %T') テスト用のデータベースがありません ($SRC)"; exit 0; }
echo "$(date '+%F %T') 写しを始めます ($SRC → $DST)"
last=""
while :; do
  cur=$(stat -c '%i %Y %s' "$SRC/testweek-db.json" 2>/dev/null) || cur=""
  if [[ -z "$cur" ]]; then
    if [[ ! -d "$SRC" || ! -e "$SRC/testweek-db.json" ]]; then
      sleep 2
      [[ -e "$SRC/testweek-db.json" ]] && continue
      echo "$(date '+%F %T') テスト用のデータベースが削除されました。最後の写し: $(stat -c '%y %s バイト' "$DST/testweek-db.json" 2>/dev/null) / ファイル $(find "$DST/uploads" -type f | wc -l) 件"
      exit 0
    fi
    sleep 0.5; continue
  fi
  if [[ "$cur" != "$last" ]]; then
    # ファイル (添付は記録より先に保存される) → データベースの順
    ( cd "$SRC" && find uploads -type f ! -name '*.tmp' -newermt "$SINCE" -print0 2>/dev/null ) | while IFS= read -r -d '' f; do
      [[ -e "$DST/$f" ]] && continue
      mkdir -p "$DST/$(dirname "$f")"
      ln "$SRC/$f" "$DST/$f" 2>/dev/null || cp -p "$SRC/$f" "$DST/$f"
    done
    if ln -f "$SRC/testweek-db.json" "$DST/testweek-db.json.new" 2>/dev/null || cp -p "$SRC/testweek-db.json" "$DST/testweek-db.json.new"; then
      mv -f "$DST/testweek-db.json.new" "$DST/testweek-db.json"
      last=$cur
      echo "$(date '+%F %T') 写し: $cur"
    fi
  fi
  sleep 0.5
done
