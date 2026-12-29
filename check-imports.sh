#!/usr/bin/env bash
# Is it safe to deploy PR 7 to the account you're signed in to?
# Read-only: lists the UDP stacks' generated exports that something still
# imports. Exits 0 if there are none, 1 if there are some, 2 if a check failed.
set -uo pipefail
export AWS_REGION="${AWS_REGION:-eu-west-2}" AWS_PAGER=""

exports=$(aws cloudformation list-exports --query 'Exports[].Name' --output text) || {
  echo "Couldn't list exports: check your AWS credentials." >&2
  exit 2
}
names=$(tr '\t' '\n' <<<"$exports" |
  grep -E '(^|-)(dev|stag|prod)-(vpc|main|sar|e2e|live-schema):ExportsOutput')
if [ -z "$names" ]; then
  echo "No generated exports from UDP stacks found. Is this the right account?" >&2
  exit 2
fi

checked=0 imported=0 failed=0
while read -r name; do
  checked=$((checked + 1))
  if result=$(aws cloudformation list-imports --export-name "$name" --query 'Imports[]' --output text 2>&1 </dev/null); then
    [ -z "$result" ] && continue
    imported=$((imported + 1))
    echo "STILL IMPORTED  $name"
    echo "            by  $(tr '\t' ' ' <<<"$result")"
  elif [[ "$result" != *"is not imported by any stack"* ]]; then
    failed=$((failed + 1))
    echo "CHECK FAILED    $name: $result" >&2
  fi
done <<<"$names"

echo "Checked $checked exports: $imported still imported, $failed checks failed."
[ "$failed" -gt 0 ] && exit 2
[ "$imported" -gt 0 ] && exit 1
echo "Safe to deploy PR 7 to this account."
