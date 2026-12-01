import "./style.css";
import {
  accountIdFromArn,
  type ParsedAssume,
  type ParsedChainAssume,
} from "./lib/githubIdentity";
import {
  CLOUDTRAIL_REGIONS,
  scanSessions,
  type AwsCreds,
  type NamedSession,
} from "./lib/cloudtrail";
import {
  buildSankey,
  buildTableRows,
  detailForSelection,
  matchingPaths,
  tableRowsFromPaths,
  toCsv,
  uniqueRoles,
  type FilterState,
  type PathDetail,
  type TableRow,
} from "./lib/aggregate";
import {
  createSankey,
  type SankeySelection,
} from "./lib/sankey";
import { attachViewport, type ViewportHandle } from "./lib/viewport";
import {
  parseAccountsText,
  parseRoleArnList,
} from "./lib/accountsConfig";
import { resolveHubSessions } from "./lib/stsAssume";

const app = document.querySelector<HTMLDivElement>("#app")!;

app.innerHTML = `
  <header class="page-header">
    <h1 class="page-title">See which repos assume your roles</h1>
    <p class="lede">
      This page queries CloudTrail <code>LookupEvents</code> in
      your browser for GitHub Actions OIDC <code>AssumeRoleWithWebIdentity</code>,
      then maps <strong>org → repo → branch/env → primary role → downstream role</strong>.
      Downstream means <em>any</em> role those primary roles later assumed
      (<code>AssumeRole</code> in the trail), not the hop ARNs or accounts you enter for scanning.
    </p>
  </header>

  <section class="panel panel-collapsible" id="creds-panel" aria-labelledby="creds-title">
    <div class="panel-head">
      <h2 id="creds-title">AWS credentials</h2>
      <button
        type="button"
        class="secondary collapse-btn"
        id="creds-toggle"
        aria-expanded="true"
        aria-controls="creds-body"
      >
        Minimize
      </button>
    </div>
    <div class="panel-body" id="creds-body">
      <p class="banner" role="note">
        <strong>Credentials stay in memory only</strong> — never stored, never sent
        anywhere except <code>*.amazonaws.com</code>.
        Prefer short-lived session tokens.
      </p>
      <div class="cred-modes" role="tablist" aria-label="Credential mode">
        <button type="button" class="cred-mode is-active" role="tab" aria-selected="true" data-mode="single" id="mode-single">Single</button>
        <button type="button" class="cred-mode" role="tab" aria-selected="false" data-mode="hub" id="mode-hub">Hub + hops</button>
        <button type="button" class="cred-mode" role="tab" aria-selected="false" data-mode="accounts" id="mode-accounts">Accounts file</button>
      </div>
      <form id="scan-form" class="grid-form" autocomplete="off">
        <div class="span-2 span-4 mode-pane" data-mode-pane="single" id="pane-single">
          <p class="field-hint mode-hint">
            One credential set for a single account (CloudTrail access only).
          </p>
        </div>
        <div class="span-2 span-4 mode-pane" data-mode-pane="hub" id="pane-hub" hidden>
          <p class="field-hint mode-hint">
            One hub identity, then optional role ARNs to <code>sts:AssumeRole</code> into
            more accounts so those trails can be scanned (hub first, then each hop).
            Hops are scan access only. They are not the Sankey “downstream role” column.
          </p>
        </div>
        <div class="span-2 span-4 mode-pane" data-mode-pane="accounts" id="pane-accounts" hidden>
          <p class="field-hint mode-hint">
            Paste JSON (or simple YAML) with an <code>accounts</code> list of identities
            used to <em>query</em> CloudTrail. Each account must include <code>region</code>
            (or <code>regions</code>).
            Listed accounts are not the downstream roles on the graph.
            See <a href="./accounts.example.json" download="accounts.example.json">accounts.example.json</a>.
          </p>
          <div class="sso-assist span-2 span-4">
            <p class="field-hint mode-hint">
              Prefer SSO? Download the helper, run it locally after
              <code>aws sso login</code>, then paste the JSON below.
            </p>
            <a
              class="secondary download-link"
              href="./scripts/export-sso-accounts.sh"
              download="export-sso-accounts.sh"
              id="download-sso-script"
            >Download export-sso-accounts.sh</a>
            <pre class="sso-cmd" aria-label="Example SSO export commands">aws sso login --profile my-sso
chmod +x export-sso-accounts.sh
./export-sso-accounts.sh --profile my-sso</pre>
          </div>
          <label class="span-2 span-4">
            Accounts JSON / YAML
            <textarea id="accountsText" rows="8" spellcheck="false" placeholder='{ "accounts": [ { "name": "…", "aws_access_key_id": "…", … } ] }'></textarea>
          </label>
          <label class="file-upload">
            <span>Or upload file</span>
            <input type="file" id="accountsFile" accept=".json,.yaml,.yml,application/json,text/yaml,text/plain" />
          </label>
        </div>
        <div class="span-2 span-4 cred-fields" id="cred-fields">
          <div class="cred-fields-grid">
            <label>
              Access key ID
              <input id="accessKeyId" name="accessKeyId" spellcheck="false" />
            </label>
            <label>
              Secret access key
              <input id="secretAccessKey" name="secretAccessKey" type="password" spellcheck="false" />
            </label>
            <label class="span-2">
              Session token (optional)
              <input id="sessionToken" name="sessionToken" spellcheck="false" />
            </label>
          </div>
        </div>
        <label class="span-2 span-4 hop-fields" id="hop-fields" hidden>
          Scan hop role ARNs (optional, one per line)
          <textarea id="hopRoleArns" rows="3" spellcheck="false" placeholder="arn:aws:iam::123456789012:role/CloudTrailRead"></textarea>
        </label>
        <label class="hop-fields" id="external-id-field" hidden>
          External ID (optional)
          <input id="externalId" name="externalId" spellcheck="false" />
        </label>
        <div class="span-2 regions-field" id="regions-field">
          <span class="regions-label" id="regions-label">Regions</span>
          <div class="regions-dropdown" id="regions-dropdown">
            <button
              type="button"
              class="regions-trigger"
              id="regions-trigger"
              aria-haspopup="listbox"
              aria-expanded="false"
              aria-labelledby="regions-label regions-summary"
            >
              <span class="regions-summary" id="regions-summary">us-east-1</span>
              <span class="regions-chevron" aria-hidden="true">▾</span>
            </button>
            <div
              class="regions-menu"
              id="regions-menu"
              role="listbox"
              aria-multiselectable="true"
              hidden
            >
              <div class="region-actions">
                <button type="button" class="secondary btn-sm" id="regions-all">Select all</button>
                <button type="button" class="secondary btn-sm" id="regions-clear">Clear</button>
              </div>
              <div class="regions-options" id="regions-options"></div>
            </div>
          </div>
          <span class="field-hint">
            Event History is per-region — pick every region where assumes may appear.
          </span>
        </div>
        <label>
          Lookback days (1–90)
          <input id="days" name="days" type="number" min="1" max="90" value="30" required />
        </label>
        <div class="actions span-2 span-4">
          <button type="submit" class="primary" id="scan-btn">Scan CloudTrail</button>
          <button type="button" class="secondary" id="cancel-btn" disabled>Cancel</button>
          <span class="progress" id="progress" aria-live="polite"></span>
        </div>
        <p class="iam-hint span-2 span-4">
          Minimum IAM: <code>cloudtrail:LookupEvents</code>.
          Hub hops also need <code>sts:AssumeRole</code> on listed scan role ARNs.
          SSO: download the export script from <strong>Accounts file</strong> (runs on your machine).
          Graph downstream roles = trail <code>AssumeRole</code> targets from primary OIDC roles (any role observed), not these scan identities.
        </p>
      </form>
    </div>
  </section>

  <section class="panel panel-hero" id="results" aria-labelledby="flow-title">
    <div class="panel-head">
      <h2 id="flow-title">The Flow</h2>
    </div>
    <div class="filters" id="results-tools" hidden>
      <label>
        <span class="filter-label-row">
          Org filter
          <button
            type="button"
            class="info-tip"
            aria-label="Org filter syntax"
            data-tip="Case-insensitive glob. * matches any characters (platform*, *corp). Prefix with ! to exclude matches (!*corp = all orgs except those ending in corp). Leave empty for all."
          >i</button>
        </span>
        <input
          id="orgFilter"
          type="search"
          placeholder="platform* or !*corp"
          spellcheck="false"
          autocomplete="off"
        />
      </label>
      <label>
        <span class="filter-label-row">
          Repo filter
          <button
            type="button"
            class="info-tip"
            aria-label="Repo filter syntax"
            data-tip="Case-insensitive glob on short name or org/repo. * matches any characters (*api, security*). Prefix with ! to exclude (!*security = every repo except those ending in security). Leave empty for all."
          >i</button>
        </span>
        <input
          id="repoFilter"
          type="search"
          placeholder="*api or !*security"
          spellcheck="false"
          autocomplete="off"
        />
      </label>
      <label>
        Role filter
        <select id="roleFilter"><option value="">All</option></select>
      </label>
      <label>
        Min path count
        <input id="minCount" type="number" min="1" value="1" />
      </label>
      <label>
        Max path count
        <input
          id="maxCount"
          type="number"
          min="1"
          placeholder="No max"
          title="Leave empty for no upper bound"
        />
      </label>
      <div class="filters-actions">
        <label class="check">
          <span class="filter-label-row">
            <input id="showChains" type="checkbox" checked />
            Show chained roles
            <button
              type="button"
              class="info-tip"
              aria-label="What chained roles means"
              data-tip="When on, the Sankey adds a column for any role a GitHub OIDC primary role later assumed (CloudTrail AssumeRole). That is discovered from the trail, not from hub hop ARNs or the accounts file."
            >i</button>
          </span>
        </label>
        <label class="check">
          <input id="hideLabels" type="checkbox" />
          Hide labels
        </label>
        <button type="button" class="secondary" id="export-csv" disabled>Export CSV</button>
      </div>
    </div>

    <div class="sankey-shell">
      <div class="sankey-toolbar" id="sankey-toolbar" hidden>
        <button type="button" class="icon-btn secondary" id="zoom-out" aria-label="Zoom out" title="Zoom out (or Ctrl+scroll)">−</button>
        <button type="button" class="icon-btn secondary" id="zoom-in" aria-label="Zoom in" title="Zoom in (or Ctrl+scroll)">+</button>
        <button type="button" class="secondary" id="zoom-reset" aria-label="Reset view">Reset view</button>
        <span class="hint" id="view-label">Spacing 1.0× · Zoom 100%</span>
        <span class="hint">Scroll = expand flows · Ctrl+scroll = zoom · drag = pan</span>
      </div>
      <div class="sankey-viewport" id="sankey-viewport">
        <div class="flow-empty" id="flow-empty">
          <p class="flow-empty-title">No flow yet</p>
          <p class="flow-empty-copy" id="flow-empty-copy">
            Scan CloudTrail to map which repos assume your roles.
          </p>
          <button type="button" class="primary" id="flow-empty-scan">
            Go to Scan CloudTrail
          </button>
        </div>
        <div class="sankey-canvas" id="sankey-canvas" hidden>
          <div id="sankey" role="img" aria-label="Scan CloudTrail to populate the OIDC assume flow"></div>
        </div>
      </div>
      <aside class="detail" id="detail" hidden aria-live="polite"></aside>
    </div>
  </section>

  <section class="panel" id="table-panel" hidden>
    <div class="panel-head table-panel-head">
      <div class="table-heading">
        <h2 id="table-title">Assumes by role × repo × branch</h2>
        <p class="table-sub" id="table-sub"></p>
      </div>
      <button type="button" class="secondary" id="table-clear" hidden>
        Show all flows
      </button>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Count</th>
            <th>Flow</th>
          </tr>
        </thead>
        <tbody id="table-body"></tbody>
      </table>
    </div>
  </section>

  <p class="footer-note">Research tool · credentials never leave this browser except to AWS APIs.</p>
`;

