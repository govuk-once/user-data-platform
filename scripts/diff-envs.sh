#!/usr/bin/env bash
#
# Shows what deploying one git ref would change in each environment, compared
# with another ref, without deploying or merging anything. Made for checking a
# stack of PRs while main is frozen:
#
#   scripts/diff-envs.sh --head release-candidate            # dev, stag, prod vs main
#   scripts/diff-envs.sh --head release-candidate --env prod
#   scripts/diff-envs.sh --head my-branch --env dev --developer-id rc-upgrade
#
# For each ref (--base, default main; --head, default HEAD) it checks the ref out
# in a temporary worktree, installs, and builds the lambdas. Then, for each
# environment, it
#   1. synths both refs the way the release workflow deploys them: the main
#      stacks with skipMonitoringStack, then the monitoring stack with
#      skipMainStack and a freshly discovered inventory;
#   2. runs `cdk diff --method template` for both against the deployed stacks
#      (template comparison only: no change sets are created);
#   3. runs scripts/diff-envs-report.mjs, which compares base with head (what
#      the branch changes) and head with the deployed stacks (what a deploy
#      would do: deletions, replacements, exports other stacks still import).
#
# It only reads from AWS: CloudFormation templates, stacks and imports, the SSM
# lookups synth does, and the resource listing of the monitoring discovery.
#
# Credentials, per environment (<ENV> is DEV, STAG or PROD):
#   AWS_ACCESS_KEY_ID_<ENV>, AWS_SECRET_ACCESS_KEY_<ENV>, AWS_SESSION_TOKEN_<ENV>
#                           keys, as you would export them without the suffix, or
#   AWS_PROFILE_<ENV>       an AWS CLI profile, or
#   GDS_ROLE_<ENV>          a gds-cli role, e.g. GDS_ROLE_PROD=once-udp-production-readonly
#   EXPECTED_ACCOUNT_<ENV>  optional: the account ID the credentials must be for
# With a single --env and none of these, the credentials already in the shell
# (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN) are used.
# Session tokens expire: the builds take a few minutes before the first AWS call.
#
# Output goes to .diff-envs/<timestamp>/ (report.md, and per environment the
# synthesised assemblies, cdk diff output and logs).
#
# Exit code: 0 nothing to review, 1 something would break or be lost,
# 2 changes to review, 3 the script itself failed.

set -euo pipefail

usage() {
  sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

REPO_ROOT="$(git rev-parse --show-toplevel)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPORT_SCRIPT="${SCRIPT_DIR}/diff-envs-report.mjs"

BASE_REF=main
HEAD_REF=HEAD
ENVS=()
REGION="${AWS_REGION:-eu-west-2}"
DEVELOPER_ID=""
OUT=""
SKIP_MONITORING=false
KEEP=false

while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE_REF="$2"; shift 2 ;;
    --head) HEAD_REF="$2"; shift 2 ;;
    --env) ENVS+=("$2"); shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --developer-id) DEVELOPER_ID="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --skip-monitoring) SKIP_MONITORING=true; shift ;;
    --keep-worktrees) KEEP=true; shift ;;
    -h | --help) usage 0 ;;
    *) echo "Unknown option: $1" >&2; usage 3 ;;
  esac
done
[ ${#ENVS[@]} -eq 0 ] && ENVS=(dev stag prod)

for e in "${ENVS[@]}"; do
  case "$e" in dev | stag | prod) ;; *) echo "Unknown environment: $e" >&2; exit 3 ;; esac
done
if [ -n "$DEVELOPER_ID" ] && [ "${ENVS[*]}" != "dev" ]; then
  echo "--developer-id only makes sense with --env dev" >&2
  exit 3
fi
for cmd in git node pnpm aws; do
  command -v "$cmd" >/dev/null || { echo "$cmd is not installed" >&2; exit 3; }
done

# With several environments, each needs its own credentials: check before the
# (slow) builds rather than after.
if [ ${#ENVS[@]} -gt 1 ]; then
  for e in "${ENVS[@]}"; do
    key="$(echo "$e" | tr '[:lower:]' '[:upper:]')"
    if [ -z "$(eval "echo \${AWS_ACCESS_KEY_ID_${key}:-}\${AWS_PROFILE_${key}:-}\${GDS_ROLE_${key}:-}")" ]; then
      echo "No credentials for ${e}: set AWS_ACCESS_KEY_ID_${key} (and the secret and token), AWS_PROFILE_${key} or GDS_ROLE_${key}" >&2
      exit 3
    fi
  done
fi

BASE_SHA="$(git -C "$REPO_ROOT" rev-parse --verify "${BASE_REF}^{commit}")"
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse --verify "${HEAD_REF}^{commit}")"

OUT="${OUT:-${REPO_ROOT}/.diff-envs/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/diff-envs.XXXXXX")"

say() { printf '\033[1;33m[diff-envs]\033[0m %s\n' "$*"; }

