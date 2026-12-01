import type { ParsedAssume, ParsedChainAssume } from "./githubIdentity";

export type MidStage = "branch" | "environment";

export const STAGE_LABELS = [
  "Org",
  "Repo",
  "Branch / env",
  "Primary role",
  "Downstream role",
] as const;

export type FilterState = {
  /** Org name glob (`platform*`, `*corp`). Empty = all. */
  org: string;
  /** Repo short or `org/repo` glob (`*api`, `security*`). Empty = all. */
  repo: string;
  role: string;
  minCount: number;
  /** Drop paths with count above this. Null/undefined = no upper bound. */
  maxCount: number | null;
  midStage: MidStage;
  /** Include primary → downstream role column when chain data exists. */
  showChains: boolean;
};

/**
 * Glob match with `*` = any run of chars. Case-insensitive.
 * No `*` → exact match. Empty pattern → always true.
 * Leading `!` is not handled here — use `valuesPassFilter`.
 */
export function matchWildcard(pattern: string, value: string): boolean {
  const p = pattern.trim();
  if (!p) return true;
  const escaped = p
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

/**
 * Org/repo filter: glob, or `!glob` to exclude matches.
 * `!*security` → keep values that do not end with "security".
 * Empty / bare `!` → no filter (always pass).
 * Multiple `values` OR for a positive match (e.g. short repo name + org/repo).
 */
export function valuesPassFilter(
  pattern: string,
  values: string[],
): boolean {
  const p = pattern.trim();
  if (!p) return true;

  let negate = false;
  let glob = p;
  if (p.startsWith("!")) {
    negate = true;
    glob = p.slice(1).trim();
    if (!glob) return true;
  }

  const anyMatch = values.some((v) => matchWildcard(glob, v));
  return negate ? !anyMatch : anyMatch;
}

export type SankeyNode = {
  id: string;
  /** Short label for the chart (org | repo | branch/env | role | downstream) */
  name: string;
  /** 0 = org, 1 = repo, 2 = branch|env, 3 = primary role, 4 = downstream */
  depth: number;
  count: number;
};

/** Repo short name from org/repo. */
export function shortRepoName(repoFull: string): string {
  const i = repoFull.lastIndexOf("/");
  return i >= 0 ? repoFull.slice(i + 1) : repoFull;
}

/** Truncate long IAM role names for the chart axis. */
export function shortRoleName(roleName: string, max = 22): string {
  if (roleName.length <= max) return roleName;
  return `${roleName.slice(0, Math.max(1, max - 1))}…`;
}

export type SankeyLink = {
  source: string;
  target: string;
  value: number;
};

export type PathDetail = {
  org: string;
  repoFull: string;
  midLabel: string;
  midKind: MidStage;
  roleName: string;
  roleArn: string;
  count: number;
  subjects: string[];
  eventTimes: string[];
  /** How many fine-grained paths were rolled into this selection */
  pathCount: number;
  /** Selection scope label, e.g. org→repo link vs single role leaf */
  scope: string;
  downstreamRoleName?: string;
  downstreamRoleArn?: string;
  downstreamAccountId?: string;
};

export type SankeyTruncation = {
  /** Mid (branch/env) values rolled into per-repo "other" */
  midsCollapsed: number;
  /** Distinct primary roles rolled into "other roles" */
  rolesCollapsed: number;
  /** Distinct repos rolled into "other repos" */
  reposCollapsed: number;
  /** Distinct downstream roles rolled into "other downstream" */
  downstreamCollapsed: number;
};

export type SankeyModel = {
  nodes: SankeyNode[];
  links: SankeyLink[];
  /** Finest grain paths (org/repo/mid/role[/downstream]) for click detail */
  paths: Map<string, PathDetail>;
  maxLinkValue: number;
  /** Present when chart cardinality was capped for layout. */
  truncation?: SankeyTruncation;
};

/** Soft caps so ECharts sankey can layout inside a scrollable canvas. */
export const SANKEY_MAX_MIDS_PER_REPO = 12;
export const SANKEY_MAX_ROLES = 36;
export const SANKEY_MAX_REPOS = 40;
export const SANKEY_MAX_DOWNSTREAM_ROLES = 36;

export type ChainEdge = {
  sourceRoleArn: string;
  targetRoleArn: string;
  targetRoleName: string;
  targetAccountId: string;
  count: number;
  eventTimes: string[];
};

/** Aggregate chain events into source→target edges. */
export function aggregateChainEdges(
  chains: ParsedChainAssume[],
): Map<string, ChainEdge[]> {
  const bySource = new Map<string, Map<string, ChainEdge>>();

  for (const c of chains) {
    let targets = bySource.get(c.sourceRoleArn);
    if (!targets) {
      targets = new Map();
      bySource.set(c.sourceRoleArn, targets);
    }
    let edge = targets.get(c.targetRoleArn);
    if (!edge) {
      edge = {
        sourceRoleArn: c.sourceRoleArn,
        targetRoleArn: c.targetRoleArn,
        targetRoleName: c.targetRoleName,
        targetAccountId: c.targetAccountId,
        count: 0,
        eventTimes: [],
      };
      targets.set(c.targetRoleArn, edge);
    }
    edge.count += 1;
    if (c.eventTime && edge.eventTimes.length < 20) {
      edge.eventTimes.push(c.eventTime);
    }
  }

  const out = new Map<string, ChainEdge[]>();
  for (const [source, targets] of bySource) {
    out.set(
      source,
      [...targets.values()].sort(
        (a, b) =>
          b.count - a.count ||
          a.targetRoleArn.localeCompare(b.targetRoleArn),
      ),
    );
  }
  return out;
}

/**
 * Prefer the selected mid stage; if that claim is missing from the OIDC sub,
 * fall back to the other (many jobs only set environment:… or only ref:…).
 */
export function resolveMid(
  row: ParsedAssume,
  midStage: MidStage,
): { label: string; kind: MidStage } {
  const preferred = midStage === "branch" ? row.branch : row.environment;
  const otherKind: MidStage =
    midStage === "branch" ? "environment" : "branch";
  const other = midStage === "branch" ? row.environment : row.branch;
  if (preferred !== "unknown") return { label: preferred, kind: midStage };
  if (other !== "unknown") return { label: other, kind: otherKind };
  return { label: "unknown", kind: midStage };
}

function midId(repoFull: string, mid: string, midKind: MidStage): string {
  return `${midKind}:${repoFull}:${mid}`;
}

function roleNodeId(roleArn: string): string {
  return `role:${roleArn}`;
}

function chainNodeId(targetArn: string): string {
  return `chain:${targetArn}`;
}

function pathKey(
  org: string,
  repoFull: string,
  mid: string,
  roleArn: string,
  midStage: MidStage,
  downstreamArn = "",
): string {
  return `${org}|${repoFull}|${midStage}:${mid}|${roleArn}|${downstreamArn}`;
}

function passesFilters(row: ParsedAssume, filters: FilterState): boolean {
  if (!valuesPassFilter(filters.org, [row.org])) return false;
  if (!valuesPassFilter(filters.repo, [row.repo, row.repoFull])) return false;
  if (filters.role && row.roleName !== filters.role) return false;
  return true;
}

function pathNodeIds(p: PathDetail): {
  id: string;
  depth: number;
  name: string;
}[] {
  const nodes = [
    { id: `org:${p.org}`, depth: 0, name: p.org },
    { id: `repo:${p.repoFull}`, depth: 1, name: shortRepoName(p.repoFull) },
    {
      id: midId(p.repoFull, p.midLabel, p.midKind),
      depth: 2,
      name: p.midLabel,
    },
    {
      id: roleNodeId(p.roleArn),
      depth: 3,
      name: shortRoleName(p.roleName),
    },
  ];
  if (p.downstreamRoleArn) {
    nodes.push({
      id: chainNodeId(p.downstreamRoleArn),
      depth: 4,
      name: shortRoleName(p.downstreamRoleName || p.downstreamRoleArn),
    });
  }
  return nodes;
}

export function buildSankey(
  rows: ParsedAssume[],
  filters: FilterState,
  chains: ParsedChainAssume[] = [],
): SankeyModel {
  const filtered = rows.filter((r) => passesFilters(r, filters));
  const chainEdges =
    filters.showChains && chains.length
      ? aggregateChainEdges(chains)
      : new Map<string, ChainEdge[]>();

  const paths = new Map<string, PathDetail>();

  const bumpPath = (partial: PathDetail) => {
    const key = pathKey(
      partial.org,
      partial.repoFull,
      partial.midLabel,
      partial.roleArn,
      partial.midKind,
      partial.downstreamRoleArn || "",
    );
    let path = paths.get(key);
    if (!path) {
      path = {
        ...partial,
        count: 0,
        subjects: [],
        eventTimes: [],
        pathCount: partial.pathCount || 1,
        scope: partial.scope || "path",
      };
      paths.set(key, path);
    }
    path.count += partial.count;
    for (const s of partial.subjects) {
      if (path.subjects.length < 20 && !path.subjects.includes(s)) {
        path.subjects.push(s);
      }
    }
    for (const t of partial.eventTimes) {
      if (path.eventTimes.length < 20) path.eventTimes.push(t);
    }
  };

  // Aggregate OIDC rows into primary paths first
  const primaryPaths = new Map<string, PathDetail>();
  for (const row of filtered) {
    const resolved = resolveMid(row, filters.midStage);
    const key = pathKey(
      row.org,
      row.repoFull,
      resolved.label,
      row.roleArn,
      resolved.kind,
      "",
    );
    let path = primaryPaths.get(key);
    if (!path) {
      path = {
        org: row.org,
        repoFull: row.repoFull,
        midLabel: resolved.label,
        midKind: resolved.kind,
        roleName: row.roleName,
        roleArn: row.roleArn,
        count: 0,
        subjects: [],
        eventTimes: [],
        pathCount: 1,
        scope: "path",
      };
      primaryPaths.set(key, path);
    }
    path.count += 1;
    if (
      row.subject &&
      path.subjects.length < 20 &&
      !path.subjects.includes(row.subject)
    ) {
      path.subjects.push(row.subject);
    }
    if (row.eventTime && path.eventTimes.length < 20) {
      path.eventTimes.push(row.eventTime);
    }
  }

  for (const path of primaryPaths.values()) {
    if (path.count < filters.minCount) continue;
    if (
      filters.maxCount != null &&
      filters.maxCount > 0 &&
      path.count > filters.maxCount
    ) {
      continue;
    }

    const edges = chainEdges.get(path.roleArn) || [];
    if (!edges.length) {
      bumpPath({ ...path });
      continue;
    }

    const totalEdge = edges.reduce((s, e) => s + e.count, 0) || 1;
    for (const edge of edges) {
      const share = Math.max(
        1,
        Math.round((path.count * edge.count) / totalEdge),
      );
      bumpPath({
        ...path,
        count: share,
        pathCount: 1,
        downstreamRoleName: edge.targetRoleName,
        downstreamRoleArn: edge.targetRoleArn,
        downstreamAccountId: edge.targetAccountId,
        eventTimes: [...path.eventTimes, ...edge.eventTimes].slice(0, 20),
      });
    }
  }

  const { paths: cappedPaths, truncation } = collapseHighCardinality(paths);

  const linkMap = new Map<string, number>();
  const nodeCount = new Map<
    string,
    { name: string; depth: number; count: number }
  >();

  const bumpNode = (id: string, name: string, depth: number, n: number) => {
    const cur = nodeCount.get(id);
    if (!cur) nodeCount.set(id, { name, depth, count: n });
    else cur.count += n;
  };

  const bumpLink = (source: string, target: string, n: number) => {
    const k = `${source}\0${target}`;
    linkMap.set(k, (linkMap.get(k) || 0) + n);
  };

  for (const path of cappedPaths.values()) {
    const nodes = pathNodeIds(path);
    for (const n of nodes) {
      bumpNode(n.id, n.name, n.depth, path.count);
    }
    for (let i = 0; i < nodes.length - 1; i++) {
      bumpLink(nodes[i]!.id, nodes[i + 1]!.id, path.count);
    }
  }

  const nodes: SankeyNode[] = [...nodeCount.entries()]
    .map(([id, meta]) => ({
      id,
      name: meta.name,
      depth: meta.depth,
      count: meta.count,
    }))
    .sort((a, b) => a.depth - b.depth || b.count - a.count);

  let maxLinkValue = 1;
  const links: SankeyLink[] = [];
  for (const [k, value] of linkMap) {
    const [source, target] = k.split("\0");
    links.push({ source, target, value });
    if (value > maxLinkValue) maxLinkValue = value;
  }

  return {
    nodes,
    links,
    paths: cappedPaths,
    maxLinkValue,
    truncation:
      truncation.midsCollapsed ||
      truncation.rolesCollapsed ||
      truncation.reposCollapsed ||
      truncation.downstreamCollapsed
        ? truncation
        : undefined,
  };
}

/**
 * Cap chart cardinality: rare mids/repos/roles/downstream roll into "other"
 * buckets so ECharts sankey can layout. Detail/table still reflect collapsed labels.
 */
export function collapseHighCardinality(
  paths: Map<string, PathDetail>,
  opts?: {
    maxMidsPerRepo?: number;
    maxRoles?: number;
    maxRepos?: number;
    maxDownstream?: number;
  },
): { paths: Map<string, PathDetail>; truncation: SankeyTruncation } {
  const maxMidsPerRepo = opts?.maxMidsPerRepo ?? SANKEY_MAX_MIDS_PER_REPO;
  const maxRoles = opts?.maxRoles ?? SANKEY_MAX_ROLES;
  const maxRepos = opts?.maxRepos ?? SANKEY_MAX_REPOS;
  const maxDownstream = opts?.maxDownstream ?? SANKEY_MAX_DOWNSTREAM_ROLES;

  const truncation: SankeyTruncation = {
    midsCollapsed: 0,
    rolesCollapsed: 0,
    reposCollapsed: 0,
    downstreamCollapsed: 0,
  };

  if (!paths.size) return { paths, truncation };

  const repoTotals = new Map<string, number>();
  for (const p of paths.values()) {
    repoTotals.set(p.repoFull, (repoTotals.get(p.repoFull) || 0) + p.count);
  }
  const keepRepos = new Set(
    [...repoTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxRepos)
      .map(([repo]) => repo),
  );
  const droppedRepos = [...repoTotals.keys()].filter((r) => !keepRepos.has(r));
  truncation.reposCollapsed = droppedRepos.length;

  const roleTotals = new Map<string, number>();
  for (const p of paths.values()) {
    roleTotals.set(p.roleArn, (roleTotals.get(p.roleArn) || 0) + p.count);
  }
  const keepRoles = new Set(
    [...roleTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxRoles)
      .map(([role]) => role),
  );
  const droppedRoles = [...roleTotals.keys()].filter((r) => !keepRoles.has(r));
  truncation.rolesCollapsed = droppedRoles.length;

  const downstreamTotals = new Map<string, number>();
  for (const p of paths.values()) {
    if (!p.downstreamRoleArn) continue;
    downstreamTotals.set(
      p.downstreamRoleArn,
      (downstreamTotals.get(p.downstreamRoleArn) || 0) + p.count,
    );
  }
  const keepDownstream = new Set(
    [...downstreamTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxDownstream)
      .map(([arn]) => arn),
  );
  const droppedDownstream = [...downstreamTotals.keys()].filter(
    (r) => !keepDownstream.has(r),
  );
  truncation.downstreamCollapsed = droppedDownstream.length;

  const midTotalsByRepo = new Map<string, Map<string, number>>();
  for (const p of paths.values()) {
    const repoKey = keepRepos.has(p.repoFull) ? p.repoFull : "__other_repos__";
    let mids = midTotalsByRepo.get(repoKey);
    if (!mids) {
      mids = new Map();
      midTotalsByRepo.set(repoKey, mids);
    }
    const midKey = `${p.midKind}:${p.midLabel}`;
    mids.set(midKey, (mids.get(midKey) || 0) + p.count);
  }
  const keepMidsByRepo = new Map<string, Set<string>>();
  for (const [repo, mids] of midTotalsByRepo) {
    const keep = new Set(
      [...mids.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, maxMidsPerRepo)
        .map(([k]) => k),
    );
    keepMidsByRepo.set(repo, keep);
    truncation.midsCollapsed += Math.max(0, mids.size - keep.size);
  }

  const otherOrgLabel = uniqueOrJoin(
    [...paths.values()]
      .filter((x) => !keepRepos.has(x.repoFull))
      .map((x) => x.org),
  );
  const otherRepoFull =
    droppedRepos.length > 0
      ? `__other__/${droppedRepos.length} more repos`
      : "";
  const otherRoleLabel =
    droppedRoles.length > 0 ? `other roles (+${droppedRoles.length})` : "";
  const otherDownstreamLabel =
    droppedDownstream.length > 0
      ? `other downstream (+${droppedDownstream.length})`
      : "";

  const out = new Map<string, PathDetail>();

  for (const p of paths.values()) {
    let org = p.org;
    let repoFull = p.repoFull;
    let midLabel = p.midLabel;
    const midKind = p.midKind;
    let roleName = p.roleName;
    let roleArn = p.roleArn;
    let downstreamRoleName = p.downstreamRoleName;
    let downstreamRoleArn = p.downstreamRoleArn;
    let downstreamAccountId = p.downstreamAccountId;

    const repoBucket = keepRepos.has(p.repoFull)
      ? p.repoFull
      : "__other_repos__";

    if (!keepRepos.has(p.repoFull)) {
      org = otherOrgLabel;
      repoFull = otherRepoFull;
    }

    const midKey = `${p.midKind}:${p.midLabel}`;
    const keepMids = keepMidsByRepo.get(repoBucket) ?? new Set<string>();
    if (!keepMids.has(midKey)) {
      const dropped =
        (midTotalsByRepo.get(repoBucket)?.size || 0) - keepMids.size;
      midLabel = `other (+${Math.max(1, dropped)})`;
    }

    if (!keepRoles.has(p.roleArn)) {
      roleName = otherRoleLabel;
      roleArn = "—";
    }

    if (downstreamRoleArn && !keepDownstream.has(downstreamRoleArn)) {
      downstreamRoleName = otherDownstreamLabel;
      downstreamRoleArn = "—downstream—";
      downstreamAccountId = undefined;
    }

    const key = pathKey(
      org,
      repoFull,
      midLabel,
      roleArn,
      midKind,
      downstreamRoleArn || "",
    );
    let agg = out.get(key);
    if (!agg) {
      agg = {
        org,
        repoFull,
        midLabel,
        midKind,
        roleName,
        roleArn,
        count: 0,
        subjects: [],
        eventTimes: [],
        pathCount: 0,
        scope: "path",
        downstreamRoleName,
        downstreamRoleArn,
        downstreamAccountId,
      };
      out.set(key, agg);
    }
    agg.count += p.count;
    agg.pathCount += p.pathCount;
    for (const s of p.subjects) {
      if (agg.subjects.length < 20 && !agg.subjects.includes(s)) {
        agg.subjects.push(s);
      }
    }
    for (const t of p.eventTimes) {
      if (agg.eventTimes.length < 20) agg.eventTimes.push(t);
    }
  }

  return { paths: out, truncation };
}

export type TableRow = {
  roleName: string;
  roleArn: string;
  repoFull: string;
  org: string;
  mid: string;
  count: number;
  downstreamRoleName?: string;
  downstreamRoleArn?: string;
};

export function buildTableRows(
  rows: ParsedAssume[],
  filters: FilterState,
  chains: ParsedChainAssume[] = [],
): TableRow[] {
  const model = buildSankey(rows, filters, chains);
  return tableRowsFromPaths([...model.paths.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.roleName.localeCompare(b.roleName) ||
      (a.downstreamRoleName || "").localeCompare(b.downstreamRoleName || ""),
  ));
}

export function toCsv(rows: TableRow[], midStage: MidStage): string {
  const midCol = midStage === "branch" ? "branch" : "environment";
  const header = [
    "roleName",
    "roleArn",
    "org",
    "repo",
    midCol,
    "downstreamRoleName",
    "downstreamRoleArn",
    "count",
  ];
  const escape = (v: string | number) => {
    const s = String(v);
    if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.roleName,
        r.roleArn,
        r.org,
        r.repoFull,
        r.mid,
        r.downstreamRoleName || "",
        r.downstreamRoleArn || "",
        r.count,
      ]
        .map(escape)
        .join(","),
    );
  }
  return lines.join("\n");
}