let assumes: ParsedAssume[] = [];
let chains: ParsedChainAssume[] = [];
let didScan = false;
type CredMode = "hub" | "accounts" | "single";
let credMode: CredMode = "single";
let abortCtrl: AbortController | null = null;
let sankey: ReturnType<typeof createSankey> | null = null;
let viewport: ViewportHandle | null = null;

const progressEl = document.querySelector<HTMLElement>("#progress")!;
const scanBtn = document.querySelector<HTMLButtonElement>("#scan-btn")!;
const cancelBtn = document.querySelector<HTMLButtonElement>("#cancel-btn")!;
const tablePanel = document.querySelector<HTMLElement>("#table-panel")!;
const tableTitle = document.querySelector<HTMLElement>("#table-title")!;
const tableSub = document.querySelector<HTMLElement>("#table-sub")!;
const tableClear = document.querySelector<HTMLButtonElement>("#table-clear")!;
const detailEl = document.querySelector<HTMLElement>("#detail")!;
const tableBody = document.querySelector<HTMLElement>("#table-body")!;
const orgFilter = document.querySelector<HTMLInputElement>("#orgFilter")!;
const repoFilter = document.querySelector<HTMLInputElement>("#repoFilter")!;
const roleFilter = document.querySelector<HTMLSelectElement>("#roleFilter")!;
const viewLabel = document.querySelector<HTMLElement>("#view-label")!;
const FLOW_SPACING_MIN = 1;
const FLOW_SPACING_MAX = 8;
const FLOW_SPACING_STEP = 0.25;
let flowSpacing = 1;
let viewportZoom = 1;
let lastSankeyModel: ReturnType<typeof buildSankey> | null = null;
let activeSelection: SankeySelection | null = null;
let activeDetail: PathDetail | null = null;

