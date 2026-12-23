#!/usr/bin/env bash
# Runs a polite, sequential RentCars.pl collection directly on the OVH server
# (fixed IP, single browser session, honest partner User-Agent, zero 404 probes),
# generates the HTML/XLSX/Telegram report locally, uploads the bundle to a private
# draft GitHub Release, and triggers rentcars-publish-ovh.yml to deploy Pages + notify Telegram.
# Usage: rentcars-trigger night|daytime
set -euo pipefail

slot="${1:-}"
case "$slot" in
  night|daytime) ;;
  *) echo "Usage: rentcars-trigger night|daytime" >&2; exit 2 ;;
esac

repo="${RENTCARS_GH_REPO:-prejsik/MMSL-Scrapper-Rentcars}"
repo_dir="${RENTCARS_REPO_DIR:-$HOME/projects/rentcars-tool}"
lock_file="${RENTCARS_LOCK_FILE:-${XDG_RUNTIME_DIR:-/tmp}/rentcars-ovh.lock}"
release_tag="ovh-report-bundle"

exec 9>"$lock_file"
if ! flock -n 9; then
  echo "Another RentCars OVH collection is already running ($lock_file); skipping $slot." >&2
  exit 0
fi

cd "$repo_dir"
eval "$(node src/rentcars/ovhPlan.js --slot "$slot" --shell)"

# Optional environment overrides for targeted manual verification runs.
start_dates="${RENTCARS_START_DATES:-$START_DATES}"
durations="${RENTCARS_DURATIONS:-$DURATIONS}"
locations="${RENTCARS_LOCATIONS:-$LOCATIONS}"
request_delay_ms="${RENTCARS_REQUEST_DELAY_MS:-$REQUEST_DELAY_MS}"
max_pages="${RENTCARS_MAX_ADDITIONAL_RESULT_PAGES:-$MAX_ADDITIONAL_RESULT_PAGES}"
user_agent="${RENTCARS_USER_AGENT:-$USER_AGENT}"
run_timeout="${RENTCARS_RUN_TIMEOUT:-$RUN_TIMEOUT}"

ovh_run_id="ovh-${REPORT_PROFILE}-$(date -u '+%Y%m%dT%H%M%SZ')"
work_dir="${RENTCARS_WORK_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/rentcars-ovh-${REPORT_PROFILE}-XXXXXX")}"
cleanup() {
  if [[ -z "${RENTCARS_KEEP_WORKDIR:-}" ]]; then
    rm -rf "$work_dir"
  fi
}
trap cleanup EXIT

mkdir -p "$work_dir/output" "$repo_dir/output"
json_path="$work_dir/output/rentcars-results-latest.json"
html_path="$work_dir/output/rentcars-report.html"
xlsx_path="$work_dir/output/rentcars-summary.xlsx"
meta_path="$work_dir/output/rentcars-report-meta.json"
notify_path="$work_dir/output/rentcars-notification-body.txt"
log_path="$repo_dir/output/rentcars-ovh-${REPORT_PROFILE}-latest.log"

echo "Starting OVH RentCars $slot -> profile=$REPORT_PROFILE run_id=$ovh_run_id"
echo "Dates: $start_dates | Durations: $durations | Delay: ${request_delay_ms}ms | UA: $user_agent"

set +e
timeout --kill-after=30s "$run_timeout" node src/rentcars/run.js \
  --config rentcars.config.example.json \
  --locations="$locations" \
  --start-dates="$start_dates" \
  --durations-days="$durations" \
  --sort-orders="$SORT_ORDERS" \
  --speed-mode="$SPEED_MODE" \
  --location-concurrency="$LOCATION_CONCURRENCY" \
  --request-delay-ms="$request_delay_ms" \
  --max-additional-result-pages="$max_pages" \
  --user-agent="$user_agent" \
  --timeout-ms=30000 \
  --artifacts-dir "$work_dir/artifacts" \
  --output-json "$json_path" \
  > >(tee "$log_path") \
  2>&1
