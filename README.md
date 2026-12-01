# GitHub OIDC CloudTrail flow

Browser app that queries AWS CloudTrail for GitHub Actions OIDC assumes and draws a **Sankey** of org → repo → branch/env → primary role → downstream role (thicker / deeper teal = more assumes). Vite + TypeScript SPA under [`web/`](web/) — no backend; AWS SDK v3 runs in the browser.

## Quick start

```bash
cd web
npm install
npm run dev
```

Open the printed local URL. Credential modes:

| Mode | Notes |
|------|--------|
| **Hub + hops** | One access key / secret / session + optional role ARNs (one per line). App `sts:AssumeRole`s into each, then scans hub + hops. |
| **Accounts file** | Paste or upload JSON/YAML `accounts: […]` (see [`web/public/accounts.example.json`](web/public/accounts.example.json)). |
| **Single** | One credential set, no hops. |

Shared fields: regions multi-select, lookback days (1–90). Credentials stay in memory only and are sent only to `*.amazonaws.com`. Prefer short-lived session tokens.

### SSO-assisted (no in-browser SSO)

IAM Identity Center login cannot run inside this static SPA (AWS requires a backend for `sso:account:access`). On the hosted site, open **Accounts file** and download `export-sso-accounts.sh` (also at `web/public/scripts/export-sso-accounts.sh`). Then:

```bash
aws sso login --profile my-sso
chmod +x export-sso-accounts.sh
./export-sso-accounts.sh --profile my-sso [--role-name CloudTrailRead]
```

Paste the printed JSON into **Accounts file**. Or use **Hub + hops** if one SSO permission set can assume audit roles elsewhere.

Then **Scan CloudTrail**. The app:

1. Paginates `LookupEvents` for `AssumeRoleWithWebIdentity` in each selected region (per session)
2. Keeps events from `token.actions.githubusercontent.com` (GitHub OIDC)
3. Collects primary role ARNs, then paginates `AssumeRole` and keeps calls whose `sessionIssuer` is one of those primaries
4. Streams into a live ECharts Sankey (`org → repo → branch|env → primary → downstream`); toggle **Show chained roles**; org/repo wildcard filters; click for detail; export CSV

```bash
npm run build     # → web/dist (relative asset paths for GitHub Pages)
npm run preview   # serve the build locally
npm run test:parse
```

## GitHub Pages

Vite `base` is `./` so the build works under `https://<user>.github.io/<repo>/`. Workflow [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) builds `web/` and publishes via **Actions → Pages**.

Enable once: repo **Settings → Pages → Source: GitHub Actions**.

Treat the hosted page like any third-party site when pasting AWS credentials — use short-lived tokens only.

## IAM

Minimum for each scan identity:

```json
{
  "Effect": "Allow",
  "Action": ["cloudtrail:LookupEvents"],
  "Resource": "*"
}
```

Hub hops also need `sts:AssumeRole` on the listed role ARNs (and those roles must trust the hub).

## Limits

- `LookupEvents` throttles easily (often HTTP 400 `Rate exceeded`). The scanner paces pages (~350ms), backs off with retries + jitter on throttle, and pauses between regions. Chain (`AssumeRole`) scans cap pages per region (default 40). Progress shows retry waits; Cancel still aborts mid-backoff.
- Roles appear only if they were **assumed** in the lookback window (no IAM ListRoles in v1).
- Large graphs cap rare repos / branch-env values / roles / downstream into **other** buckets. Flow thickness uses raw assume counts; **scroll** over the chart expands vertical spacing (Ctrl/Cmd+scroll zooms; drag pans).
- Click a Sankey node or flow to focus the bottom list; **Show all flows** clears the selection.
- Do not paste long-lived keys into a page you do not host/trust.

## Layout

| Path | Purpose |
|------|---------|
| `web/` | Vite + TypeScript SPA (source, `public/`, package manifests) |
| `web/public/scripts/export-sso-accounts.sh` | SSO helper (hosted + UI download) |
| `.github/workflows/` | GitHub Pages build + deploy |