function updateViewLabel() {
  viewLabel.textContent = `Spacing ${flowSpacing.toFixed(1)}× · Zoom ${Math.round(viewportZoom * 100)}%`;
}

function setFlowSpacing(next: number, rerender = true) {
  const clamped = Math.min(
    FLOW_SPACING_MAX,
    Math.max(FLOW_SPACING_MIN, Math.round(next / FLOW_SPACING_STEP) * FLOW_SPACING_STEP),
  );
  if (clamped === flowSpacing && rerender) {
    updateViewLabel();
    return false;
  }
  flowSpacing = clamped;
  updateViewLabel();
  if (rerender && lastSankeyModel && sankey) {
    sankey.render(lastSankeyModel, sankeyOpts());
  }
  return true;
}

function showSankeyLabels(): boolean {
  return !document.querySelector<HTMLInputElement>("#hideLabels")!.checked;
}

function sankeyOpts(
  extra: { selection?: SankeySelection | null } = {},
): Parameters<NonNullable<typeof sankey>["render"]>[1] {
  return {
    spacing: flowSpacing,
    showLabels: showSankeyLabels(),
    ...extra,
  };
}
const credsPanel = document.querySelector<HTMLElement>("#creds-panel")!;
const credsToggle = document.querySelector<HTMLButtonElement>("#creds-toggle")!;
const resultsTools = document.querySelector<HTMLElement>("#results-tools")!;
const sankeyToolbar = document.querySelector<HTMLElement>("#sankey-toolbar")!;
const flowEmpty = document.querySelector<HTMLElement>("#flow-empty")!;
const flowEmptyCopy = document.querySelector<HTMLElement>("#flow-empty-copy")!;
const sankeyCanvas = document.querySelector<HTMLElement>("#sankey-canvas")!;
const sankeyEl = document.querySelector<HTMLElement>("#sankey")!;
const exportCsvBtn = document.querySelector<HTMLButtonElement>("#export-csv")!;
const sankeyViewport = document.querySelector<HTMLElement>("#sankey-viewport")!;
const regionsDropdown = document.querySelector<HTMLElement>("#regions-dropdown")!;
const regionsTrigger = document.querySelector<HTMLButtonElement>("#regions-trigger")!;
const regionsMenu = document.querySelector<HTMLElement>("#regions-menu")!;
const regionsOptions = document.querySelector<HTMLElement>("#regions-options")!;
const regionsSummary = document.querySelector<HTMLElement>("#regions-summary")!;

