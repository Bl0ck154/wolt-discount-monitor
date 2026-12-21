#!/usr/bin/env bash
# Host timer dispatches the existing publisher; it never contacts Wolt.
set -euo pipefail

repo="Bl0ck154/wolt-discount-monitor"
mode="$1"
state="$STATE_DIRECTORY"
case "$mode" in
  expanded) cities="ltu/vilnius,deu/frankfurt,deu/berlin,pol/warsaw,cze/prague"; slots="0719" ;;
  regular) cities="ltu/vilnius,deu/frankfurt"; slots="0849 1122 1429 1611" ;;
  *) echo "Invalid scheduler mode" >&2; exit 2 ;;
esac
mkdir -p "$state"
exec 9>"$state/dispatch.lock"
flock -w 1200 9
today="$(date -u +%F)"
hhmm="$(date -u +%H%M)"
slot=""
for candidate in $slots; do
  if [[ "$hhmm" > "$candidate" || "$hhmm" == "$candidate" ]]; then slot="$candidate"; fi
done
if [[ -z "$slot" ]]; then
  today="$(date -u -d yesterday +%F)"
  for candidate in $slots; do slot="$candidate"; done
fi
key="$today-$slot"
marker="$state/$mode.last"
if [[ -f "$marker" && "$(cat "$marker")" == "$key" ]]; then
  echo "Wolt slot $key already dispatched"
  exit 0
fi
# Avoid replacing an active or queued visitor refresh.
for ((attempt=0;attempt<30;attempt++)); do
  active="$(gh run list --repo "$repo" --workflow check-discounts.yml --limit 30 --json status --jq '[.[] | select(.status != "completed")] | length')"
  if [[ "$active" == "0" ]]; then break; fi
  if (( attempt == 29 )); then echo "Wolt publisher still busy; slot not dispatched" >&2; exit 1; fi
  sleep 30
done
# One dispatch, with no automatic retry after an ambiguous API result.
gh workflow run check-discounts.yml --repo "$repo" --ref main \
  -f "cities=$cities" -f parallel_scan=true -f force_refresh=false
printf '%s\n' "$key" > "$marker.tmp"
mv "$marker.tmp" "$marker"
echo "Dispatched Wolt slot $key ($mode)"
