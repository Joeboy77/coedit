import { z } from 'zod';

export const MAX_RESTRICTION_ENTRIES = 100;

export const githubLoginSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/)
  .transform((login) => login.toLowerCase());

export const emailDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);

export const roomRestrictionSchema = z
  .strictObject({
    githubLogins: z.array(githubLoginSchema).max(MAX_RESTRICTION_ENTRIES),
    emailDomains: z.array(emailDomainSchema).max(MAX_RESTRICTION_ENTRIES),
  })
  .refine((restriction) => restriction.githubLogins.length + restriction.emailDomains.length > 0, {
    error: 'a restriction needs at least one account or domain',
  });

export type RoomRestriction = z.infer<typeof roomRestrictionSchema>;

export const SIGN_IN_MODES = ['open', 'github', 'sso'] as const;
export type SignInMode = (typeof SIGN_IN_MODES)[number];

export const CREATE_ROOM_MODES = ['anyone', 'github', 'sso'] as const;
export type CreateRoomMode = (typeof CREATE_ROOM_MODES)[number];

export const relayPolicyInfoSchema = z.strictObject({
  signIn: z.enum(SIGN_IN_MODES),
  createRooms: z.enum(CREATE_ROOM_MODES),
  sso: z.strictObject({ name: z.string().min(1).max(80) }).nullable(),
  githubScopes: z.array(z.string().regex(/^[a-z:_]{1,32}$/)).max(10),
});

export type RelayPolicyInfo = z.infer<typeof relayPolicyInfoSchema>;

export const AI_POLICY_MODES = ['allow', 'forbid'] as const;
export type AiPolicyMode = (typeof AI_POLICY_MODES)[number];

export const AI_PROVIDER_NAMES = ['vscode', 'anthropic', 'openai', 'google', 'local'] as const;
export type AiProviderName = (typeof AI_PROVIDER_NAMES)[number];

export const AI_MESSAGE_TYPES = ['ai-ask', 'ai-result', 'ai-file'] as const;

export const AI_POLICY_QUERY = 'ai=1';

export const aiPolicyInfoSchema = z.strictObject({
  mode: z.enum(AI_POLICY_MODES),
  providers: z.array(z.enum(AI_PROVIDER_NAMES)).max(AI_PROVIDER_NAMES.length),
});

export type AiPolicyInfo = z.infer<typeof aiPolicyInfoSchema>;

export const OPEN_AI_POLICY: AiPolicyInfo = { mode: 'allow', providers: [] };

export const relayPolicyWithAiSchema = relayPolicyInfoSchema.extend({
  ai: aiPolicyInfoSchema.optional(),
});

export type RelayPolicyWithAi = z.infer<typeof relayPolicyWithAiSchema>;

export function aiProviderAllowed(policy: AiPolicyInfo, provider: AiProviderName): boolean {
  return (
    policy.mode === 'allow' &&
    (policy.providers.length === 0 || policy.providers.includes(provider))
  );
}

export const ssoFlowSchema = z.strictObject({
  flowId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  url: z.url({ protocol: /^https?$/ }),
  expiresAt: z.number().int(),
});

export type SsoFlow = z.infer<typeof ssoFlowSchema>;

export const ssoFlowStatusSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('pending') }),
  z.strictObject({
    status: z.literal('done'),
    ssoToken: z.string().min(1).max(2_048),
    expiresAt: z.number().int(),
  }),
  z.strictObject({ status: z.literal('failed'), error: z.string().max(80) }),
]);

export type SsoFlowStatus = z.infer<typeof ssoFlowStatusSchema>;

export function restrictionAllows(
  restriction: RoomRestriction,
  identity: { readonly githubLogin: string | null; readonly emailDomains: readonly string[] },
): boolean {
  const login = identity.githubLogin?.toLowerCase() ?? null;
  if (login !== null && restriction.githubLogins.includes(login)) {
    return true;
  }
  return identity.emailDomains.some((domain) =>
    restriction.emailDomains.includes(domain.toLowerCase()),
  );
}
