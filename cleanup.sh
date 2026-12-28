#!/usr/bin/env bash
set -euo pipefail

LOG_DIR="/srv/ai-dev/logs"

# حذف کانتینرهای موقت/متوقف و build cache قدیمی (بدون حذف ایمیج‌های فعال)
docker container prune -f --filter "until=24h" >/dev/null 2>&1 || true
docker builder prune -f --filter "until=72h" >/dev/null 2>&1 || true

# چرخش لاگ‌های بزرگ‌تر از 10MB و حذف لاگ‌های قدیمی‌تر از 30 روز
if [ -d "$LOG_DIR" ]; then
  find "$LOG_DIR" -type f \( -name "*.log" -o -name "*.jsonl" \) -size +10M -exec sh -c '
    for f; do
      tail -n 2000 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
    done
  ' _ {} +
  find "$LOG_DIR" -type f \( -name "*.log" -o -name "*.jsonl" \) -mtime +30 -delete
fi
