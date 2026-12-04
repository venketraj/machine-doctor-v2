// Structured logging for Google Cloud Logging.
// On Cloud Run, every JSON line written to stdout/stderr is parsed by Cloud Logging:
// `severity` sets the log level, `message` is the summary line, and every other
// field becomes jsonPayload.<field>, which log-based metrics and Log Analytics can query.
// Locally (NODE_ENV !== "production" and LOG_FORMAT !== "json") it prints readable lines.
// See docs/OBSERVABILITY.md.

export type Severity = "DEBUG" | "INFO" | "NOTICE" | "WARNING" | "ERROR" | "CRITICAL";

const json = process.env.LOG_FORMAT === "json" || (process.env.LOG_FORMAT !== "text" && process.env.NODE_ENV === "production") || Boolean(process.env.K_SERVICE);

function write(severity: Severity, event: string, message: string, fields: Record<string, unknown> = {}) {
  if (json) {
    const line = JSON.stringify({
      severity,
      message,
      event,
      service: "machine-doctor",
      ...fields,
      // Groups log lines of one call in Logs Explorer ("Show matching entries")
      ...(fields.sessionId ? { "logging.googleapis.com/labels": { sessionId: String(fields.sessionId) } } : {}),
    });
    (severity === "ERROR" || severity === "CRITICAL" ? process.stderr : process.stdout).write(line + "\n");
  } else {
    const extra = Object.keys(fields).length ? " " + JSON.stringify(fields) : "";
    const out = `[${severity}] ${event}: ${message}${extra}`;
    if (severity === "ERROR" || severity === "CRITICAL") console.error(out);
    else if (severity === "WARNING") console.warn(out);
    else console.log(out);
  }
}

export const log = {
  debug: (event: string, message: string, fields?: Record<string, unknown>) => write("DEBUG", event, message, fields),
  info: (event: string, message: string, fields?: Record<string, unknown>) => write("INFO", event, message, fields),
  warn: (event: string, message: string, fields?: Record<string, unknown>) => write("WARNING", event, message, fields),
  error: (event: string, message: string, fields?: Record<string, unknown>) => write("ERROR", event, message, fields),
};

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