const selectedRegionSet = new Set<string>(["us-east-1"]);

function populateRegions() {
  regionsOptions.innerHTML = CLOUDTRAIL_REGIONS.map((r) => {
    const checked = selectedRegionSet.has(r) ? "checked" : "";
    return `<label class="region-option">
      <input type="checkbox" value="${r}" ${checked} />
      <span>${r}</span>
    </label>`;
  }).join("");
}

function syncRegionSummary() {
  const selected = selectedRegions();
  regionsSummary.textContent = selected.length
    ? selected.join(", ")
    : "Select regions…";
  regionsSummary.classList.toggle("is-placeholder", selected.length === 0);
  regionsTrigger.classList.toggle("is-empty", selected.length === 0);
}

function selectedRegions(): string[] {
  return CLOUDTRAIL_REGIONS.filter((r) => selectedRegionSet.has(r));
}

function setRegionsOpen(open: boolean) {
  regionsMenu.hidden = !open;
  regionsTrigger.setAttribute("aria-expanded", open ? "true" : "false");
  regionsDropdown.classList.toggle("is-open", open);
}

populateRegions();
syncRegionSummary();

regionsOptions.addEventListener("change", (ev) => {
  const input = ev.target as HTMLInputElement | null;
  if (!input || input.type !== "checkbox") return;
  if (input.checked) selectedRegionSet.add(input.value);
  else selectedRegionSet.delete(input.value);
  syncRegionSummary();
});

regionsTrigger.addEventListener("click", () => {
  setRegionsOpen(regionsMenu.hasAttribute("hidden"));
});

document.querySelector("#regions-all")!.addEventListener("click", () => {
  for (const r of CLOUDTRAIL_REGIONS) selectedRegionSet.add(r);
  for (const input of regionsOptions.querySelectorAll<HTMLInputElement>(
    'input[type="checkbox"]',
  )) {
    input.checked = true;
  }
  syncRegionSummary();
});

document.querySelector("#regions-clear")!.addEventListener("click", () => {
  selectedRegionSet.clear();
  for (const input of regionsOptions.querySelectorAll<HTMLInputElement>(
    'input[type="checkbox"]',
  )) {
    input.checked = false;
  }
  syncRegionSummary();
});

document.addEventListener("click", (ev) => {
  if (!regionsMenu.hidden && !regionsDropdown.contains(ev.target as Node)) {
    setRegionsOpen(false);
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && !regionsMenu.hidden) {
    setRegionsOpen(false);
    regionsTrigger.focus();
  }
});

function setCredsCollapsed(collapsed: boolean) {
  credsPanel.classList.toggle("is-collapsed", collapsed);
  credsToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  credsToggle.textContent = collapsed ? "Expand" : "Minimize";
}

credsToggle.addEventListener("click", () => {
  setCredsCollapsed(!credsPanel.classList.contains("is-collapsed"));
});

function setCredMode(mode: CredMode) {
  credMode = mode;
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".cred-mode")) {
    const on = btn.dataset.mode === mode;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const pane of document.querySelectorAll<HTMLElement>("[data-mode-pane]")) {
    pane.hidden = pane.dataset.modePane !== mode;
  }
  const showKeys = mode === "hub" || mode === "single";
  document.querySelector<HTMLElement>("#cred-fields")!.hidden = !showKeys;
  const showHops = mode === "hub";
  for (const el of document.querySelectorAll<HTMLElement>(".hop-fields")) {
    el.hidden = !showHops;
    el.classList.toggle("is-mode-hidden", !showHops);
  }
  const showRegions = mode !== "accounts";
  const regionsField = document.querySelector<HTMLElement>("#regions-field")!;
  regionsField.hidden = !showRegions;
  regionsField.classList.toggle("is-mode-hidden", !showRegions);
  if (!showRegions) setRegionsOpen(false);
  const key = document.querySelector<HTMLInputElement>("#accessKeyId")!;
  const secret = document.querySelector<HTMLInputElement>("#secretAccessKey")!;
  key.required = showKeys;
  secret.required = showKeys;
}

for (const btn of document.querySelectorAll<HTMLButtonElement>(".cred-mode")) {
  btn.addEventListener("click", () => {
    setCredMode((btn.dataset.mode || "single") as CredMode);
  });
}
setCredMode("single");

document
  .querySelector<HTMLInputElement>("#accountsFile")!
  .addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    document.querySelector<HTMLTextAreaElement>("#accountsText")!.value = text;
  });

