/**
 * What went wrong, for a log that may be attached to a bug report. The message
 * itself stays out: services repeat the request in it, and with that what was
 * searched, asked or sent.
 */
export function errorForLog(error: unknown): string {
  const kind = error instanceof Error ? error.name : typeof error;
  const status = /\bHTTP (\d{3})\b/.exec(String(error))?.[1];
  return status ? `${kind}, HTTP ${status}` : kind;
}
