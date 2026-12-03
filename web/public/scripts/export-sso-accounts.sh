#!/usr/bin/env bash
# Export SSO temp creds as JSON for the OIDC Sankey "Accounts file" paste box.
#
# How it works:
#   1. One `aws sso login` opens an Identity Center session (not per-role).
#   2. Prefer: every ~/.aws/config profile that shares this SSO start URL /
#      sso_session → `aws configure export-credentials` for each.
#   3. Else / also: SSO APIs (list-accounts → list-account-roles →
#      get-role-credentials) via the cached access token, so assigned
#      accounts export even without a config profile per account.
#
# Usage:
#   aws sso login --profile my-sso
#   ./export-sso-accounts.sh --profile my-sso [--role-name NAME] [--region REGION]
#
# Requires: aws CLI v2, jq
set -euo pipefail

PROFILE=""
ROLE_FILTER=""
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --role-name) ROLE_FILTER="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,16p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$PROFILE" ]]; then
  echo "Usage: $0 --profile <sso-profile> [--role-name NAME] [--region REGION]" >&2
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required" >&2
  exit 1
fi

if ! command -v aws >/dev/null 2>&1; then
  echo "aws CLI is required" >&2
  exit 1
fi

die_login() {
  echo "No usable SSO session. Run: aws sso login --profile $PROFILE" >&2
  exit 1
}

# Resolve start URL / SSO region for legacy profiles and sso_session profiles.
resolve_sso_meta() {
  local profile="$1"
  local start session sso_region

  start=$(aws configure get sso_start_url --profile "$profile" 2>/dev/null || true)
  session=$(aws configure get sso_session --profile "$profile" 2>/dev/null || true)
  sso_region=$(aws configure get sso_region --profile "$profile" 2>/dev/null || true)

  if [[ -z "$start" && -n "$session" ]]; then
    start=$(aws configure get sso_start_url --sso-session "$session" 2>/dev/null || true)
  fi
  if [[ -z "$sso_region" && -n "$session" ]]; then
    sso_region=$(aws configure get sso_region --sso-session "$session" 2>/dev/null || true)
  fi
  sso_region="${sso_region:-$REGION}"

  printf '%s\t%s\t%s\n' "${start:-}" "${session:-}" "$sso_region"
}

normalize_url() {
  local u="${1:-}"
  u="${u%/}"
  printf '%s' "$u"
}

profiles_share_sso() {
  local candidate="$1"
  local cand_start cand_session cand_region
  IFS=$'\t' read -r cand_start cand_session cand_region < <(resolve_sso_meta "$candidate")

  if [[ -n "$SEED_SESSION" && -n "$cand_session" && "$cand_session" == "$SEED_SESSION" ]]; then
    return 0
  fi
  if [[ -n "$SEED_START" && -n "$cand_start" && "$(normalize_url "$cand_start")" == "$(normalize_url "$SEED_START")" ]]; then
    return 0
  fi
  return 1
}