function focusScanForm() {
  setCredsCollapsed(false);
  credsPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  if (credMode === "accounts") {
    document.querySelector<HTMLTextAreaElement>("#accountsText")!.focus();
  } else {
    document.querySelector<HTMLInputElement>("#accessKeyId")!.focus();
  }
}

document.querySelector("#flow-empty-scan")!.addEventListener("click", () => {
  focusScanForm();
});

function setResultsChrome(hasData: boolean) {
  resultsTools.hidden = !hasData;
  sankeyToolbar.hidden = !hasData;
  detailEl.hidden = !hasData;
  flowEmpty.hidden = hasData;
  sankeyCanvas.hidden = !hasData;
  exportCsvBtn.disabled = !hasData;
  sankeyViewport.classList.toggle("is-empty", !hasData);
  sankeyViewport.classList.toggle("is-interactive", hasData);

  if (!hasData) {
    flowEmptyCopy.textContent = didScan
      ? "No GitHub OIDC assumes in this window/regions. Adjust regions or lookback, then scan again."
      : "Scan CloudTrail to map which repos assume your roles.";
    sankeyEl.setAttribute(
      "aria-label",
      didScan
        ? "No GitHub OIDC assumes found for this scan"
        : "Scan CloudTrail to populate the OIDC assume flow",
    );
  } else {
    sankeyEl.setAttribute(
      "aria-label",
      "OIDC assume Sankey diagram. Scroll to zoom, drag to pan. Click a flow or node for detail.",
    );
  }
}

function setProgress(msg: string, kind: "" | "error" | "ok" = "") {
  progressEl.textContent = msg;
  progressEl.className = `progress${kind ? ` ${kind}` : ""}`;
}

function readFilters(): FilterState {
  return {
    org: orgFilter.value.trim(),
    repo: repoFilter.value.trim(),
    role: roleFilter.value,
    minCount: Math.max(
      1,
      Number(document.querySelector<HTMLInputElement>("#minCount")!.value) || 1,
    ),
    maxCount: (() => {
      const raw = document
        .querySelector<HTMLInputElement>("#maxCount")!
        .value.trim();
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
    })(),
    // Prefer branch/tag; resolveMid falls back to environment when unset.
    midStage: "branch",
    showChains:
      document.querySelector<HTMLInputElement>("#showChains")!.checked,
  };
}

function fillFilterOptions() {
  const roles = uniqueRoles(assumes);
  const keepRole = roleFilter.value;
  roleFilter.innerHTML =
    `<option value="">All</option>` +
    roles
      .map((r) => `<option value="${escapeAttr(r)}">${escapeHtml(r)}</option>`)
      .join("");
  if (roles.includes(keepRole)) roleFilter.value = keepRole;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}

function shortRepo(repoFull: string): string {
  const i = repoFull.lastIndexOf("/");
  return i >= 0 ? repoFull.slice(i + 1) : repoFull;
}

function ensureChart() {
  if (!sankey) {
    const el = document.querySelector<HTMLElement>("#sankey")!;
    sankey = createSankey(el, onSankeySelect);
  }
  if (!viewport) {
    const vp = document.querySelector<HTMLElement>("#sankey-viewport")!;
    const canvas = document.querySelector<HTMLElement>("#sankey-canvas")!;
    viewport = attachViewport(vp, canvas, {
      minScale: 0.15,
      maxScale: 4,
      onChange: (scale) => {
        viewportZoom = scale;
        updateViewLabel();
      },
      onSpacingWheel: (direction) => {
        // Scroll up → expand small flows; scroll down → compact
        setFlowSpacing(flowSpacing + direction * FLOW_SPACING_STEP);
      },
    });
    updateViewLabel();
  }
}

function setTruncationNote(
  truncation:
    | {
        midsCollapsed: number;
        rolesCollapsed: number;
        reposCollapsed: number;
        downstreamCollapsed: number;
      }
    | undefined,
) {
  let note = document.querySelector<HTMLElement>("#sankey-truncation");
  if (!truncation) {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("p");
    note.id = "sankey-truncation";
    note.className = "sankey-truncation";
    sankeyToolbar.appendChild(note);
  }
  const bits: string[] = [];
  if (truncation.reposCollapsed) {
    bits.push(`${truncation.reposCollapsed} repos → other`);
  }
  if (truncation.midsCollapsed) {
    bits.push(`${truncation.midsCollapsed} branch/env → other`);
  }
  if (truncation.rolesCollapsed) {
    bits.push(`${truncation.rolesCollapsed} roles → other`);
  }
  if (truncation.downstreamCollapsed) {
    bits.push(`${truncation.downstreamCollapsed} downstream → other`);
  }
  note.textContent = `Large graph capped for layout (${bits.join("; ")}). Scroll to expand small flows, or filter / raise min path count.`;
}

