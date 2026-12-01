import {
  buildSankey,
  detailForSelection,
  graphKeysForSelection,
  matchingPaths,
  matchWildcard,
  resolveMid,
  tableRowsFromPaths,
  valuesPassFilter,
  type FilterState,
} from "./aggregate";
import type { ParsedAssume, ParsedChainAssume } from "./githubIdentity";

function row(partial: Partial<ParsedAssume>): ParsedAssume {
  return {
    roleArn: "arn:aws:iam::1:role/r",
    roleName: "r",
    org: "o",
    repo: "repo",
    repoFull: "o/repo",
    branch: "unknown",
    environment: "unknown",
    workflow: "w.yml",
    subject: null,
    eventTime: null,
    ...partial,
  };
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const envOnly = row({
  environment: "dev",
  subject: "repo:o/repo:environment:dev",
});
assert(resolveMid(envOnly, "branch").label === "dev", "branch mode falls back to env");
assert(
  resolveMid(envOnly, "branch").kind === "environment",
  "kind becomes environment",
);
assert(resolveMid(envOnly, "environment").label === "dev", "env mode uses env");

const branchOnly = row({ branch: "main" });
assert(
  resolveMid(branchOnly, "environment").label === "main",
  "env mode falls back to branch",
);
assert(resolveMid(branchOnly, "environment").kind === "branch", "kind becomes branch");

const both = row({ branch: "main", environment: "prod" });
assert(resolveMid(both, "branch").label === "main", "prefer branch when selected");
assert(resolveMid(both, "environment").label === "prod", "prefer env when selected");

assert(matchWildcard("", "x"), "empty pattern matches");
assert(matchWildcard("platform*", "platform-prod"), "prefix *");
assert(matchWildcard("*platform", "my-platform"), "suffix *");
assert(matchWildcard("*plat*", "my-plat-now"), "contains *");
assert(!matchWildcard("platform*", "prod-platform"), "prefix reject");
assert(matchWildcard("Acme", "acme"), "exact case-insensitive");
assert(!matchWildcard("Acme", "AcmeCorp"), "exact no partial without *");

assert(valuesPassFilter("!*security", ["api-security"]) === false, "!*security drops …security");
assert(valuesPassFilter("!*security", ["ledger"]) === true, "!*security keeps ledger");
assert(valuesPassFilter("!*security", ["security-tools"]) === true, "!*security keeps prefix security-");
assert(
  valuesPassFilter("!*security", ["demo", "acme/api-security"]) === false,
  "!*security drops when full name matches",
);
assert(valuesPassFilter("!", ["x"]) === true, "bare ! is no filter");
assert(valuesPassFilter("platform*", ["platform-prod"]) === true, "positive still works");

const filters: FilterState = {
  org: "",
  repo: "",
  role: "",
  minCount: 1,
  maxCount: null,
  midStage: "environment",
  showChains: true,
};
const roleA = "arn:aws:iam::1:role/role-a";
const roleB = "arn:aws:iam::1:role/role-b";
const rows: ParsedAssume[] = [
  ...Array.from({ length: 12 }, () =>
    row({
      org: "SynkySoftware",
      repo: "demo",
      repoFull: "SynkySoftware/demo",
      environment: "dev",
      roleName: "role-a",
      roleArn: roleA,
    }),
  ),
  row({
    org: "SynkySoftware",
    repo: "demo",
    repoFull: "SynkySoftware/demo",
    environment: "dev",
    roleName: "role-b",
    roleArn: roleB,
  }),
];
const model = buildSankey(rows, filters);
const orgRepo = detailForSelection(
  model,
  "link",
  "org:SynkySoftware",
  "repo:SynkySoftware/demo",
);
assert(orgRepo?.count === 13, `org→repo should be 13, got ${orgRepo?.count}`);
assert(orgRepo?.pathCount === 2, "two leaf paths under org→repo");

const leaf = detailForSelection(
  model,
  "link",
  "environment:SynkySoftware/demo:dev",
  `role:${roleA}`,
);
assert(leaf?.count === 12, `leaf link should be 12, got ${leaf?.count}`);

const rolePaths = matchingPaths(model, "node", `role:${roleA}`);
assert(rolePaths.length >= 1, "matchingPaths returns role paths");
assert(
  rolePaths.every((p) => p.roleName === "role-a"),
  "matchingPaths scoped to role",
);
const roleRows = tableRowsFromPaths(rolePaths);
assert(roleRows[0]?.roleName === "role-a", "tableRowsFromPaths keeps role");
const keys = graphKeysForSelection(model, "node", `role:${roleA}`);
assert(keys.nodeIds.has(`role:${roleA}`), "graphKeys includes role node");
assert(keys.linkKeys.size >= 1, "graphKeys includes path edges");

// High-cardinality mid collapse
const busyFilters: FilterState = { ...filters, midStage: "branch", minCount: 1 };
const busyRows: ParsedAssume[] = [];
for (let i = 0; i < 20; i++) {
  busyRows.push(
    ...Array.from({ length: 20 - i }, () =>
      row({
        org: "o",
        repo: "demo",
        repoFull: "o/demo",
        branch: `tag:v${i}`,
        roleName: "deploy",
        roleArn: "arn:aws:iam::1:role/deploy",
      }),
    ),
  );
}
const busy = buildSankey(busyRows, busyFilters);
assert(busy.truncation?.midsCollapsed, "should collapse excess mids");
const midNodes = busy.nodes.filter((n) => n.depth === 2);
assert(
  midNodes.length <= 13,
  `mid column capped, got ${midNodes.length}`,
);
assert(
  midNodes.some((n) => n.name.startsWith("other")),
  "other mid bucket present",
);

const wildcardRows: ParsedAssume[] = [
  row({ org: "platform-prod", repo: "ledger", repoFull: "platform-prod/ledger" }),
  row({ org: "security", repo: "platform-api", repoFull: "security/platform-api" }),
  row({ org: "other", repo: "misc", repoFull: "other/misc" }),
];
const byOrg = buildSankey(wildcardRows, { ...filters, org: "platform*" });
assert(
  byOrg.nodes.some((n) => n.id === "org:platform-prod"),
  "org platform* keeps platform-prod",
);
assert(
  !byOrg.nodes.some((n) => n.id === "org:security"),
  "org platform* drops security",
);
const byRepo = buildSankey(wildcardRows, { ...filters, repo: "*platform*" });
assert(
  byRepo.nodes.some((n) => n.id === "repo:security/platform-api"),
  "repo *platform* keeps platform-api",
);
assert(
  !byRepo.nodes.some((n) => n.id === "repo:other/misc"),
  "repo *platform* drops misc",
);

// Chained roles: primary → downstream column
const primaryArn = "arn:aws:iam::111:role/gha";
const downArn = "arn:aws:iam::222:role/deploy-prod";
const chainRows: ParsedAssume[] = Array.from({ length: 10 }, () =>
  row({
    org: "acme",
    repo: "app",
    repoFull: "acme/app",
    environment: "prod",
    roleName: "gha",
    roleArn: primaryArn,
  }),
);
const chainEvents: ParsedChainAssume[] = [
  ...Array.from({ length: 6 }, () => ({
    sourceRoleArn: primaryArn,
    sourceRoleName: "gha",
    sourceAccountId: "111",
    targetRoleArn: downArn,
    targetRoleName: "deploy-prod",
    targetAccountId: "222",
    sessionName: "s",
    eventTime: "2026-01-01T00:00:00Z",
  })),
  ...Array.from({ length: 4 }, () => ({
    sourceRoleArn: primaryArn,
    sourceRoleName: "gha",
    sourceAccountId: "111",
    targetRoleArn: "arn:aws:iam::222:role/other",
    targetRoleName: "other",
    targetAccountId: "222",
    sessionName: "s",
    eventTime: "2026-01-01T00:00:00Z",
  })),
];
const chained = buildSankey(chainRows, filters, chainEvents);
assert(
  chained.nodes.some((n) => n.depth === 4 && n.id === `chain:${downArn}`),
  "downstream column present",
);
assert(
  chained.links.some(
    (l) => l.source === `role:${primaryArn}` && l.target === `chain:${downArn}`,
  ),
  "primary→downstream link",
);
const chainDetail = detailForSelection(
  chained,
  "link",
  `role:${primaryArn}`,
  `chain:${downArn}`,
);
assert(chainDetail?.downstreamRoleName === "deploy-prod", "detail has downstream");
assert(
  (chainDetail?.count ?? 0) >= 1,
  "proportional chain count attributed",
);

const noChain = buildSankey(chainRows, { ...filters, showChains: false }, chainEvents);
assert(
  !noChain.nodes.some((n) => n.depth === 4),
  "showChains false hides downstream",
);

const capped = buildSankey(rows, { ...filters, maxCount: 5 });
assert(
  capped.paths.size === 0 ||
    [...capped.paths.values()].every((p) => p.count <= 5),
  "maxCount drops fat paths",
);
assert(
  ![...capped.paths.values()].some((p) => p.roleName === "role-a"),
  "role-a (12) excluded by maxCount 5",
);
assert(
  [...capped.paths.values()].some((p) => p.roleName === "role-b"),
  "role-b (1) kept by maxCount 5",
);

console.log("aggregate resolveMid + selection tests ok");
