import { z } from 'zod';

const port = z.coerce.number().int().min(0).max(65_535);
const positiveInt = z.coerce.number().int().positive();

const configSchema = z.object({
  PORT: port.default(8080),
  HOST: z.string().min(1).default('0.0.0.0'),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8080'),
  DB_PATH: z.string().min(1).default('./data/coedit.sqlite'),
  MAX_PARTICIPANTS: positiveInt.default(25),
  MAX_MESSAGE_BYTES: positiveInt.default(1_048_576),
  ROOM_RETENTION_DAYS: positiveInt.default(30),
  HOST_GRACE_SECONDS: positiveInt.default(300),
});

export interface ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly publicUrl: string;
  readonly dbPath: string;
  readonly maxParticipants: number;
  readonly maxMessageBytes: number;
  readonly roomRetentionDays: number;
  readonly hostGraceSeconds: number;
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
    maxParticipants: values.MAX_PARTICIPANTS,
    maxMessageBytes: values.MAX_MESSAGE_BYTES,
    roomRetentionDays: values.ROOM_RETENTION_DAYS,
    hostGraceSeconds: values.HOST_GRACE_SECONDS,
  };
}