# Cached OIDC access token for start URL (skip client-registration JSON).
find_access_token() {
  local start_url="$1"
  local cache_dir="${AWS_SSO_CACHE_DIR:-$HOME/.aws/sso/cache}"
  local want f tok exp now best_tok="" best_exp=0

  [[ -d "$cache_dir" ]] || return 1
  want=$(normalize_url "$start_url")
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%S)

  for f in "$cache_dir"/*.json; do
    [[ -f "$f" ]] || continue
    tok=$(jq -r --arg u "$want" '
      select(.accessToken != null and .accessToken != "")
      | select((.startUrl // "") | sub("/$";"") == $u)
      | .accessToken
    ' "$f" 2>/dev/null || true)
    [[ -n "$tok" && "$tok" != "null" ]] || continue
    exp=$(jq -r '.expiresAt // empty' "$f" 2>/dev/null || true)
    # Prefer non-expired; otherwise keep first match.
    if [[ -n "$exp" && "$exp" < "$now" ]]; then
      continue
    fi
    # Prefer latest expiry among valid tokens.
    if [[ -z "$best_tok" || ( -n "$exp" && "$exp" > "${best_exp_str:-}" ) ]]; then
      best_tok="$tok"
      best_exp_str="${exp:-}"
    fi
  done

  [[ -n "$best_tok" ]] || return 1
  printf '%s' "$best_tok"
}

append_account() {
  local name="$1" ak="$2" sk="$3" st="$4" region="$5" account_id="$6" role_name="$7"
  OUT=$(echo "$OUT" | jq \
    --arg name "$name" \
    --arg ak "$ak" \
    --arg sk "$sk" \
    --arg st "$st" \
    --arg region "$region" \
    --arg aid "$account_id" \
    --arg role "$role_name" \
    '
    . as $root
    | ($aid + "|" + $role) as $key
    | if ($root._seen[$key] == true) then $root
      else
        $root
        | ._seen[$key] = true
        | .accounts += [{
            name: $name,
            aws_access_key_id: $ak,
            aws_secret_access_key: $sk,
            aws_session_token: $st,
            region: $region
          }]
      end
    ')
}

export_via_profile() {
  local p="$1"
  local aid role label creds ak sk st pref_region

  aid=$(aws configure get sso_account_id --profile "$p" 2>/dev/null || true)
  role=$(aws configure get sso_role_name --profile "$p" 2>/dev/null || true)
  [[ -n "$aid" && -n "$role" ]] || return 0

  if [[ -n "$ROLE_FILTER" && "$role" != "$ROLE_FILTER" ]]; then
    return 0
  fi

  echo "Exporting profile $p ($aid / $role) …" >&2
  if ! creds=$(aws configure export-credentials --profile "$p" --format process 2>/dev/null); then
    echo "  skip $p: export-credentials failed (login expired?)" >&2
    return 0
  fi

  ak=$(echo "$creds" | jq -r '.AccessKeyId // .accessKeyId // empty')
  sk=$(echo "$creds" | jq -r '.SecretAccessKey // .secretAccessKey // empty')
  st=$(echo "$creds" | jq -r '.SessionToken // .sessionToken // empty')
  if [[ -z "$ak" || -z "$sk" ]]; then
    echo "  skip $p: empty credentials" >&2
    return 0
  fi

  pref_region=$(aws configure get region --profile "$p" 2>/dev/null || true)
  pref_region="${pref_region:-$REGION}"
  label="${p}"
  append_account "$label" "$ak" "$sk" "$st" "$pref_region" "$aid" "$role"
}

IFS=$'\t' read -r SEED_START SEED_SESSION SSO_REGION < <(resolve_sso_meta "$PROFILE")
SSO_REGION="${SSO_REGION:-$REGION}"

if [[ -z "$SEED_START" && -z "$SEED_SESSION" ]]; then
  echo "Profile '$PROFILE' is not an SSO profile (no sso_start_url / sso_session)." >&2
  exit 1
fi

OUT='{"accounts":[],"_seen":{}}'

# --- Path A: sibling config profiles sharing this SSO login ---------------
sibling_count=0
while IFS= read -r p; do
  [[ -n "$p" ]] || continue
  if profiles_share_sso "$p"; then
    export_via_profile "$p"
    sibling_count=$((sibling_count + 1))
  fi
done < <(aws configure list-profiles 2>/dev/null || true)

# --- Path B: Identity Center account/role listing via cached token --------
TOKEN=""
if [[ -n "$SEED_START" ]]; then
  TOKEN=$(find_access_token "$SEED_START" || true)
fi

if [[ -n "$TOKEN" ]]; then
  echo "Discovering accounts via SSO APIs (region $SSO_REGION) …" >&2
  accounts_err=$(mktemp)
  accounts_tmp=$(mktemp)
  trap 'rm -f "$accounts_err" "$accounts_tmp"' EXIT

  if ! aws sso list-accounts \
      --access-token "$TOKEN" \
      --region "$SSO_REGION" \
      --output json >"$accounts_tmp" 2>"$accounts_err"; then
    echo "list-accounts failed:" >&2
    cat "$accounts_err" >&2
  else
    while IFS= read -r row; do
      aid=$(echo "$row" | jq -r '.accountId')
      aname=$(echo "$row" | jq -r '.accountName // .accountId')

      roles_err=$(mktemp)
      if ! roles_json=$(aws sso list-account-roles \
          --access-token "$TOKEN" \
          --account-id "$aid" \
          --region "$SSO_REGION" \
          --output json 2>"$roles_err"); then
        echo "skip $aname ($aid): list-account-roles failed: $(tr '\n' ' ' <"$roles_err")" >&2
        rm -f "$roles_err"
        continue
      fi
      rm -f "$roles_err"

      roles_json=$(echo "$roles_json" | jq -c '[.roleList[].roleName]')
      if [[ -n "$ROLE_FILTER" ]]; then
        roles_json=$(echo "$roles_json" | jq -c --arg r "$ROLE_FILTER" '[.[] | select(. == $r)]')
      fi

      role_count=$(echo "$roles_json" | jq 'length')
      if [[ "$role_count" -eq 0 ]]; then
        echo "skip $aname ($aid): no matching roles${ROLE_FILTER:+ (filter: $ROLE_FILTER)}" >&2
        continue
      fi

      # One session per account: prefer --role-name match, else first role.
      pick=$(echo "$roles_json" | jq -r '.[0]')

      echo "Fetching credentials for $aname / $pick …" >&2
      creds_err=$(mktemp)
      if ! creds=$(aws sso get-role-credentials \
          --access-token "$TOKEN" \
          --account-id "$aid" \
          --role-name "$pick" \
          --region "$SSO_REGION" \
          --output json 2>"$creds_err"); then
        echo "skip $aname / $pick: $(tr '\n' ' ' <"$creds_err")" >&2
        rm -f "$creds_err"
        continue
      fi
      rm -f "$creds_err"

      ak=$(echo "$creds" | jq -r '.roleCredentials.accessKeyId')
      sk=$(echo "$creds" | jq -r '.roleCredentials.secretAccessKey')
      st=$(echo "$creds" | jq -r '.roleCredentials.sessionToken')
      label="${aname}-${pick}"
      append_account "$label" "$ak" "$sk" "$st" "$REGION" "$aid" "$pick"
    done < <(jq -c '.accountList[]?' "$accounts_tmp")
  fi
elif [[ "$sibling_count" -eq 0 ]]; then
  echo "No SSO access token in ~/.aws/sso/cache for start URL:" >&2
  echo "  ${SEED_START:-'(unknown)'}" >&2
  die_login
fi

count=$(echo "$OUT" | jq '.accounts | length')
if [[ "$count" -eq 0 ]]; then
  echo "No credentials exported." >&2
  if [[ "$sibling_count" -le 1 ]]; then
    echo "Tip: add more profiles in ~/.aws/config with the same sso_start_url" >&2
    echo "     (or sso_session) and different sso_account_id / sso_role_name," >&2
    echo "     then re-run after one aws sso login. Or fix SSO API discovery" >&2
    echo "     (token region / assignments)." >&2
  fi
  exit 1
fi

echo "$OUT" | jq '{accounts}'
echo "Exported $count account session(s). Paste into the web app Accounts file box." >&2
