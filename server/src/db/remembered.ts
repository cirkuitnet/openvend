import { sql } from 'kysely';
import type { Database } from './index.js';

/** How old an answer may be when something changed. An import changes things many times a second. */
const RECENT_MS = 5_000;

interface Entry<T> {
  version: string;
  at: number;
  /** Nobody was saving when the work began, so it saw everything up to its version. */
  settled: boolean;
  value: Promise<T>;
}

/**
 * Something worked out from the whole inventory, kept until the inventory changes. Triggers count
 * those changes (migration 0021), so this holds whoever makes them. Anything new that `compute`
 * depends on needs a trigger too. May run a few seconds behind, except after `forget`.
 */
export class Remembered<T> {
  private entry: Entry<T> | null = null;

  constructor(
    private readonly db: Database,
    private readonly compute: () => Promise<T>,
    /** Another answer that `compute` uses. This one is never surer than that. */
    private readonly uses?: Remembered<unknown>,
  ) {}

  async get(): Promise<T> {
    return (await this.current()).value;
  }

  /** A person changed something, and the next screen has to show it. */
  forget(): void {
    this.entry = null;
  }

  private async current(): Promise<Entry<T>> {
    const recent = this.entry;
    if (recent && Date.now() - recent.at < RECENT_MS) return recent;
    const version = await this.version();
    // Someone else may have begun in the meantime.
    const known = this.entry;
    if (known && (Date.now() - known.at < RECENT_MS || (known.settled && known.version === version))) return known;
    const entry: Entry<T> = { version, at: Date.now(), settled: false, value: undefined! };
    entry.value = this.work(entry);
    this.entry = entry;
    entry.value.catch(() => this.entry === entry && (this.entry = null));
    return entry;
  }

  private async work(entry: Entry<T>): Promise<T> {
    // The count goes up before the change can be seen. So once the count is read, look for anyone
    // still saving, and only then do the work.
    const { rows } = await sql<{ settled: boolean }>`
      SELECT NOT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND backend_xid IS NOT NULL
      ) AS settled
    `.execute(this.db);
    const settled = rows[0]!.settled && (!this.uses || (await this.uses.sureOf(entry.version)));
    const value = await this.compute();
    entry.settled = settled;
    return value;
  }

  /** Is the answer that `get` gives now, and until the next change, the one for this version? */
  private async sureOf(version: string): Promise<boolean> {
    const entry = await this.current();
    await entry.value;
    return entry.settled && entry.version === version;
  }

  private async version(): Promise<string> {
    const { rows } = await sql<{ version: string }>`SELECT last_value AS version FROM inventory_version`.execute(this.db);
    return rows[0]!.version;
  }
}
