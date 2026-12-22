// The host's admin API (packages/server/src/http.ts, loopback + host session only): share panel, 양식 dialogs.

export async function admin(path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/admin/${path}`, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as Record<string, unknown>;
}
