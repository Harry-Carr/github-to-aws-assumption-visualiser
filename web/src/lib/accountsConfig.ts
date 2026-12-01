import type { AwsCreds, NamedSession } from "./cloudtrail";

export type AccountConfig = {
  name: string;
  aws_access_key_id: string;
  aws_secret_access_key: string;
  aws_session_token?: string;
  /** CloudTrail region(s) for this account (required for accounts-file scans). */
  regions: string[];
};

export type AccountsFile = {
  accounts: AccountConfig[];
};

export type ParseAccountsResult =
  | { ok: true; sessions: NamedSession[]; warnings: string[] }
  | { ok: false; error: string };

/**
 * Minimal YAML subset for accounts files:
 * - `key: value` / `key: "value"`
 * - top-level `accounts:` list of maps with `- name: …`
 * Enough for CLI-shaped files; prefer JSON when possible.
 */
export function parseLooseYamlAccounts(text: string): unknown {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const accounts: Record<string, string>[] = [];
  let current: Record<string, string> | null = null;
  let inAccounts = false;

  const flush = () => {
    if (current && Object.keys(current).length) {
      accounts.push(current);
    }
    current = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\t/g, "  ");
    if (!line.trim() || line.trim().startsWith("#")) continue;

    if (/^accounts:\s*$/.test(line.trim()) || /^accounts:\s*\[/.test(line.trim())) {
      inAccounts = true;
      continue;
    }

    if (!inAccounts) continue;

    const itemMatch = /^(\s*)-\s+(\w[\w_]*)\s*:\s*(.*)$/.exec(line);
    if (itemMatch) {
      flush();
      current = {};
      const key = itemMatch[2]!;
      const value = unquote(itemMatch[3]!.trim());
      current[key] = value;
      continue;
    }

    const fieldMatch = /^(\s+)(\w[\w_]*)\s*:\s*(.*)$/.exec(line);
    if (fieldMatch && current) {
      current[fieldMatch[2]!] = unquote(fieldMatch[3]!.trim());
      continue;
    }
  }
  flush();

  if (!accounts.length) {
    throw new Error("No accounts found in YAML (expected accounts: list)");
  }
  return { accounts };
}

function unquote(v: string): string {
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

function asAccount(raw: unknown, index: number): AccountConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error(`accounts[${index}] must be an object`);
  }
  const o = raw as Record<string, unknown>;
  const name = String(o.name ?? o.Name ?? `account-${index + 1}`).trim();
  const aws_access_key_id = String(
    o.aws_access_key_id ?? o.accessKeyId ?? o.AccessKeyId ?? "",
  ).trim();
  const aws_secret_access_key = String(
    o.aws_secret_access_key ?? o.secretAccessKey ?? o.SecretAccessKey ?? "",
  ).trim();
  const tokenRaw =
    o.aws_session_token ?? o.sessionToken ?? o.SessionToken ?? "";
  const aws_session_token =
    tokenRaw != null && String(tokenRaw).trim()
      ? String(tokenRaw).trim()
      : undefined;
  const regions = parseAccountRegions(o);
  if (!regions.length) {
    throw new Error(
      `accounts[${index}] (${name || `account-${index + 1}`}) needs region or regions (CloudTrail Event History is regional)`,
    );
  }

  if (!aws_access_key_id || !aws_secret_access_key) {
    throw new Error(
      `accounts[${index}] (${name}) needs aws_access_key_id and aws_secret_access_key`,
    );
  }

  return {
    name: name || `account-${index + 1}`,
    aws_access_key_id,
    aws_secret_access_key,
    aws_session_token,
    regions,
  };
}

/** Accept `region`, `regions` string (comma-separated), or `regions` array. */
function parseAccountRegions(o: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string") {
      for (const part of v.split(/[,\s]+/)) {
        const t = part.trim();
        if (t) out.push(t);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) push(item);
    }
  };
  push(o.regions ?? o.Regions);
  push(o.region ?? o.Region);
  return [...new Set(out)];
}

export function parseAccountsText(text: string): ParseAccountsResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "Accounts file is empty" };
  }

  let data: unknown;
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      data = JSON.parse(trimmed);
    } else {
      data = parseLooseYamlAccounts(trimmed);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    let list: unknown[];
    if (Array.isArray(data)) {
      list = data;
    } else if (data && typeof data === "object" && "accounts" in data) {
      const accounts = (data as AccountsFile).accounts;
      if (!Array.isArray(accounts)) {
        return { ok: false, error: "accounts must be an array" };
      }
      list = accounts;
    } else {
      return {
        ok: false,
        error: 'Expected JSON `{ "accounts": [ … ] }` or YAML accounts: list',
      };
    }

    if (!list.length) {
      return { ok: false, error: "accounts list is empty" };
    }

    const warnings: string[] = [];
    const sessions: NamedSession[] = list.map((item, i) => {
      const acct = asAccount(item, i);
      if (!acct.aws_session_token) {
        warnings.push(
          `${acct.name}: no session token — prefer short-lived SSO/STS creds`,
        );
      }
      const creds: AwsCreds = {
        accessKeyId: acct.aws_access_key_id,
        secretAccessKey: acct.aws_secret_access_key,
        sessionToken: acct.aws_session_token,
      };
      return { name: acct.name, creds, regions: acct.regions };
    });

    return { ok: true, sessions, warnings };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Parse hub hop role ARNs (one per line; `#` comments / blanks ignored). */
export function parseRoleArnList(text: string): string[] {
  const arns: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (!/^arn:aws:iam::\d+:role\/.+/.test(line)) {
      throw new Error(`Not an IAM role ARN: ${line}`);
    }
    arns.push(line);
  }
  return [...new Set(arns)];
}