function selectionHeadline(detail: PathDetail): string {
  if (detail.pathCount <= 1) {
    const down = detail.downstreamRoleName
      ? ` → ${detail.downstreamRoleName}`
      : "";
    return `${shortRepo(detail.repoFull)} → ${detail.midLabel} → ${detail.roleName}${down}`;
  }
  // Multi-path: prefer the most specific single field that isn't aggregated
  if (!detail.roleName.includes(",") && !detail.roleName.includes("+")) {
    return `Role ${detail.roleName}`;
  }
  if (!detail.repoFull.includes(",") && !detail.repoFull.includes("+")) {
    return `Repo ${detail.repoFull}`;
  }
  if (!detail.midLabel.includes(",") && !detail.midLabel.includes("+")) {
    return `${detail.midKind === "branch" ? "Branch" : "Env"} ${detail.midLabel}`;
  }
  if (!detail.org.includes(",") && !detail.org.includes("+")) {
    return `Org ${detail.org}`;
  }
  return `${detail.pathCount} paths in selection`;
}

function flowCell(row: TableRow, midKindLabel: string): string {
  const down = row.downstreamRoleName
    ? `
        <span class="flow-arrow" aria-hidden="true">→</span>
        <code title="${escapeHtml(row.downstreamRoleArn || row.downstreamRoleName)}">${escapeHtml(row.downstreamRoleName)}</code>`
    : "";
  return `
    <div class="flow-cell">
      <span class="flow-path">
        <code title="${escapeHtml(row.repoFull)}">${escapeHtml(row.repoFull)}</code>
        <span class="flow-arrow" aria-hidden="true">→</span>
        <code title="${escapeHtml(midKindLabel)}">${escapeHtml(row.mid)}</code>
        <span class="flow-arrow" aria-hidden="true">→</span>
        <code title="${escapeHtml(row.roleArn)}">${escapeHtml(row.roleName)}</code>${down}
      </span>
    </div>`;
}