export function uniqueOrgs(rows: ParsedAssume[]): string[] {
  return [...new Set(rows.map((r) => r.org))].sort();
}

export function uniqueRoles(rows: ParsedAssume[]): string[] {
  return [...new Set(rows.map((r) => r.roleName))].sort();
}

function pathMatchesSelection(
  p: PathDetail,
  kind: "node" | "link",
  sourceOrId: string,
  target?: string,
): boolean {
  const nodes = pathNodeIds(p);
  const ids = nodes.map((n) => n.id);

  if (kind === "link" && target) {
    for (let i = 0; i < nodes.length - 1; i++) {
      if (nodes[i]!.id === sourceOrId && nodes[i + 1]!.id === target) {
        return true;
      }
    }
    return false;
  }

  return ids.includes(sourceOrId);
}

function scopeLabel(
  kind: "node" | "link",
  sourceOrId: string,
  target: string | undefined,
  matched: PathDetail[],
): string {
  if (kind === "link" && target) {
    return `${sourceOrId} → ${target}`;
  }
  if (matched.length === 1) return "single path";
  return `node ${sourceOrId} (${matched.length} paths)`;
}

function uniqueOrJoin(values: string[]): string {
  const u = [...new Set(values.filter(Boolean))];
  if (u.length === 0) return "—";
  if (u.length === 1) return u[0]!;
  if (u.length <= 3) return u.join(", ");
  return `${u.slice(0, 2).join(", ")} +${u.length - 2} more`;
}

