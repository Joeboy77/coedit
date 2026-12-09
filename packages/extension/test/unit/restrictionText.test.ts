import { describe, expect, it } from 'vitest';
import {
  parseRestriction,
  restrictionEntries,
  restrictionSummary,
} from '../../src/ui/restrictionText.js';

describe('room restriction text', () => {
  it('reads accounts and domains from one list', () => {
    expect(parseRestriction(' Ada, @grace;  example.com\n@Acme.org  ada@corp.io ada ')).toEqual({
      ok: true,
      restriction: {
        githubLogins: ['ada', 'grace'],
        emailDomains: ['acme.org', 'corp.io', 'example.com'],
      },
    });
  });

  it('explains what it cannot read', () => {
    expect(parseRestriction('ada, not_a_login!')).toEqual({
      ok: false,
      error: '"not_a_login!" is not a GitHub account or an email domain.',
    });
    expect(parseRestriction(' , ')).toMatchObject({ ok: false, error: /at least one/ });
    expect(
      parseRestriction(Array.from({ length: 101 }, (_, i) => `user${String(i)}`).join(',')),
    ).toMatchObject({
      ok: false,
      error: /at most 100/,
    });
  });

  it('describes the restriction and round-trips it for editing', () => {
    const restriction = {
      githubLogins: ['ada', 'grace', 'linus'],
      emailDomains: ['example.com', 'acme.org'],
    };
    expect(restrictionSummary(null)).toBe('Anyone with the link can ask to join');
    expect(restrictionSummary(restriction)).toBe(
      'Only ada, grace, linus and 2 more can ask to join',
    );
    expect(parseRestriction(restrictionEntries(restriction))).toEqual({
      ok: true,
      restriction: { ...restriction, emailDomains: ['acme.org', 'example.com'] },
    });
    expect(restrictionEntries(null)).toBe('');
  });
});
