/** An Error carrying the app error code callers already match on. */
export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}
