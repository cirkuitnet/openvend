import { type Json, PageData } from './page-data.js';

export const DASHBOARD = '/marketplace/you/dashboard';

/** Facebook counts only up to some number. The phone app says "100+", so that is a limit; others look like one. */
const CAPPED_FROM = 99;

/** What the seller dashboard says about how many listings are for sale. */
export class DashboardCollector extends PageData {
  /** At least this many are up or pending. Null: the page didn't say. */
  active: number | null = null;

  /** The same, if that is all of them. */
  get exact(): number | null {
    if (this.active === null || (this.active >= CAPPED_FROM && [0, 1, 49].includes(this.active % 50))) return null;
    return this.active;
  }

  protected add(o: Json, field: string): void {
    if (field === 'activeAndPending' && typeof o.count_up_to === 'number') this.active = o.count_up_to;
  }
}
