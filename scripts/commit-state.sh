#!/usr/bin/env bash
# data/ の変更をコミットして push する。途中で失敗した実行でも、投稿済みの記録を残すために必ず呼ぶ。
set -euo pipefail
git add data
if git diff --cached --quiet; then
  echo "状態の変更なし"
  exit 0
fi
git -c user.name="omni-affi-bot" -c user.email="omni-affi-bot@users.noreply.github.com" commit -q -m "chore(state): update [skip ci]"
for i in 1 2 3 4 5; do
  if git -c user.name="omni-affi-bot" -c user.email="omni-affi-bot@users.noreply.github.com" pull -q --rebase && git push -q; then
    echo "状態を保存しました"
    exit 0
  fi
  sleep $((i * 3))
done
echo "::error::状態を保存できませんでした。二重投稿を防ぐため、次の実行前に data/ を確認してください"
exit 1