/** Fine-grained paths under a sankey node or link (table + detail). */
export function matchingPaths(
  model: SankeyModel,
  kind: "node" | "link",
  sourceOrId: string,
  target?: string,
): PathDetail[] {
  return [...model.paths.values()]
    .filter((p) => pathMatchesSelection(p, kind, sourceOrId, target))
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.repoFull.localeCompare(b.repoFull) ||
        a.roleName.localeCompare(b.roleName),
    );
}

/** Graph edges + nodes touched by a sankey selection (for highlight). */
export function graphKeysForSelection(
  model: SankeyModel,
  kind: "node" | "link",
  sourceOrId: string,
  target?: string,
): { linkKeys: Set<string>; nodeIds: Set<string> } {
  const linkKeys = new Set<string>();
  const nodeIds = new Set<string>();
  for (const p of matchingPaths(model, kind, sourceOrId, target)) {
    const nodes = pathNodeIds(p);
    for (const n of nodes) nodeIds.add(n.id);
    for (let i = 0; i < nodes.length - 1; i++) {
      linkKeys.add(`${nodes[i]!.id}\0${nodes[i + 1]!.id}`);
    }
  }
  return { linkKeys, nodeIds };
}

/** Table rows from already-matched path details (selection-scoped list). */
export function tableRowsFromPaths(paths: PathDetail[]): TableRow[] {
  return paths.map((p) => ({
    roleName: p.roleName,
    roleArn: p.roleArn,
    repoFull: p.repoFull,
    org: p.org,
    mid: p.midLabel,
    count: p.count,
    downstreamRoleName: p.downstreamRoleName,
    downstreamRoleArn: p.downstreamRoleArn,
  }));
}

