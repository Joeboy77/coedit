import { Emitter, redact } from '@coedit/core';

export interface Logger {
  readonly debug: (message: string) => void;
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
}

export interface LogSink {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogLine {
  readonly level: LogLevel;
  readonly message: string;
}

export class RedactingLog implements Logger {
  readonly onLine = new Emitter<LogLine>();
  private readonly secrets = new Set<string>();

  constructor(private readonly sink: LogSink) {}

  readonly debug = (message: string): void => {
    this.write('debug', message);
  };

  readonly info = (message: string): void => {
    this.write('info', message);
  };

  readonly warn = (message: string): void => {
    this.write('warn', message);
  };

  readonly error = (message: string): void => {
    this.write('error', message);
  };

  protect(secret: string): void {
    this.secrets.add(secret);
  }

  clean(text: string): string {
    return redact(text, this.secrets);
  }

  private write(level: LogLevel, message: string): void {
    const clean = this.clean(message);
    this.sink[level](clean);
    this.onLine.emit({ level, message: clean });
  }
}
