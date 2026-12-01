import {
  CloudTrailClient,
  LookupEventsCommand,
  type LookupEventsCommandInput,
  type LookupEventsCommandOutput,
} from "@aws-sdk/client-cloudtrail";
import {
  parseAssumeEvent,
  parseChainAssumeEvent,
  type ParsedAssume,
  type ParsedChainAssume,
} from "./githubIdentity";

export type AwsCreds = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

export type NamedSession = {
  name: string;
  creds: AwsCreds;
  /**
   * CloudTrail regions for this session. When set, overrides ScanOptions.regions
   * for that session (accounts-file mode).
   */
  regions?: string[];
};

/** Common commercial regions for Event History multi-select. */
export const CLOUDTRAIL_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "ca-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-central-1",
  "eu-north-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-south-1",
  "sa-east-1",
] as const;

export type ScanProgress = {
  pages: number;
  rawEvents: number;
  githubEvents: number;
  chainEvents: number;
  status: string;
  region?: string;
  regionIndex?: number;
  regionTotal?: number;
  session?: string;
  phase?: "oidc" | "chain";
};

export type ScanResult = {
  assumes: ParsedAssume[];
  chains: ParsedChainAssume[];
};

export type ScanOptions = {
  days: number;
  /**
   * Default regions when a session does not set `regions`.
   * May be empty if every session provides its own regions.
   */
  regions: string[];
  signal?: AbortSignal;
  onProgress?: (p: ScanProgress) => void;
  /**
   * Called after each LookupEvents page that yields GitHub OIDC assumes.
   * `batch` = new rows from that page; `allSoFar` = cumulative across sessions/regions.
   */
  onBatch?: (batch: ParsedAssume[], allSoFar: readonly ParsedAssume[]) => void;
  /** Called when chain events are appended. */
  onChainBatch?: (
    batch: ParsedChainAssume[],
    allSoFar: readonly ParsedChainAssume[],
  ) => void;
  /** Scan AssumeRole chains after OIDC (default true). */
  includeChains?: boolean;
  /** Cap AssumeRole pages per region per session (default 40). */
  maxChainPagesPerRegion?: number;
  /** Max attempts per LookupEvents page (default 8). */
  maxRetries?: number;
  /** Base backoff ms before first retry (default 750). */
  retryBaseMs?: number;
  /** Cap on backoff delay ms (default 20000). */
  retryMaxMs?: number;
  /** Pause between successful pages to reduce throttle (default 350). */
  pageDelayMs?: number;
};

const DEFAULT_MAX_RETRIES = 8;
const DEFAULT_RETRY_BASE_MS = 750;
const DEFAULT_RETRY_MAX_MS = 20_000;
const DEFAULT_PAGE_DELAY_MS = 350;
const DEFAULT_MAX_CHAIN_PAGES = 40;
/** LookupEvents MaxResults ceiling (AWS: 1–50). */
const LOOKUP_MAX_RESULTS = 50;

function createClient(creds: AwsCreds, region: string): CloudTrailClient {
  return new CloudTrailClient({
    region,
    maxAttempts: 3,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken || undefined,
    },
  });
}

function parseCloudTrailEvent(
  item: NonNullable<LookupEventsCommandOutput["Events"]>[number],
): Record<string, unknown> | null {
  const raw = item.CloudTrailEvent;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function errName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    return String((err as { name: unknown }).name);
  }
  return "";
}

function errHttpStatus(err: unknown): number | undefined {
  if (err && typeof err === "object" && "$metadata" in err) {
    const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
    return meta?.httpStatusCode;
  }
  return undefined;
}

/** CloudTrail often returns HTTP 400 "Rate exceeded" rather than a clean 429. */
export function isThrottleError(err: unknown): boolean {
  const name = errName(err);
  const msg = errMessage(err);
  const status = errHttpStatus(err);

  if (
    name === "ThrottlingException" ||
    name === "Throttling" ||
    name === "TooManyRequestsException" ||
    name === "RequestLimitExceeded" ||
    name === "ProvisionedThroughputExceededException" ||
    name === "TimeoutError"
  ) {
    return true;
  }

  if (/rate\s*exceeded|throttl|slow\s*down|try\s*again|too\s*many\s*requests/i.test(msg)) {
    return true;
  }

  if (status === 429) return true;
  if (status === 400 && /rate\s*exceeded|throttl/i.test(msg)) return true;

  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Scan cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Scan cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(250, exp * 0.25));
  return Math.min(maxMs, exp + jitter);
}

