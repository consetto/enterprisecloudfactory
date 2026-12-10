import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THREATS } from '../security/attacks.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Whether a test file holds a test with exactly this title. */
function holds(file: string, title: string): boolean {
  const source = readFileSync(path.join(root, file), 'utf8');
  return ["'", '"', '`'].some((quote) => {
    const written = quote === "'" ? title.replaceAll("'", "\\'") : title;
    return new RegExp(`\\bit\\(\\s*${quote}${escaped(written)}${quote}`).test(source);
  });
}
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('the list of attacks ECF is tested against (architecture 8.7)', () => {
  it('names for every attack a test that exists, by file and title', () => {
    const missing: string[] = [];
    for (const threat of THREATS) {
      for (const attack of threat.attacks) {
        for (const { file, test } of attack.refusedBy) {
          if (!existsSync(path.join(root, file))) missing.push(`${file}: no such file`);
          else if (!holds(file, test)) missing.push(`${file}: no test "${test}"`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('has a test for every attack, and an attack for every threat', () => {
    expect(THREATS.length).toBeGreaterThan(0);
    for (const threat of THREATS) {
      expect(threat.attacks.length, threat.id).toBeGreaterThan(0);
      for (const attack of threat.attacks) {
        expect(attack.refusedBy.length, `${threat.id}: ${attack.attack}`).toBeGreaterThan(0);
      }
    }
    const ids = THREATS.map((threat) => threat.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('covers every threat of the security architecture', () => {
    const architecture = readFileSync(path.join(root, 'docs/architecture.md'), 'utf8');
    const section = architecture.slice(
      architecture.indexOf('### 8.1 Security architecture'),
      architecture.indexOf('Endpoint classes of the backend'),
    );
    const named = [...section.matchAll(/^\| ([^|]+) \| /gm)]
      .map((match) => match[1]?.trim() ?? '')
      .filter((cell) => cell !== 'Threat' && !/^-+$/.test(cell));
    expect(named.length).toBeGreaterThan(5);
    const listed = new Set(THREATS.map((threat) => threat.threat));
    expect(named.filter((threat) => !listed.has(threat))).toEqual([]);
  });

  it('says in the architecture what is still open, in the same words', () => {
    const architecture = readFileSync(path.join(root, 'docs/architecture.md'), 'utf8');
    const open = THREATS.flatMap((threat) => threat.open ?? []);
    expect(open.filter((text) => !architecture.includes(text))).toEqual([]);
  });
});
