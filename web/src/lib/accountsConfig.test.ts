import { parseAccountsText, parseRoleArnList } from "./accountsConfig";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const json = parseAccountsText(`{
  "accounts": [
    {
      "name": "hub",
      "aws_access_key_id": "ASIA1",
      "aws_secret_access_key": "secret1",
      "aws_session_token": "tok1",
      "region": "us-east-1"
    }
  ]
}`);
assert(json.ok, "json ok");
if (json.ok) {
  assert(json.sessions.length === 1, "one session");
  assert(json.sessions[0]!.creds.accessKeyId === "ASIA1", "key");
  assert(json.sessions[0]!.regions?.[0] === "us-east-1", "region from file");
}

const yaml = parseAccountsText(`
accounts:
  - name: down
    aws_access_key_id: ASIA2
    aws_secret_access_key: secret2
    aws_session_token: tok2
    regions: eu-west-1,eu-west-2
`);
assert(yaml.ok, "yaml ok");
if (yaml.ok) {
  assert(yaml.sessions[0]!.name === "down", "yaml name");
  assert(yaml.sessions[0]!.regions?.length === 2, "yaml multi-region");
}

const noRegion = parseAccountsText(`{
  "accounts": [{
    "name": "x",
    "aws_access_key_id": "ASIA",
    "aws_secret_access_key": "s"
  }]
}`);
assert(!noRegion.ok, "missing region rejected");

const bad = parseAccountsText(`{ "accounts": [] }`);
assert(!bad.ok, "empty accounts rejected");

const arns = parseRoleArnList(`
# comment
arn:aws:iam::123456789012:role/Read
arn:aws:iam::123456789012:role/Read
`);
assert(arns.length === 1, "dedupe arns");

let threw = false;
try {
  parseRoleArnList("not-an-arn");
} catch {
  threw = true;
}
assert(threw, "reject bad arn");

console.log("accountsConfig tests ok");