async function lookupEventsWithRetry(
  client: CloudTrailClient,
  input: LookupEventsCommandInput,
  options: {
    signal?: AbortSignal;
    maxRetries: number;
    retryBaseMs: number;
    retryMaxMs: number;
    onRetry: (attempt: number, waitMs: number, err: unknown) => void;
  },
): Promise<LookupEventsCommandOutput> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= options.maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException("Scan cancelled", "AbortError");
    }
    try {
      return await client.send(new LookupEventsCommand(input));
    } catch (err) {
      lastErr = err;
      if (!isThrottleError(err) || attempt >= options.maxRetries) {
        throw err;
      }
      const waitMs = backoffMs(attempt, options.retryBaseMs, options.retryMaxMs);
      options.onRetry(attempt, waitMs, err);
      await sleep(waitMs, options.signal);
    }
  }
  throw lastErr;
}

type Totals = {
  pages: number;
  rawEvents: number;
  githubEvents: number;
  chainEvents: number;
};

function normalizeRegions(regions: string[]): string[] {
  return [
    ...new Set(regions.map((r) => r.trim()).filter(Boolean)),
  ];
}

function regionsForSession(
  session: NamedSession,
  fallback: string[],
): string[] {
  const own = session.regions?.length
    ? normalizeRegions(session.regions)
    : [];
  const regions = own.length ? own : normalizeRegions(fallback);
  if (!regions.length) {
    throw new Error(
      `No CloudTrail region for session "${session.name}" — set region in the accounts file or pick regions in the form`,
    );
  }
  return regions;
}

async function scanOidcRegion(
  creds: AwsCreds,
  region: string,
  start: Date,
  end: Date,
  options: ScanOptions,
  totals: Totals,
  allResults: ParsedAssume[],
  regionIndex: number,
  regionTotal: number,
  sessionName?: string,
): Promise<number> {
  const client = createClient(creds, region);
  let regionGithub = 0;
  let nextToken: string | undefined;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const pageDelayMs = options.pageDelayMs ?? DEFAULT_PAGE_DELAY_MS;

  const report = (status: string) => {
    options.onProgress?.({
      pages: totals.pages,
      rawEvents: totals.rawEvents,
      githubEvents: totals.githubEvents,
      chainEvents: totals.chainEvents,
      status,
      region,
      regionIndex,
      regionTotal,
      session: sessionName,
      phase: "oidc",
    });
  };

  report(`OIDC ${region}…`);

  try {
    do {
      if (options.signal?.aborted) {
        throw new DOMException("Scan cancelled", "AbortError");
      }

      const response = await lookupEventsWithRetry(
        client,
        {
          LookupAttributes: [
            {
              AttributeKey: "EventName",
              AttributeValue: "AssumeRoleWithWebIdentity",
            },
          ],
          StartTime: start,
          EndTime: end,
          MaxResults: LOOKUP_MAX_RESULTS,
          NextToken: nextToken,
        },
        {
          signal: options.signal,
          maxRetries,
          retryBaseMs,
          retryMaxMs,
          onRetry: (attempt, waitMs, err) => {
            report(
              `${region}: rate limited (${errMessage(err)}) — retry ${attempt}/${maxRetries - 1} in ${Math.round(waitMs / 1000)}s…`,
            );
          },
        },
      );

      totals.pages += 1;
      const events = response.Events || [];
      totals.rawEvents += events.length;
      const pageBatch: ParsedAssume[] = [];

      for (const item of events) {
        const cloudEvent = parseCloudTrailEvent(item);
        if (!cloudEvent) continue;
        if (item.EventTime && !cloudEvent.eventTime) {
          cloudEvent.eventTime = item.EventTime.toISOString();
        }
        const parsed = parseAssumeEvent(cloudEvent);
        if (parsed) {
          pageBatch.push(parsed);
          allResults.push(parsed);
        }
      }

      regionGithub += pageBatch.length;
      totals.githubEvents = allResults.length;

      if (pageBatch.length) {
        options.onBatch?.(pageBatch, allResults);
      }

      nextToken = response.NextToken;
      report(
        nextToken
          ? `${region}: OIDC page ${totals.pages} (${totals.rawEvents} events)…`
          : `${region}: OIDC done — ${regionGithub} GitHub assume(s)`,
      );

      if (nextToken && pageDelayMs > 0) {
        await sleep(pageDelayMs, options.signal);
      }
    } while (nextToken);
  } finally {
    client.destroy();
  }

  return regionGithub;
}

