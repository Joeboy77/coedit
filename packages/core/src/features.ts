export const featureMilestones = {
  liveSync: 1,
  presence: 2,
  invites: 3,
  workspaceSharing: 4,
  resilience: 5,
  keepAlive: 6,
  coAuthors: 7,
  runCommands: 8,
  perUserUndo: 9,
  collaborationTools: 10,
  history: 11,
  hardening: 12,
} as const satisfies Record<string, number>;

export type Feature = keyof typeof featureMilestones;

export const COMPLETED_MILESTONE = 0;

export interface FeatureContext {
  readonly completedMilestone: number;
  readonly enabledForDevelopment: ReadonlySet<Feature>;
}

const defaultContext: FeatureContext = {
  completedMilestone: COMPLETED_MILESTONE,
  enabledForDevelopment: new Set(),
};

export function isFeatureEnabled(
  feature: Feature,
  context: FeatureContext = defaultContext,
): boolean {
  return (
    featureMilestones[feature] <= context.completedMilestone ||
    context.enabledForDevelopment.has(feature)
  );
}