/** Aggregate all fine-grained paths under a sankey node or link (matches tooltip totals). */
export function detailForSelection(
  model: SankeyModel,
  kind: "node" | "link",
  sourceOrId: string,
  target?: string,
): PathDetail | null {
  const matched = matchingPaths(model, kind, sourceOrId, target);
  if (!matched.length) return null;

  const subjects: string[] = [];
  const eventTimes: string[] = [];
  let count = 0;

  for (const p of matched) {
    count += p.count;
    for (const s of p.subjects) {
      if (subjects.length < 20 && !subjects.includes(s)) subjects.push(s);
    }
    for (const t of p.eventTimes) {
      if (eventTimes.length < 20) eventTimes.push(t);
    }
  }

  const orgs = matched.map((p) => p.org);
  const repos = matched.map((p) => p.repoFull);
  const mids = matched.map((p) => p.midLabel);
  const roles = matched.map((p) => p.roleName);
  const arns = matched.map((p) => p.roleArn);
  const downs = matched
    .map((p) => p.downstreamRoleName)
    .filter((x): x is string => Boolean(x));
  const downArns = matched
    .map((p) => p.downstreamRoleArn)
    .filter((x): x is string => Boolean(x));
  const midKind = matched.every((p) => p.midKind === matched[0]!.midKind)
    ? matched[0]!.midKind
    : matched[0]!.midKind;

  return {
    org: uniqueOrJoin(orgs),
    repoFull: uniqueOrJoin(repos),
    midLabel: uniqueOrJoin(mids),
    midKind,
    roleName: uniqueOrJoin(roles),
    roleArn: uniqueOrJoin(arns),
    count,
    subjects,
    eventTimes,
    pathCount: matched.length,
    scope: scopeLabel(kind, sourceOrId, target, matched),
    downstreamRoleName: downs.length ? uniqueOrJoin(downs) : undefined,
    downstreamRoleArn: downArns.length ? uniqueOrJoin(downArns) : undefined,
  };
}
