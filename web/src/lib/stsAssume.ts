import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import type { AwsCreds, NamedSession } from "./cloudtrail";
import { roleNameFromArn } from "./githubIdentity";

export type HubHopOptions = {
  hub: AwsCreds;
  roleArns: string[];
  /** Optional ExternalId for AssumeRole. */
  externalId?: string;
  /** STS region (default us-east-1). */
  region?: string;
  signal?: AbortSignal;
  onProgress?: (status: string) => void;
};

/**
 * Resolve hub credentials + optional role ARN hops into named sessions.
 * Always includes the hub session first as `hub`.
 */
export async function resolveHubSessions(
  options: HubHopOptions,
): Promise<NamedSession[]> {
  const sessions: NamedSession[] = [{ name: "hub", creds: options.hub }];
  if (!options.roleArns.length) return sessions;

  const region = options.region?.trim() || "us-east-1";
  const client = new STSClient({
    region,
    credentials: {
      accessKeyId: options.hub.accessKeyId,
      secretAccessKey: options.hub.secretAccessKey,
      sessionToken: options.hub.sessionToken || undefined,
    },
  });

  try {
    for (const roleArn of options.roleArns) {
      if (options.signal?.aborted) {
        throw new DOMException("Scan cancelled", "AbortError");
      }
      const roleName = roleNameFromArn(roleArn);
      options.onProgress?.(`Assuming ${roleName}…`);
      const out = await client.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: `oidc-sankey-${roleName}`.slice(0, 64),
          ExternalId: options.externalId || undefined,
          DurationSeconds: 3600,
        }),
      );
      const c = out.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
        throw new Error(`AssumeRole ${roleArn} returned incomplete credentials`);
      }
      sessions.push({
        name: roleName,
        creds: {
          accessKeyId: c.AccessKeyId,
          secretAccessKey: c.SecretAccessKey,
          sessionToken: c.SessionToken,
        },
      });
    }
  } finally {
    client.destroy();
  }

  return sessions;
}
