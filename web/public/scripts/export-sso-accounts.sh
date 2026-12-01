#!/usr/bin/env bash
# After `aws sso login`, export temporary credentials for assigned
# accounts/roles as JSON for the OIDC Sankey "Accounts file" paste box.
#
# Usage:
#   aws sso login --profile my-sso
#   ./export-sso-accounts.sh --profile my-sso [--role-name CloudTrailRead] [--region us-east-1]
#
# Requires: aws CLI v2 with SSO configured, jq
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
      sed -n '2,12p' "$0"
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

# Resolve SSO start URL + account list from the profile cache via CLI.
ACCOUNTS_JSON=$(aws configure export-credentials --profile "$PROFILE" --format process 2>/dev/null || true)

# Prefer listing accounts the SSO session can access.
START_URL=$(aws configure get sso_start_url --profile "$PROFILE" || true)
SSO_REGION=$(aws configure get sso_region --profile "$PROFILE" || echo "$REGION")
ACCOUNT_ID=$(aws configure get sso_account_id --profile "$PROFILE" || true)
ROLE_NAME=$(aws configure get sso_role_name --profile "$PROFILE" || true)

accounts_tmp=$(mktemp)
trap 'rm -f "$accounts_tmp"' EXIT

if [[ -n "$START_URL" ]]; then
  # Use access token from SSO cache (same as AWS CLI after login).
  CACHE_DIR="${AWS_SSO_CACHE_DIR:-$HOME/.aws/sso/cache}"
  TOKEN=""
  if [[ -d "$CACHE_DIR" ]]; then
    for f in "$CACHE_DIR"/*.json; do
      [[ -f "$f" ]] || continue
      cand=$(jq -r --arg u "$START_URL" 'select(.startUrl==$u) | .accessToken // empty' "$f" 2>/dev/null || true)
      if [[ -n "$cand" && "$cand" != "null" ]]; then
        TOKEN="$cand"
        break
      fi
    done
  fi

  if [[ -n "$TOKEN" ]]; then
    aws sso list-accounts --access-token "$TOKEN" --region "$SSO_REGION" \
      --query 'accountList[].{accountId:accountId,accountName:accountName}' --output json \
      > "$accounts_tmp" || echo '[]' > "$accounts_tmp"
  else
    echo "[]" > "$accounts_tmp"
  fi
else
  echo "[]" > "$accounts_tmp"
fi

# Fallback: single account from profile
if [[ "$(jq 'length' "$accounts_tmp")" -eq 0 && -n "$ACCOUNT_ID" ]]; then
  jq -n --arg id "$ACCOUNT_ID" --arg name "${ACCOUNT_ID}" \
    '[{accountId:$id, accountName:$name}]' > "$accounts_tmp"
fi

if [[ "$(jq 'length' "$accounts_tmp")" -eq 0 ]]; then
  echo "No SSO accounts found. Run: aws sso login --profile $PROFILE" >&2
  exit 1
fi

OUT='{"accounts":[]}'

while IFS= read -r row; do
  aid=$(echo "$row" | jq -r '.accountId')
  aname=$(echo "$row" | jq -r '.accountName // .accountId')

  roles_json='[]'
  if [[ -n "${TOKEN:-}" ]]; then
    roles_json=$(aws sso list-account-roles \
      --access-token "$TOKEN" \
      --account-id "$aid" \
      --region "$SSO_REGION" \
      --query 'roleList[].roleName' --output json 2>/dev/null || echo '[]')
  elif [[ -n "$ROLE_NAME" ]]; then
    roles_json=$(jq -n --arg r "$ROLE_NAME" '[$r]')
  fi

  if [[ -n "$ROLE_FILTER" ]]; then
    roles_json=$(echo "$roles_json" | jq --arg r "$ROLE_FILTER" '[.[] | select(.==$r)]')
  fi

  role_count=$(echo "$roles_json" | jq 'length')
  if [[ "$role_count" -eq 0 ]]; then
    echo "skip $aname ($aid): no roles" >&2
    continue
  fi

  # Prefer filtered / profile role; else first role
  pick=$(echo "$roles_json" | jq -r '.[0]')
  if [[ -n "$ROLE_NAME" ]] && echo "$roles_json" | jq -e --arg r "$ROLE_NAME" 'index($r) != null' >/dev/null; then
    pick="$ROLE_NAME"
  fi

  echo "Fetching credentials for $aname / $pick …" >&2
  # Temporary profile via env for get-role-credentials path:
  # Use aws sso get-role-credentials when we have a token; else export-credentials.
  if [[ -n "${TOKEN:-}" ]]; then
    creds=$(aws sso get-role-credentials \
      --access-token "$TOKEN" \
      --account-id "$aid" \
      --role-name "$pick" \
      --region "$SSO_REGION" \
      --output json)
    ak=$(echo "$creds" | jq -r '.roleCredentials.accessKeyId')
    sk=$(echo "$creds" | jq -r '.roleCredentials.secretAccessKey')
    st=$(echo "$creds" | jq -r '.roleCredentials.sessionToken')
  else
    # Profile already targets one account/role
    if [[ -n "$ACCOUNTS_JSON" ]]; then
      ak=$(echo "$ACCOUNTS_JSON" | jq -r '.AccessKeyId // .accessKeyId')
      sk=$(echo "$ACCOUNTS_JSON" | jq -r '.SecretAccessKey // .secretAccessKey')
      st=$(echo "$ACCOUNTS_JSON" | jq -r '.SessionToken // .sessionToken')
    else
      echo "Could not export credentials for $aid" >&2
      continue
    fi
  fi

  label="${aname}-${pick}"
  OUT=$(echo "$OUT" | jq \
    --arg name "$label" \
    --arg ak "$ak" \
    --arg sk "$sk" \
    --arg st "$st" \
    --arg region "$REGION" \
    '.accounts += [{
      name: $name,
      aws_access_key_id: $ak,
      aws_secret_access_key: $sk,
      aws_session_token: $st,
      region: $region
    }]')
done < <(jq -c '.[]' "$accounts_tmp")

count=$(echo "$OUT" | jq '.accounts | length')
if [[ "$count" -eq 0 ]]; then
  echo "No credentials exported." >&2
  exit 1
fi

echo "$OUT" | jq .
echo "Exported $count account session(s). Paste into the web app Accounts file box." >&2
