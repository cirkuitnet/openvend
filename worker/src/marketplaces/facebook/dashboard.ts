import { type Json, PageData } from './page-data.js';

export const DASHBOARD = '/marketplace/you/dashboard';

/** Facebook counts no further than this, and one more when there are more: an account with 1,099 says 21. */
const COUNTS_TO = 20;

/** What the seller dashboard says about how many listings are for sale. */
export class DashboardCollector extends PageData {
  /** At least this many are up or pending. Null: the page didn't say. */
  active: number | null = null;

  /** The same, if that is all of them. */
  get exact(): number | null {
    return this.active !== null && this.active < COUNTS_TO ? this.active : null;
  }

  protected add(o: Json, field: string): void {
    if (field === 'activeAndPending' && typeof o.count_up_to === 'number') this.active = o.count_up_to;
  }
}
