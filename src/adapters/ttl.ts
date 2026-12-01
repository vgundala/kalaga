export const SESSION_TTL_MS = 7 * 86_400_000;

export function withinSessionTtl(at: string): boolean {
  const t = Date.parse(at);
  return !Number.isNaN(t) && Date.now() - t <= SESSION_TTL_MS;
}
