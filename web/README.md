# GitHub OIDC CloudTrail heatmap (web)

Vite + TypeScript SPA. No backend — AWS SDK v3 runs in the browser.

```bash
npm install
npm run dev       # local UI
npm run build     # → dist/ (relative asset paths for GitHub Pages)
npm run preview
npm run test:parse
```

## Credential modes

- **Hub + hops** — hub keys + optional role ARN list (`sts:AssumeRole` per ARN).
- **Accounts file** — paste/upload JSON or simple YAML (`accounts` list). Example: [`public/accounts.example.json`](public/accounts.example.json).
- **Single** — one credential set.

SSO: Identity Center cannot authenticate inside this SPA. The UI **Accounts file** tab hosts a download of [`public/scripts/export-sso-accounts.sh`](public/scripts/export-sso-accounts.sh) — run locally after `aws sso login`, or use hub hops from an SSO session that can assume into audit roles.

## Scan behavior

1. `LookupEvents` / `AssumeRoleWithWebIdentity` → GitHub OIDC primaries  
2. `LookupEvents` / `AssumeRole` filtered to those primaries → chain edges  
3. Sankey: org → repo → branch|env → primary role → downstream role  

## GitHub Pages

Build uses `base: './'` so assets resolve under project sites (`https://<user>.github.io/<repo>/`) and user/org root sites. `public/.nojekyll` is copied into `dist/` so Jekyll does not touch the publish tree.

From the **repo root** (this package’s parent), workflow [`.github/workflows/deploy-pages.yml`](../.github/workflows/deploy-pages.yml) builds `web/` and deploys with GitHub Actions Pages.

One-time setup in the GitHub repo:

1. **Settings → Pages → Build and deployment → Source:** GitHub Actions
2. Push to `main`/`master` (or run the workflow manually)

Trust note: anyone who can change the published JS can change what happens with pasted credentials. Prefer short-lived session tokens; only use a Pages URL you trust.

Source:

| Path | Role |
|------|------|
| `src/main.ts` | UI wiring |
| `src/lib/cloudtrail.ts` | `LookupEvents` pagination (OIDC + chains) |
| `src/lib/githubIdentity.ts` | Parse GitHub OIDC + chain AssumeRole events |
| `src/lib/aggregate.ts` | Sankey model / table / CSV |
| `src/lib/sankey.ts` | ECharts Sankey |
| `src/lib/accountsConfig.ts` | Accounts JSON/YAML parse |
| `src/lib/stsAssume.ts` | Hub role hops |
| `public/scripts/export-sso-accounts.sh` | SSO helper (shipped with Pages / UI download) |
