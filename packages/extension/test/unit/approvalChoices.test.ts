import { describe, expect, it } from 'vitest';
import { APPROVAL_CHOICES, decisionFor, describeRequest } from '../../src/ui/approvalChoices.js';

describe('approval choices', () => {
  it('turn each button into a decision, and a dismissal into none', () => {
    expect(decisionFor(APPROVAL_CHOICES.edit)).toEqual({ accept: true, role: 'editor' });
    expect(decisionFor(APPROVAL_CHOICES.view)).toEqual({ accept: true, role: 'viewer' });
    expect(decisionFor(APPROVAL_CHOICES.suggest)).toEqual({
      accept: true,
      role: 'editor',
      suggest: true,
    });
    expect(decisionFor(APPROVAL_CHOICES.decline)?.accept).toBe(false);
    expect(decisionFor(undefined)).toBeNull();
  });

  it('show whether the requester is verified', () => {
    const request = { userId: 'u', profile: { name: 'Ada', github: null } };

    expect(describeRequest(request)).toBe('Ada (not verified) wants to join your CoEdit session.');
    expect(
      describeRequest({
        ...request,
        profile: {
          name: 'Ada',
          github: { login: 'ada-l', avatarUrl: 'https://a.example.com/a' },
        },
      }),
    ).toContain('Ada (GitHub: ada-l)');
  });
});
