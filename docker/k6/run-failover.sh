#!/bin/sh
set -eu

metrics=/results/k6-failover.json
k6 run --quiet --no-color --log-format raw --out "json=$metrics" "$@" &
runner=$!
trap 'kill -TERM "$runner" 2>/dev/null || true; wait "$runner" || true; exit 130' INT TERM
wait "$runner"
trap - INT TERM

# Each failover_responses point represents one completed request. The k6 JSON
# output writes one record per line and also includes a metric definition.
awk '
  /"type":"Point"/ && /"metric":"failover_responses"/ {
    if (match($0, /"instance":"[^"]+"/)) {
      id = substr($0, RSTART, RLENGTH)
      sub(/^"instance":"/, "", id)
      sub(/"$/, "", id)
      if (id == "-") id = "No API instance"
      counts[id]++
      total++
    }
  }
  END {
    print "\nRequests per API container"
    printf "  %-20s %8s\n", "Container ID", "Requests"
    for (id in counts) printf "  %-20s %8d\n", id, counts[id]
    printf "  %-20s %8d\n", "Total", total
  }
' "$metrics"