async function scanChainRegion(
  creds: AwsCreds,
  region: string,
  start: Date,
  end: Date,
  options: ScanOptions,
  totals: Totals,
  primaryRoleArns: Set<string>,
  allChains: ParsedChainAssume[],
  regionIndex: number,
  regionTotal: number,
  sessionName?: string,
): Promise<number> {
  if (!primaryRoleArns.size) return 0;

  const client = createClient(creds, region);
  let regionChains = 0;
  let nextToken: string | undefined;
  let pagesThisRegion = 0;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  const pageDelayMs = options.pageDelayMs ?? DEFAULT_PAGE_DELAY_MS;
  const maxPages = options.maxChainPagesPerRegion ?? DEFAULT_MAX_CHAIN_PAGES;

  const report = (status: string) => {
    options.onProgress?.({
      pages: totals.pages,
      rawEvents: totals.rawEvents,
      githubEvents: totals.githubEvents,
      chainEvents: totals.chainEvents,
      status,
      region,
      regionIndex,
      regionTotal,
      session: sessionName,
      phase: "chain",
    });
  };

  report(`Chains ${region}…`);

  try {
    do {
      if (options.signal?.aborted) {
        throw new DOMException("Scan cancelled", "AbortError");
      }
      if (pagesThisRegion >= maxPages) {
        report(
          `${region}: chain page cap (${maxPages}) — ${regionChains} matched so far`,
        );
        break;
      }

      const response = await lookupEventsWithRetry(
        client,
        {
          LookupAttributes: [
            {
              AttributeKey: "EventName",
              AttributeValue: "AssumeRole",
            },
          ],
          StartTime: start,
          EndTime: end,
          MaxResults: LOOKUP_MAX_RESULTS,
          NextToken: nextToken,
        },
        {
          signal: options.signal,
          maxRetries,
          retryBaseMs,
          retryMaxMs,
          onRetry: (attempt, waitMs, err) => {
            report(
              `${region}: rate limited (${errMessage(err)}) — retry ${attempt}/${maxRetries - 1} in ${Math.round(waitMs / 1000)}s…`,
            );
          },
        },
      );

      totals.pages += 1;
      pagesThisRegion += 1;
      const events = response.Events || [];
      totals.rawEvents += events.length;
      const pageBatch: ParsedChainAssume[] = [];

      for (const item of events) {
        const cloudEvent = parseCloudTrailEvent(item);
        if (!cloudEvent) continue;
        if (item.EventTime && !cloudEvent.eventTime) {
          cloudEvent.eventTime = item.EventTime.toISOString();
        }
        const parsed = parseChainAssumeEvent(cloudEvent);
        if (!parsed) continue;
        if (!primaryRoleArns.has(parsed.sourceRoleArn)) continue;
        parsed.region = region;
        pageBatch.push(parsed);
        allChains.push(parsed);
      }

      regionChains += pageBatch.length;
      totals.chainEvents = allChains.length;

      if (pageBatch.length) {
        options.onChainBatch?.(pageBatch, allChains);
      }

      nextToken = response.NextToken;
      report(
        nextToken
          ? `${region}: chain page ${pagesThisRegion}/${maxPages} (${regionChains} matched)…`
          : `${region}: chain done — ${regionChains} matched`,
      );

      if (nextToken && pageDelayMs > 0) {
        await sleep(pageDelayMs, options.signal);
      }
    } while (nextToken);
  } finally {
    client.destroy();
  }

  return regionChains;
}

/**
 * Paginate CloudTrail for GitHub OIDC assumes (+ optional role chains)
 * across one or more sessions and regions.
 */