cleanup() {
  if [ "$KEEP" = true ]; then
    say "Worktrees kept in ${WORK} (remove with: git worktree remove --force <dir>)"
    return
  fi
  for side in base head; do
    [ -d "${WORK}/${side}" ] && git -C "$REPO_ROOT" worktree remove --force "${WORK}/${side}" >/dev/null 2>&1
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

# --- 1. Check out and build both refs -------------------------------------

prepare() {
  local side=$1 sha=$2
  local wt="${WORK}/${side}" log="${OUT}/${side}-build.log"
  say "${side}: checking out $(git -C "$REPO_ROOT" log -1 --format='%h %s' "$sha")"
  git -C "$REPO_ROOT" worktree add --detach -q "$wt" "$sha"

  # Installing runs the package's prepare script, which sets core.hooksPath in
  # the shared git config; put back whatever it was.
  local hooks
  hooks="$(git -C "$REPO_ROOT" config --get core.hooksPath || true)"
  say "${side}: installing and building lambdas (log: ${log})"
  if ! (cd "$wt" && pnpm install --frozen-lockfile && pnpm build:lambdas && pnpm build:perf) >"$log" 2>&1; then
    echo "Build of ${side} failed, see ${log}" >&2
    exit 3
  fi
  if [ -n "$hooks" ]; then
    git -C "$REPO_ROOT" config core.hooksPath "$hooks"
  else
    git -C "$REPO_ROOT" config --unset core.hooksPath || true
  fi
}

prepare base "$BASE_SHA"
prepare head "$HEAD_SHA"

BASE_VERSION="$(node -p "require('${WORK}/base/package.json').version")"
HEAD_VERSION="$(node -p "require('${WORK}/head/package.json').version")"
# One CLI for every diff, so both are read the same way.
CDK="${WORK}/head/node_modules/.bin/cdk"

# --- 2. Per environment ------------------------------------------------------

upper() { echo "$1" | tr '[:lower:]' '[:upper:]'; }

use_credentials() {
  local env=$1 key key_id profile role expected
  key="$(upper "$env")"
  key_id="$(eval "echo \${AWS_ACCESS_KEY_ID_${key}:-}")"
  profile="$(eval "echo \${AWS_PROFILE_${key}:-}")"
  role="$(eval "echo \${GDS_ROLE_${key}:-}")"
  expected="$(eval "echo \${EXPECTED_ACCOUNT_${key}:-}")"

  if [ -n "$key_id" ]; then
    unset AWS_PROFILE
    export AWS_ACCESS_KEY_ID="$key_id"
    export AWS_SECRET_ACCESS_KEY="$(eval "echo \${AWS_SECRET_ACCESS_KEY_${key}:-}")"
    export AWS_SESSION_TOKEN="$(eval "echo \${AWS_SESSION_TOKEN_${key}:-}")"
    [ -z "$AWS_SESSION_TOKEN" ] && unset AWS_SESSION_TOKEN
  elif [ -n "$profile" ]; then
    export AWS_PROFILE="$profile"
    unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  elif [ -n "$role" ]; then
    eval "$(gds-cli aws "$role" -e)"
  elif [ ${#ENVS[@]} -gt 1 ]; then
    echo "No credentials for ${env}" >&2
    exit 3
  fi

  ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
  if [ -n "$expected" ] && [ "$ACCOUNT" != "$expected" ]; then
    echo "${env}: credentials are for account ${ACCOUNT}, expected ${expected}" >&2
    exit 3
  fi
  export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"
  export CDK_DEFAULT_ACCOUNT="$ACCOUNT" CDK_DEFAULT_REGION="$REGION"
}

synth() {
  local side=$1 env=$2 dir=$3 prefix=$4
  local wt="${WORK}/${side}" log="${dir}/${side}-synth.log"
  : >"$log"
  # A clean slate: no lookups cached from another account or an earlier run,
  # and no local variables leaking into the templates.
  rm -f "${wt}/cdk/cdk.context.json" "${wt}/cdk/.generated/monitoring-inventory.json"
  unset GIT_COMMIT_SHA CDK_DEPLOYMENT_ROLE_ARN MONITORING_INVENTORY_PATH

  say "${env}: synthesising ${side}"
  (cd "${wt}/cdk" && DEVELOPER_ID="$DEVELOPER_ID" ../node_modules/.bin/cdk synth --quiet \
    -c env="$env" -c skipMonitoringStack=true -o "${dir}/${side}.main.out") >>"$log" 2>&1

  if [ "$SKIP_MONITORING" = false ]; then
    (cd "$wt" && ENVIRONMENT="$env" DEVELOPER_ID="$DEVELOPER_ID" \
      node_modules/.bin/tsx cdk/scripts/discover-monitoring.ts) >>"$log" 2>&1
    (cd "${wt}/cdk" && DEVELOPER_ID="$DEVELOPER_ID" ../node_modules/.bin/cdk synth --quiet \
      "${prefix}-monitoring" -c env="$env" -c skipMainStack=true \
      -o "${dir}/${side}.monitoring.out") >>"$log" 2>&1
  fi
}

cdk_diff() {
  local side=$1 dir=$2 prefix=$3
  local file="${dir}/${side}.cdk-diff.txt"
  # Run from the output folder so no cdk.json or context of either ref applies.
  (cd "$dir" && "$CDK" diff --app "${dir}/${side}.main.out" --all \
    --method template --no-color --context-lines 2) >"$file" 2>&1
  if [ "$SKIP_MONITORING" = false ]; then
    (cd "$dir" && "$CDK" diff --app "${dir}/${side}.monitoring.out" "${prefix}-monitoring" --exclusively \
      --method template --no-color --context-lines 2) >>"$file" 2>&1
  fi
}

process_env() {
  local env=$1
  local dir="${OUT}/${env}" prefix="$env" rc=0
  [ -n "$DEVELOPER_ID" ] && prefix="${DEVELOPER_ID}-${env}"
  mkdir -p "$dir"
  rm -f "${dir}/report.rc"

  use_credentials "$env"
  say "${env}: account ${ACCOUNT}, stacks ${prefix}-*"

  local monitoring_base=() monitoring_head=()
  if [ "$SKIP_MONITORING" = false ]; then
    monitoring_base=(--base "${dir}/base.monitoring.out")
    monitoring_head=(--head "${dir}/head.monitoring.out")
  fi

  synth base "$env" "$dir" "$prefix"
  synth head "$env" "$dir" "$prefix"
  say "${env}: diffing against the deployed stacks"
  cdk_diff base "$dir" "$prefix"
  cdk_diff head "$dir" "$prefix"

  say "${env}: writing the report"
  node "$REPORT_SCRIPT" --env "$env" --region "$REGION" --account "$ACCOUNT" \
    --base-label "${BASE_REF}" --head-label "${HEAD_REF}" \
    --base-version "$BASE_VERSION" --head-version "$HEAD_VERSION" \
    --base "${dir}/base.main.out" ${monitoring_base[@]+"${monitoring_base[@]}"} \
    --head "${dir}/head.main.out" ${monitoring_head[@]+"${monitoring_head[@]}"} \
    --base-diff "${dir}/base.cdk-diff.txt" --head-diff "${dir}/head.cdk-diff.txt" \
    --out "${dir}/report.md" || rc=$?
  # Only a report that ran leaves its exit code; anything else is a failure.
  echo "$rc" >"${dir}/report.rc"
}

RESULTS=()
WORST=0
for env in "${ENVS[@]}"; do
  # A subshell per environment, so one environment's credentials can't leak
  # into the next, and a failure stops only that environment. errexit is
  # switched on inside explicitly: it is ignored in a command that is tested.
  set +e
  (set -e; process_env "$env")
  set -e
  rc="$(cat "${OUT}/${env}/report.rc" 2>/dev/null || echo 3)"
  if [ "$rc" = 3 ]; then
    echo "${env}: failed. Last lines of its logs:" >&2
    tail -n 15 "${OUT}/${env}"/*.log "${OUT}/${env}"/*.cdk-diff.txt >&2 2>/dev/null || true
  fi
  case $rc in
    0) RESULTS+=("${env}: no changes to review") ;;
    1) RESULTS+=("${env}: BLOCKING problems") ;;
    2) RESULTS+=("${env}: changes to review") ;;
    *) RESULTS+=("${env}: FAILED (see ${OUT}/${env}/)") ; rc=3 ;;
  esac
  # Worst first: failed (3), blocking (1), review (2), clean (0).
  rank() { case $1 in 3) echo 3 ;; 1) echo 2 ;; 2) echo 1 ;; *) echo 0 ;; esac; }
  [ "$(rank "$rc")" -gt "$(rank "$WORST")" ] && WORST=$rc
done

{
  echo "# Environment diff: ${HEAD_REF} vs ${BASE_REF}"
  echo
  echo "- ${BASE_REF}: \`$(git -C "$REPO_ROOT" log -1 --format='%h %s' "$BASE_SHA")\` (v${BASE_VERSION})"
  echo "- ${HEAD_REF}: \`$(git -C "$REPO_ROOT" log -1 --format='%h %s' "$HEAD_SHA")\` (v${HEAD_VERSION})"
  echo "- $(date -u '+%Y-%m-%d %H:%M UTC')"
  echo
  for line in "${RESULTS[@]}"; do echo "- ${line}"; done
  echo
  for env in "${ENVS[@]}"; do
    [ -f "${OUT}/${env}/report.md" ] && cat "${OUT}/${env}/report.md" && echo
  done
} >"${OUT}/report.md"

echo
for line in "${RESULTS[@]}"; do say "$line"; done
say "Report: ${OUT}/report.md"
exit "$WORST"
