/** Plain lines for `docker compose logs`. Never pass page content or anything a person typed. */
export function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