export async function scanSessions(
  sessions: NamedSession[],
  options: ScanOptions,
): Promise<ScanResult> {
  if (!sessions.length) {
    throw new Error("Provide at least one AWS session");
  }

  const fallbackRegions = normalizeRegions(options.regions);
  const days = Math.min(Math.max(1, options.days), 90);
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  const assumes: ParsedAssume[] = [];
  const chains: ParsedChainAssume[] = [];
  const totals: Totals = {
    pages: 0,
    rawEvents: 0,
    githubEvents: 0,
    chainEvents: 0,
  };
  const pageDelayMs = options.pageDelayMs ?? DEFAULT_PAGE_DELAY_MS;
  const includeChains = options.includeChains !== false;

  const sessionRegionPlan = sessions.map((session) => ({
    session,
    regions: regionsForSession(session, fallbackRegions),
  }));
  const regionHopCount = sessionRegionPlan.reduce(
    (n, p) => n + p.regions.length,
    0,
  );

  options.onProgress?.({
    pages: 0,
    rawEvents: 0,
    githubEvents: 0,
    chainEvents: 0,
    status: `Starting OIDC scan — ${sessions.length} session(s), ${regionHopCount} region pass(es)…`,
    regionTotal: regionHopCount,
    phase: "oidc",
  });

  // Phase 1: OIDC assumes across all sessions
  let regionPass = 0;
  for (let s = 0; s < sessionRegionPlan.length; s++) {
    const { session, regions } = sessionRegionPlan[s]!;
    for (let i = 0; i < regions.length; i++) {
      if (options.signal?.aborted) {
        throw new DOMException("Scan cancelled", "AbortError");
      }
      regionPass += 1;
      await scanOidcRegion(
        session.creds,
        regions[i]!,
        start,
        end,
        options,
        totals,
        assumes,
        regionPass,
        regionHopCount,
        session.name,
      );
      if (i < regions.length - 1 && pageDelayMs > 0) {
        await sleep(pageDelayMs * 2, options.signal);
      }
    }
    if (s < sessionRegionPlan.length - 1 && pageDelayMs > 0) {
      await sleep(pageDelayMs * 2, options.signal);
    }
  }

  const primaryRoleArns = new Set(assumes.map((a) => a.roleArn));

  // Phase 2: AssumeRole chains from those primary roles
  if (includeChains && primaryRoleArns.size) {
    options.onProgress?.({
      pages: totals.pages,
      rawEvents: totals.rawEvents,
      githubEvents: assumes.length,
      chainEvents: 0,
      status: `Scanning chains from ${primaryRoleArns.size} primary role(s)…`,
      regionTotal: regionHopCount,
      phase: "chain",
    });

    regionPass = 0;
    for (let s = 0; s < sessionRegionPlan.length; s++) {
      const { session, regions } = sessionRegionPlan[s]!;
      for (let i = 0; i < regions.length; i++) {
        if (options.signal?.aborted) {
          throw new DOMException("Scan cancelled", "AbortError");
        }
        regionPass += 1;
        await scanChainRegion(
          session.creds,
          regions[i]!,
          start,
          end,
          options,
          totals,
          primaryRoleArns,
          chains,
          regionPass,
          regionHopCount,
          session.name,
        );
        if (i < regions.length - 1 && pageDelayMs > 0) {
          await sleep(pageDelayMs * 2, options.signal);
        }
      }
      if (s < sessionRegionPlan.length - 1 && pageDelayMs > 0) {
        await sleep(pageDelayMs * 2, options.signal);
      }
    }
  }

  options.onProgress?.({
    pages: totals.pages,
    rawEvents: totals.rawEvents,
    githubEvents: assumes.length,
    chainEvents: chains.length,
    status: `Done — ${assumes.length} OIDC assume(s), ${chains.length} chain(s)`,
    regionTotal: regionHopCount,
  });

  return { assumes, chains };
}

/**
 * Single-credential convenience wrapper (hub / single mode).
 */
export async function scanGitHubAssumes(
  creds: AwsCreds,
  options: ScanOptions,
): Promise<ScanResult> {
  return scanSessions([{ name: "default", creds }], options);
}
