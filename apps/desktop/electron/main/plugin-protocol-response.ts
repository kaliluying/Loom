/** A plain 404 for a custom plugin scheme. Sniffing is disabled. */
export function pluginProtocolNotFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain", "x-content-type-options": "nosniff" },
  });
}
