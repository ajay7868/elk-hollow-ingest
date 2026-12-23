// Structured logs. Callers pass route patterns and counts only: never paths, names, phones or member ids.
export const log = (level: "info" | "error", msg: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }) + "\n");
