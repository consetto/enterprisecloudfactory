/**
 * The scan for secrets in what an agent wrote, before ECF commits it (requirement COD-16): keys,
 * tokens, passwords, connection strings.
 *
 * It looks for forms that are secrets beyond doubt, and for a literal that is given to something
 * named like a secret. A text with blanks, a name in capitals and a placeholder are none. What is
 * found is never repeated: a finding says where it is and what kind it is, not the secret.
 */

export interface SecretFinding {
  readonly line: number;
  /** What it looks like, for the middle of a sentence. */
  readonly what: string;
  /** The text that was found. For comparing only: it goes into no record and no message. */
  readonly secret: string;
}

/** Forms that are secrets by themselves. Every repetition is bounded: the text is anyone's. */
const FORMS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN (?:[A-Z0-9]{2,12} ){0,2}PRIVATE KEY-----/g, 'a private key'],
  [/\bsk-ant-[\w-]{20,200}/g, 'a key of the Claude API'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,200}/g, 'a key of a model provider'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_\w{30,255})/g, 'a token of GitHub'],
  [/\bglpat-[\w-]{20,100}/g, 'a token of GitLab'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, 'an access key of AWS'],
  [/\bAIza[\w-]{35}/g, 'a key of Google'],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,200}/g, 'a token of Slack'],
  [/\beyJ[\w-]{10,2000}\.eyJ[\w-]{10,4000}\.[\w-]{10,1000}/g, 'a signed token'],
  [
    /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`]{1,100}:[^\s/@'"`]{3,200}@/gi,
    'an address with a password',
  ],
  [/\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,200}/g, 'a connection string'],
  [
    /\bAuthorization['"`]?\s{0,5}[:=,]?\s{0,5}['"`]?(?:Basic|Bearer) [\w+/=.-]{16,2000}/gi,
    'a sign-in header',
  ],
];

/** A literal given to something named like a secret, as ABAP, JSON, YAML and others write it. */
const GIVEN =
  /[\w-]{0,40}(?:password|passwd|pwd|secret|api[_-]?key|token|credential)[\w-]{0,40}['"]?\s{0,10}(?:(?:TYPE|LIKE)\s{1,5}[\w~/-]{1,60}(?:\s{1,5}LENGTH\s{1,5}\d{1,5})?\s{1,5}VALUE|:=|=>|[=:])\s{0,10}(['"`|])([^'"`|\r\n]{8,200})\1/gi;

/** Whether a literal can be a secret: letters with digits or signs, and no name or placeholder. */
function canBeSecret(literal: string): boolean {
  if (/\s/.test(literal)) return false;
  if (!/[A-Za-z]/.test(literal) || !/[\d!@#$%^&*?+=]/.test(literal)) return false;
  // A name in capitals, such as a field or a message: ZTOKEN_01.
  if (/^[A-Z0-9]{1,60}(?:_[A-Z0-9]{1,60}){1,10}$/.test(literal)) return false;
  // A path or an address. One with a password in it is found by its form.
  if (/^[./]|:\/\//.test(literal)) return false;
  // Something that is filled in later.
  return !/^[<{$%&]|\$\{|\{\{|example|placeholder|change_?me|dummy|your[-_]|x{4}|\*{3}/i.test(
    literal,
  );
}

/** What in a text looks like a secret, by line. */
export function findSecrets(text: string): SecretFinding[] {
  const found: { at: number; what: string; secret: string }[] = [];
  const covered = (at: number, length: number) =>
    found.some((other) => at < other.at + other.secret.length && other.at < at + length);
  for (const [form, what] of FORMS) {
    for (const match of text.matchAll(form)) {
      if (!covered(match.index, match[0].length)) {
        found.push({ at: match.index, what, secret: match[0] });
      }
    }
  }
  for (const match of text.matchAll(GIVEN)) {
    const literal = match[2] ?? '';
    const at = match.index + match[0].length - literal.length - 1;
    if (canBeSecret(literal) && !covered(at, literal.length)) {
      found.push({ at, what: 'a password or key written as a literal', secret: literal });
    }
  }
  return found
    .sort((a, b) => a.at - b.at)
    .map(({ at, what, secret }) => ({ line: text.slice(0, at).split('\n').length, what, secret }));
}

/** A text with what looks like a secret taken out, for a record people read. */
export function withoutSecrets(text: string): string {
  let out = text;
  for (const { secret } of findSecrets(text)) out = out.replaceAll(secret, '[removed by ECF]');
  return out;
}
