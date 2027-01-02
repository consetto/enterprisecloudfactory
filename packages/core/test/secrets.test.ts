import { describe, expect, it } from 'vitest';
import { findSecrets, withoutSecrets } from '../src/index.ts';

// Put together here, so that no scan takes this file for one that holds a secret.
const join = (...parts: string[]) => parts.join('');
const SECRETS: Record<string, string> = {
  'a private key': join('-----BEGIN RSA PRIVATE', ' KEY-----'),
  'a key of the Claude API': join('sk-', 'ant-api03-', 'aB3-'.repeat(8)),
  'a token of GitHub': join('ghp', '_', 'a1B2'.repeat(9)),
  'an access key of AWS': join('AKI', 'A', 'ABCDEFGH12345678'),
  'a signed token': join('eyJ', 'hbGciOiJIUzI1', '.eyJ', 'zdWIiOiIxMjM0', '.c2lnbmF0dXJl'),
  'an address with a password': join('https://user:', 'Geheim1@', 'host.example/path'),
  'a connection string': join('Account', 'Key=', 'abcd1234'.repeat(4)),
  'a sign-in header': join('Authorization: ', 'Basic ', 'dXNlcjpwYXNzd29yZDE='),
};

describe('the scan for secrets in what an agent wrote (COD-16)', () => {
  it('finds each form, with its line', () => {
    for (const [what, secret] of Object.entries(SECRETS)) {
      const found = findSecrets(`* First line\n* ${secret} and more\n`);
      expect(
        found.map((each) => [each.line, each.what]),
        what,
      ).toEqual([[2, what]]);
      expect(withoutSecrets(`Use ${secret} here`), what).not.toContain(secret);
    }
  });

  it('finds a literal given to something named like a secret', () => {
    for (const text of [
      "lv_password = 'Welcome1!'.",
      "CONSTANTS c_api_key TYPE string VALUE 'a8f5f167f44f'.",
      'ls_logon-client_secret = `9fQ2xx71LpM`.',
      '{ "password": "Winter2026" }',
      "call( password = 'Abcdef12' )",
    ]) {
      expect(findSecrets(text), text).toHaveLength(1);
    }
  });

  it('takes none of what ABAP code says about passwords for one', () => {
    for (const text of [
      "MESSAGE 'Password is not valid 1' TYPE 'E'.",
      'lv_password = iv_password.',
      "CONSTANTS c_token TYPE string VALUE 'ZTOKEN_ID_01'.",
      "lv_token = ''.",
      "password_field = 'PASSWORD'.",
      "lv_password_text = 'Enter your password 2 times'.",
      "token_url = '/oauth/token?grant=1'.",
      `secret: '$${'{SECRET_1}'}'`,
      "password = 'example123'",
      "@EndUserText.label: 'Token 1'",
      '<DDTEXT>Password 1</DDTEXT>',
      'SELECT SINGLE passwd1 FROM zusers INTO @DATA(lv_x).',
    ]) {
      expect(findSecrets(text), text).toEqual([]);
    }
  });

  it('is quick with a long text made to slow it down', () => {
    const started = performance.now();
    for (const text of ['password'.repeat(60_000), 'a-'.repeat(250_000), 'eyJa'.repeat(120_000)]) {
      findSecrets(text);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