function renderAssumesTable() {
  const filters = readFilters();
  const midLabel = "Branch / env";
  let rows: TableRow[];

  if (activeSelection && lastSankeyModel) {
    const paths = matchingPaths(
      lastSankeyModel,
      activeSelection.kind,
      activeSelection.sourceOrId,
      activeSelection.target,
    );
    rows = tableRowsFromPaths(paths);
    const detail =
      activeDetail ??
      detailForSelection(
        lastSankeyModel,
        activeSelection.kind,
        activeSelection.sourceOrId,
        activeSelection.target,
      );
    const total = rows.reduce((s, r) => s + r.count, 0);
    tableTitle.textContent = detail
      ? selectionHeadline(detail)
      : "Selected flows";
    tableSub.textContent =
      rows.length === 0
        ? "No leaf paths under this selection."
        : `${total.toLocaleString()} assumes across ${rows.length} path${rows.length === 1 ? "" : "s"} · click empty chart area or Show all to reset`;
    tableClear.hidden = false;
  } else {
    rows = buildTableRows(assumes, filters, chains);
    tableTitle.textContent = filters.showChains
      ? "Assumes by role × repo × branch/env × downstream"
      : "Assumes by role × repo × branch/env";
    tableSub.textContent = rows.length
      ? `${rows.length} path${rows.length === 1 ? "" : "s"} · click a Sankey node or flow to focus`
      : "";
    tableClear.hidden = true;
  }

  tableBody.innerHTML = rows.length
    ? rows
        .map(
          (r) => `
      <tr>
        <td class="count-cell">${r.count.toLocaleString()}</td>
        <td>${flowCell(r, midLabel)}</td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="2" class="empty">${
        activeSelection
          ? "No leaf paths under this selection."
          : "No rows match current filters."
      }</td></tr>`;
}

function onSankeySelect(
  detail: PathDetail | null,
  selection: SankeySelection | null,
) {
  activeSelection = detail && selection ? selection : null;
  activeDetail = detail;
  renderDetail(detail);
  renderAssumesTable();
}

function clearSankeySelection() {
  activeSelection = null;
  activeDetail = null;
  sankey?.clearSelection();
  renderDetail(null);
  renderAssumesTable();
}

function renderDetail(detail: PathDetail | null) {
  if (!assumes.length) {
    detailEl.innerHTML = "";
    return;
  }
  if (!detail) {
    detailEl.innerHTML = `<p class="empty">Click a flow or node for path detail.</p>`;
    return;
  }
  const midTitle =
    detail.midKind === "branch" ? "Branch" : "Environment";
  const subjects = detail.subjects
    .map((s) => `<li><code>${escapeHtml(s)}</code></li>`)
    .join("");
  const times = detail.eventTimes
    .slice(0, 8)
    .map((t) => `<li>${escapeHtml(t)}</li>`)
    .join("");
  const title =
    detail.pathCount > 1
      ? `${selectionHeadline(detail)} · ${detail.pathCount} paths`
      : `${detail.org} / ${shortRepo(detail.repoFull)}`;

  detailEl.innerHTML = `
    <h3>${escapeHtml(title)}</h3>
    <dl>
      <dt>Assumes</dt><dd>${detail.count}</dd>
      <dt>Paths</dt><dd>${detail.pathCount}</dd>
      <dt>Org</dt><dd>${escapeHtml(detail.org)}</dd>
      <dt>Repo</dt><dd>${escapeHtml(detail.repoFull)}</dd>
      <dt>${midTitle}</dt><dd>${escapeHtml(detail.midLabel)}</dd>
      <dt>Primary role</dt><dd>${escapeHtml(detail.roleName)}</dd>
      <dt>Account</dt><dd>${escapeHtml(accountIdFromArn(detail.roleArn) || "—")}</dd>
      <dt>Primary role ARN</dt><dd>${escapeHtml(detail.roleArn)}</dd>
      ${
        detail.downstreamRoleName
          ? `<dt>Downstream role</dt><dd>${escapeHtml(detail.downstreamRoleName)}</dd>
      <dt>Downstream account</dt><dd>${escapeHtml(
        detail.downstreamAccountId ||
          accountIdFromArn(detail.downstreamRoleArn || "") ||
          "—",
      )}</dd>
      <dt>Downstream ARN</dt><dd>${escapeHtml(detail.downstreamRoleArn || "—")}</dd>`
          : ""
      }
    </dl>
    <p class="section-label">Subjects (sample)</p>
    <ul>${subjects || "<li class='empty'>none</li>"}</ul>
    <p class="section-label">Event times (sample)</p>
    <ul>${times || "<li class='empty'>none</li>"}</ul>
  `;
}

type RenderOpts = {
  /**
   * Keep pan/zoom/spacing (and valid selection). Used for live scan pages
   * and filter/checkbox tweaks — full reset only on fresh scans / Reset view.
   */
  incremental?: boolean;
};

let liveRenderTimer: number | null = null;
let liveRenderPending = false;
let revealedLiveResults = false;

function renderAll(opts: RenderOpts = {}) {
  const incremental = Boolean(opts.incremental);
  const filters = readFilters();

  if (!assumes.length) {
    setResultsChrome(false);
    tablePanel.hidden = true;
    setTruncationNote(undefined);
    lastSankeyModel = null;
    activeSelection = null;
    activeDetail = null;
    if (sankey) {
      sankey.render(
        { nodes: [], links: [], paths: new Map(), maxLinkValue: 1 },
        sankeyOpts({ selection: null }),
      );
    }
    renderDetail(null);
    return;
  }

  const firstReveal = !revealedLiveResults;
  setResultsChrome(true);
  ensureChart();
  tablePanel.hidden = false;
  const model = buildSankey(assumes, filters, chains);
  lastSankeyModel = model;
  if (!incremental) {
    flowSpacing = FLOW_SPACING_MIN;
    updateViewLabel();
    activeSelection = null;
    activeDetail = null;
  } else if (firstReveal) {
    activeSelection = null;
    activeDetail = null;
  } else if (activeSelection) {
    activeDetail = detailForSelection(
      model,
      activeSelection.kind,
      activeSelection.sourceOrId,
      activeSelection.target,
    );
    if (!activeDetail) {
      activeSelection = null;
    }
  }
  sankey!.render(model, sankeyOpts({ selection: activeSelection }));
  setTruncationNote(model.truncation);
  if (!incremental) {
    renderDetail(null);
    viewport?.reset();
  } else if (firstReveal) {
    renderDetail(null);
    viewport?.reset();
  } else {
    renderDetail(activeDetail);
  }
  revealedLiveResults = true;
  renderAssumesTable();
}

/** Throttle live Sankey updates so ECharts is not rebuilt every page. */
function scheduleLiveRender() {
  liveRenderPending = true;
  if (liveRenderTimer != null) return;
  liveRenderTimer = window.setTimeout(() => {
    liveRenderTimer = null;
    if (!liveRenderPending) return;
    liveRenderPending = false;
    fillFilterOptions();
    renderAll({ incremental: true });
  }, 400);
}

function flushLiveRender() {
  if (liveRenderTimer != null) {
    clearTimeout(liveRenderTimer);
    liveRenderTimer = null;
  }
  liveRenderPending = false;
  fillFilterOptions();
  renderAll({ incremental: true });
}

// Initial empty chart
renderAll();

document.querySelector("#zoom-in")!.addEventListener("click", () => {
  ensureChart();
  viewport?.zoomIn();
});
document.querySelector("#zoom-out")!.addEventListener("click", () => {
  ensureChart();
  viewport?.zoomOut();
});
document.querySelector("#zoom-reset")!.addEventListener("click", () => {
  ensureChart();
  setFlowSpacing(FLOW_SPACING_MIN, true);
  viewport?.reset();
});

tableClear.addEventListener("click", () => {
  clearSankeySelection();
});

function readHubCreds(): AwsCreds {
  return {
    accessKeyId: document
      .querySelector<HTMLInputElement>("#accessKeyId")!
      .value.trim(),
    secretAccessKey: document
      .querySelector<HTMLInputElement>("#secretAccessKey")!
      .value.trim(),
    sessionToken:
      document.querySelector<HTMLInputElement>("#sessionToken")!.value.trim() ||
      undefined,
  };
}

async function resolveScanSessions(
  signal: AbortSignal,
): Promise<NamedSession[]> {
  if (credMode === "accounts") {
    const text =
      document.querySelector<HTMLTextAreaElement>("#accountsText")!.value;
    const parsed = parseAccountsText(text);
    if (!parsed.ok) throw new Error(parsed.error);
    if (parsed.warnings.length) {
      setProgress(parsed.warnings[0]!, "");
    }
    return parsed.sessions;
  }

  const creds = readHubCreds();
  if (!creds.accessKeyId || !creds.secretAccessKey) {
    throw new Error("Access key ID and secret access key are required");
  }

  if (credMode === "single") {
    return [{ name: "default", creds }];
  }

  const hopText =
    document.querySelector<HTMLTextAreaElement>("#hopRoleArns")!.value;
  const roleArns = parseRoleArnList(hopText);
  const externalId =
    document.querySelector<HTMLInputElement>("#externalId")!.value.trim() ||
    undefined;
  const stsRegion = selectedRegions()[0] || "us-east-1";
  return resolveHubSessions({
    hub: creds,
    roleArns,
    externalId,
    region: stsRegion,
    signal,
    onProgress: (status) => setProgress(status),
  });
}

document.querySelector("#scan-form")!.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const regions =
    credMode === "accounts" ? [] : selectedRegions();
  if (credMode !== "accounts" && !regions.length) {
    setProgress("Select at least one region.", "error");
    return;
  }

  const days =
    Number(document.querySelector<HTMLInputElement>("#days")!.value) || 30;

  abortCtrl?.abort();
  abortCtrl = new AbortController();
  scanBtn.disabled = true;
  cancelBtn.disabled = false;
  revealedLiveResults = false;
  assumes = [];
  chains = [];
  renderAll();
  setProgress(`Resolving credentials…`);

  try {
    const sessions = await resolveScanSessions(abortCtrl.signal);
    const regionPasses = sessions.reduce(
      (n, s) => n + (s.regions?.length || regions.length || 0),
      0,
    );
    setProgress(
      `Starting ${sessions.length} session(s) × ${regionPasses} region pass(es)…`,
    );

    const result = await scanSessions(sessions, {
      days,
      regions,
      signal: abortCtrl.signal,
      onProgress: (p) => {
        const scope =
          p.region && p.regionTotal
            ? ` [${p.regionIndex}/${p.regionTotal}]`
            : "";
        const session = p.session ? ` ${p.session}` : "";
        setProgress(
          `${p.status}${session}${scope} · pages=${p.pages} raw=${p.rawEvents} github=${p.githubEvents} chains=${p.chainEvents}`,
        );
      },
      onBatch: (_batch, allSoFar) => {
        assumes = allSoFar as ParsedAssume[];
        const firstData = !revealedLiveResults && assumes.length > 0;
        if (firstData) {
          flushLiveRender();
          setCredsCollapsed(true);
          document
            .querySelector("#results")
            ?.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          scheduleLiveRender();
        }
      },
      onChainBatch: (_batch, allSoFar) => {
        chains = allSoFar as ParsedChainAssume[];
        scheduleLiveRender();
      },
    });
    assumes = result.assumes;
    chains = result.chains;
    didScan = true;
    flushLiveRender();
    setProgress(
      assumes.length
        ? `Found ${assumes.length} OIDC assume(s), ${chains.length} chain(s) across ${sessions.length} session(s) / ${regionPasses} region pass(es).`
        : "Scan finished — no GitHub OIDC assumes in this window/regions.",
      assumes.length ? "ok" : "",
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      didScan = true;
      flushLiveRender();
      setProgress(
        assumes.length
          ? `Cancelled — showing ${assumes.length} assume(s), ${chains.length} chain(s) so far.`
          : "Cancelled.",
        assumes.length ? "ok" : "",
      );
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      const hint = /AccessDenied|not authorized|Unauthorized/i.test(msg)
        ? " — grant cloudtrail:LookupEvents (and sts:AssumeRole for hops)."
        : "";
      setProgress(`Error: ${msg}${hint}`, "error");
      if (assumes.length) flushLiveRender();
    }
  } finally {
    scanBtn.disabled = false;
    cancelBtn.disabled = true;
    abortCtrl = null;
  }
});

