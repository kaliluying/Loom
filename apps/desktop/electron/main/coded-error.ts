/** An Error carrying the app error code callers already match on. */
export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}

/** The app error code carried by an unknown thrown value, if any. */
export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const coded = error as { errorCode?: unknown; data?: { errorCode?: unknown } };
  const code = coded.errorCode ?? coded.data?.errorCode;
  return typeof code === "string" ? code : undefined;
}

/** The `details` string carried by an unknown thrown value, if any. */
export function errorDetailsOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const details = (error as { details?: unknown }).details;
  return typeof details === "string" ? details : undefined;
}
