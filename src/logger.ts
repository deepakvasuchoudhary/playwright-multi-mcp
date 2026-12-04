export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVEL_RANK: Record<LogLevel, number> = {
  error: 4,
  warn: 3,
  info: 2,
  debug: 1,
};

function getConfiguredLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw === "error" || raw === "warn" || raw === "info" || raw === "debug") {
    return raw;
  }
  return "info";
}

function isJsonFormat(): boolean {
  return (process.env.LOG_FORMAT ?? "").toLowerCase() === "json";
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[getConfiguredLevel()];
}

function emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  if (!shouldLog(level)) {
    return;
  }
  const timestamp = new Date().toISOString();
  if (isJsonFormat()) {
    const payload = {
      timestamp,
      level,
      message,
      ...(meta ? sanitizeMeta(meta) : {}),
    };
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  const suffix = meta ? ` ${JSON.stringify(sanitizeMeta(meta))}` : "";
  process.stderr.write(`[${timestamp}] [${level.toUpperCase()}] ${message}${suffix}\n`);
}

function sanitizeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/token|password|secret|authorization|cookie/i.test(k)) {
      out[k] = "[REDACTED]";
    } else if (v instanceof Error) {
      out[k] = { name: v.name, message: v.message };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const logger = {
  error: (message: string, meta?: Record<string, unknown>) => emit("error", message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => emit("warn", message, meta),
  info: (message: string, meta?: Record<string, unknown>) => emit("info", message, meta),
  debug: (message: string, meta?: Record<string, unknown>) => emit("debug", message, meta),
};