cancelBtn.addEventListener("click", () => {
  abortCtrl?.abort();
});

for (const id of [
  "roleFilter",
  "minCount",
  "maxCount",
  "showChains",
  "hideLabels",
]) {
  document
    .querySelector(`#${id}`)!
    .addEventListener("change", () => renderAll({ incremental: true }));
}
document.querySelector("#maxCount")!.addEventListener("input", () => {
  renderAll({ incremental: true });
});

let filterInputTimer: number | null = null;
for (const el of [orgFilter, repoFilter]) {
  el.addEventListener("input", () => {
    if (filterInputTimer != null) clearTimeout(filterInputTimer);
    filterInputTimer = window.setTimeout(() => {
      filterInputTimer = null;
      renderAll({ incremental: true });
    }, 200);
  });
}

exportCsvBtn.addEventListener("click", () => {
  if (!assumes.length) return;
  const filters = readFilters();
  const csv = toCsv(
    buildTableRows(assumes, filters, chains),
    filters.midStage,
  );
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "github-oidc-cloudtrail-assumes.csv";
  a.click();
  URL.revokeObjectURL(url);
});

window.addEventListener("resize", () => {
  const el = document.querySelector<HTMLElement>("#sankey");
  if (el && sankey) {
    if (assumes.length) {
      sankey.render(
        buildSankey(assumes, readFilters(), chains),
        sankeyOpts({ selection: activeSelection }),
      );
    }
  }
});
