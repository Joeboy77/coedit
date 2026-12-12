import { z } from 'zod';

const port = z.coerce.number().int().min(0).max(65_535);
const positiveInt = z.coerce.number().int().positive();

function originOf(value: string): string | null {
  return URL.canParse(value) ? new URL(value).origin : null;
}

function isPortsOrigin(value: string): boolean {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return url.protocol === 'https:' || (url.protocol === 'http:' && local);
}

const configSchema = z
  .object({
    PORT: port.default(8080),
    HOST: z.string().min(1).default('0.0.0.0'),
    PUBLIC_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8080'),
    DB_PATH: z.string().min(1).default('./data/coedit.sqlite'),
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\/\S+$/)
      .optional(),
    KEEP_ALIVE_MAX_ROOM_MB: positiveInt.default(256),
    MAX_PARTICIPANTS: positiveInt.default(25),
    MAX_MESSAGE_BYTES: positiveInt.default(4_194_304),
    ROOM_RETENTION_DAYS: positiveInt.default(30),
    HOST_GRACE_SECONDS: positiveInt.default(300),
    MAX_ROOMS: positiveInt.default(10_000),
    GITHUB_API_URL: z.url({ protocol: /^https?$/ }).default('https://api.github.com'),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    CLIENT_IP_HEADER: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .transform((name) => name.toLowerCase())
      .optional(),
    TRUSTED_PROXY_HOPS: positiveInt.max(10).default(1),
    EXTENSION_ID: z
      .string()
      .regex(/^[a-z0-9-]+\.[a-z0-9-]+$/)
      .default('joeboy.coedit'),
    SERVER_SECRET: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43,}$/)
      .optional(),
    POLICY_FILE: z.string().min(1).max(1_024).optional(),
    WEB_CLIENT_DIR: z.string().min(1).max(1_024).optional(),
    PORTS_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine(isPortsOrigin, 'must use https')
      .transform((value) => new URL(value).origin)
      .optional(),
    SSO_CLIENT_SECRET: z.string().min(1).max(1_024).optional(),
    AUDIT_EXPORT_TOKEN: z
      .string()
      .regex(/^[A-Za-z0-9_-]{32,256}$/)
      .optional(),
  })
  .refine(
    (values) =>
      values.PORTS_ORIGIN === undefined || values.PORTS_ORIGIN !== originOf(values.PUBLIC_URL),
    {
      path: ['PORTS_ORIGIN'],
      error: 'must be a different origin from PUBLIC_URL',
    },
  );

export interface ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly publicUrl: string;
  readonly dbPath: string;
  readonly databaseUrl?: string;
  readonly keepAliveMaxRoomBytes: number;
  readonly maxParticipants: number;
  readonly maxMessageBytes: number;
  readonly roomRetentionDays: number;
  readonly hostGraceSeconds: number;
  readonly maxRooms: number;
  readonly githubApiUrl: string;
  readonly trustProxy: boolean;
  readonly clientIpHeader?: string;
  readonly proxyHops: number;
  readonly extensionId: string;
  readonly serverSecret?: Uint8Array;
  readonly policyFile?: string;
  readonly ssoClientSecret?: string;
  readonly auditExportToken?: string;
  readonly webClientDir?: string;
  readonly portsOrigin?: string;
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid server configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const values = result.data;
  return {
    port: values.PORT,
    host: values.HOST,
    publicUrl: values.PUBLIC_URL,
    dbPath: values.DB_PATH,
    keepAliveMaxRoomBytes: values.KEEP_ALIVE_MAX_ROOM_MB * 1_048_576,
    ...(values.DATABASE_URL === undefined ? {} : { databaseUrl: values.DATABASE_URL }),
    maxParticipants: values.MAX_PARTICIPANTS,
    maxMessageBytes: values.MAX_MESSAGE_BYTES,
    roomRetentionDays: values.ROOM_RETENTION_DAYS,
    hostGraceSeconds: values.HOST_GRACE_SECONDS,
    maxRooms: values.MAX_ROOMS,
    githubApiUrl: values.GITHUB_API_URL,
    trustProxy: values.TRUST_PROXY === 'true',
    ...(values.CLIENT_IP_HEADER === undefined ? {} : { clientIpHeader: values.CLIENT_IP_HEADER }),
    proxyHops: values.TRUSTED_PROXY_HOPS,
    extensionId: values.EXTENSION_ID,
    ...(values.SERVER_SECRET === undefined
      ? {}
      : { serverSecret: Buffer.from(values.SERVER_SECRET, 'base64url') }),
    ...(values.POLICY_FILE === undefined ? {} : { policyFile: values.POLICY_FILE }),
    ...(values.WEB_CLIENT_DIR === undefined ? {} : { webClientDir: values.WEB_CLIENT_DIR }),
    ...(values.PORTS_ORIGIN === undefined ? {} : { portsOrigin: values.PORTS_ORIGIN }),
    ...(values.SSO_CLIENT_SECRET === undefined
      ? {}
      : { ssoClientSecret: values.SSO_CLIENT_SECRET }),
    ...(values.AUDIT_EXPORT_TOKEN === undefined
      ? {}
      : { auditExportToken: values.AUDIT_EXPORT_TOKEN }),
  };
}
