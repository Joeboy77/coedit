import { describe, expect, it } from 'vitest';
import { featureMilestones, isFeatureEnabled, type Feature } from '../src/features.js';

const allFeatures = Object.keys(featureMilestones) as Feature[];

describe('feature flags', () => {
  it('keeps every unfinished milestone disabled by default', () => {
    expect(allFeatures.filter((feature) => isFeatureEnabled(feature))).toEqual([]);
  });

  it('enables features whose milestone is complete', () => {
    const context = { completedMilestone: 2, enabledForDevelopment: new Set<Feature>() };

    expect(allFeatures.filter((feature) => isFeatureEnabled(feature, context))).toEqual([
      'liveSync',
      'presence',
    ]);
  });

  it('enables an unfinished feature only when development explicitly opts in', () => {
    const context = {
      completedMilestone: 0,
      enabledForDevelopment: new Set<Feature>(['keepAlive']),
    };

    expect(isFeatureEnabled('keepAlive', context)).toBe(true);
    expect(isFeatureEnabled('presence', context)).toBe(false);
  });

  it('assigns every milestone from 1 to 12 exactly one feature', () => {
    const milestones = Object.values(featureMilestones).sort((a, b) => a - b);

    expect(milestones).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
  });
});