scraper_status=$?
set -e

if [[ ! -s "$json_path" ]]; then
  echo "RentCars OVH scraper exited with status $scraper_status without producing $json_path." >&2
  exit 1
fi

node src/rentcars/reportHtml.js "$json_path" "$html_path"
node src/rentcars/reportXlsx.js "$json_path" "$xlsx_path"
node src/rentcars/ovhPlan.js --write-meta "$json_path" "$meta_path" "$REPORT_PROFILE" "$ovh_run_id"
node src/rentcars/dailyNotification.js "$json_path" "$start_dates" "$durations" > "$notify_path"

cp "$json_path" "$html_path" "$xlsx_path" "$meta_path" "$notify_path" "$repo_dir/output/"

if [[ "${RENTCARS_SKIP_PUBLISH:-0}" == "1" ]]; then
  echo "RENTCARS_SKIP_PUBLISH=1 set; saved local outputs in $repo_dir/output/."
  exit "$scraper_status"
fi

bundle_name="rentcars-ovh-${REPORT_PROFILE}.tar.gz"
bundle_path="$work_dir/$bundle_name"
tar -czf "$bundle_path" -C "$work_dir/output" \
  rentcars-results-latest.json \
  rentcars-report.html \
  rentcars-report-meta.json \
  rentcars-summary.xlsx \
  rentcars-notification-body.txt
bundle_sha256="$(sha256sum "$bundle_path" | awk '{print $1}')"

release_id="$(gh api "repos/$repo/releases?per_page=30" --jq ".[] | select(.tag_name == \"$release_tag\") | .id" | head -n 1)"
if [[ -z "$release_id" ]]; then
  release_id="$(gh api --method POST "repos/$repo/releases" \
    -f tag_name="$release_tag" \
    -f name="OVH RentCars report bundle (internal)" \
    -f body="Draft release holding the latest OVH-collected RentCars report bundle for Pages publication." \
    -F draft=true \
    --jq '.id')"
fi

gh_token="$(gh auth token)"
for attempt in 1 2 3; do
  existing_asset_id="$(gh api "repos/$repo/releases/$release_id/assets?per_page=100" --jq ".[] | select(.name == \"$bundle_name\") | .id" | head -n 1 || true)"
  if [[ -n "$existing_asset_id" ]]; then
    gh api --method DELETE "repos/$repo/releases/assets/$existing_asset_id" >/dev/null || true
  fi
  if curl --fail --silent --show-error \
    --max-time 120 \
    --request POST \
    --header "Authorization: Bearer ${gh_token}" \
    --header "Accept: application/vnd.github+json" \
    --header "Content-Type: application/gzip" \
    --header "X-GitHub-Api-Version: 2022-11-28" \
    --data-binary "@${bundle_path}" \
    "https://uploads.github.com/repos/${repo}/releases/${release_id}/assets?name=${bundle_name}" \
    >/dev/null; then
    break
  fi
  if [[ "$attempt" -eq 3 ]]; then
    echo "Failed to upload OVH bundle to release $release_tag (id=$release_id)." >&2
    exit 1
  fi
  sleep 15
done

for attempt in 1 2 3; do
  if gh workflow run rentcars-publish-ovh.yml \
    --repo "$repo" \
    --ref main \
    -f report_profile="$REPORT_PROFILE" \
    -f bundle_name="$bundle_name" \
    -f bundle_sha256="$bundle_sha256" \
    -f ovh_run_id="$ovh_run_id"; then
    echo "Dispatched RentCars OVH publish for $REPORT_PROFILE ($ovh_run_id, scraper_status=$scraper_status)."
    exit 0
  fi
  if [[ "$attempt" -eq 3 ]]; then
    echo "Failed to dispatch rentcars-publish-ovh.yml." >&2
    exit 1
  fi
  sleep 30
done
