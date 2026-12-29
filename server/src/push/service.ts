import { AdapterError } from '@openvend/contract';
import { type Database, json } from '../db/index.js';
import type { Alert, Job, PushDevice, PushSettings } from '../db/schema.js';
import { type AlertKind, resolveAlerts } from '../inventory/alerts.js';
import type { Sales, ToHandOver } from '../inventory/sales.js';
import type { Sealer } from '../lib/crypto.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { DeviceGoneError, Firebase, type PushMessage, PushSetupError, ServiceAccount } from './firebase.js';

/** Older news than this isn't worth a buzz: the server was off, or couldn't reach Google. */
const STALE_MS = 12 * 3600_000;

export interface PushChoice {
  sales: boolean;
  problems: boolean;
}

/** Notifications on phones. Off until an admin connects a Firebase project. */
export class PushService {
  private client: { from: number; firebase: Firebase } | null = null;

  constructor(
    private readonly db: Database,
    private readonly sealer: Sealer,
    private readonly registry: MarketplaceRegistry,
    private readonly sales: Sales,
    private readonly fetchImpl: typeof fetch,
  ) {}

  async settings(): Promise<PushSettings | null> {
    return (await this.db.selectFrom('push_settings').selectAll().executeTakeFirst()) ?? null;
  }

  /** `text`: the file with the project's private key. */
  async connect(text: string): Promise<PushSettings> {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    const account = ServiceAccount.safeParse(raw);
    if (!account.success) {
      throw new PushSetupError("That isn't the private key. In Firebase it is under Project settings, Service accounts.");
    }
    const { android, ios } = await new Firebase(account.data, this.fetchImpl).apps();
    const values = {
      project_id: account.data.project_id,
      key: this.sealer.seal(account.data),
      android: json(android),
      ios: json(ios),
      updated_at: new Date(),
    };
    return this.db.transaction().execute(async (trx) => {
      await resolveAlerts(trx, { kinds: ['push_failed'] });
      const before = await trx.selectFrom('push_settings').select('project_id').forUpdate().executeTakeFirst();
      // Phones are registered with one project.
      if (before && before.project_id !== values.project_id) await trx.deleteFrom('push_device').execute();
      return trx
        .insertInto('push_settings')
        .values(values)
        .onConflict((oc) => oc.column('id').doUpdateSet(values))
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  async disconnect(): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('push_device').execute();
      await trx.deleteFrom('push_settings').execute();
      await resolveAlerts(trx, { kinds: ['push_failed'] });
    });
  }

  async device(sessionId: string): Promise<PushDevice | null> {
    return (await this.db.selectFrom('push_device').selectAll().where('session_id', '=', sessionId).executeTakeFirst()) ?? null;
  }

  async register(sessionId: string, fid: string, platform: 'android' | 'ios', choice: PushChoice): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // The same phone may have logged out and in again.
      await trx.deleteFrom('push_device').where('fid', '=', fid).where('session_id', '!=', sessionId).execute();
      const values = { fid, platform, sales: choice.sales, problems: choice.problems };
      await trx
        .insertInto('push_device')
        .values({ session_id: sessionId, ...values })
        .onConflict((oc) => oc.column('session_id').doUpdateSet(values))
        .execute();
    });
  }

  async unregister(sessionId: string): Promise<void> {
    await this.db.deleteFrom('push_device').where('session_id', '=', sessionId).execute();
  }

  async sendTest(device: PushDevice): Promise<void> {
    await this.send(device, {
      id: 'test',
      channel: 'sales',
      title: 'Notifications work',
      body: 'This phone hears from OpenVend.',
      path: '/home',
    });
    // Whatever was wrong. If it still is for another phone, the next one says so again.
    await resolveAlerts(this.db, { kinds: ['push_failed'] });
  }

  /** Runs a job from outbox.ts. */
  async run(job: Pick<Job, 'payload'>): Promise<{ sent: boolean }> {
    const { deviceId, saleId, alertId } = job.payload as { deviceId: string; saleId?: string; alertId?: string };
    const device = await this.db.selectFrom('push_device').selectAll().where('id', '=', deviceId).executeTakeFirst();
    // Switched off, or logged out, since.
    if (!device) return { sent: false };
    const message = saleId ? await this.aboutSale(saleId) : await this.aboutAlert(alertId!);
    if (!message) return { sent: false };
    try {
      await this.send(device, message);
      return { sent: true };
    } catch (err) {
      if (err instanceof DeviceGoneError) return { sent: false };
      // Trying again changes nothing until someone looks at the project.
      if (err instanceof PushSetupError) throw new AdapterError('unsupported', err.message);
      throw err;
    }
  }

  private async send(device: PushDevice, message: PushMessage): Promise<void> {
    const fid = device.fid;
    if (!fid) throw new DeviceGoneError();
    try {
      await (await this.firebase()).send(fid, device.platform, message);
    } catch (err) {
      // The app still wants to hear: it says its new id when it opens next.
      if (err instanceof DeviceGoneError) {
        await this.db.updateTable('push_device').set({ fid: null }).where('id', '=', device.id).where('fid', '=', fid).execute();
      }
      throw err;
    }
  }

  /** Kept while the settings stay the same, for its access token. */
  private async firebase(): Promise<Firebase> {
    const settings = await this.settings();
    if (!settings) throw new PushSetupError('Notifications are off on this server');
    const from = settings.updated_at.getTime();
    if (this.client?.from !== from) {
      this.client = { from, firebase: new Firebase(this.sealer.open<ServiceAccount>(settings.key), this.fetchImpl) };
    }
    return this.client.firebase;
  }

  private name(marketplace: string | null): string {
    return marketplace ? (this.registry.get(marketplace)?.displayName ?? marketplace) : 'a marketplace';
  }

  private async aboutSale(id: string): Promise<PushMessage | null> {
    const sale = await this.db.selectFrom('sale_event').selectAll().where('id', '=', id).executeTakeFirst();
    if (!sale || sale.cancelled || stale(sale.created_at)) return null;
    const [sold] = await this.sales.describe([sale]);
    return { id, channel: 'sales', ...this.saleText(sold!), path: sold!.itemId ? `/items/${sold!.itemId}` : '/home' };
  }

  private saleText({ sale, title, priceCents, currency, elsewhere }: ToHandOver): Pick<PushMessage, 'title' | 'body'> {
    const price = priceCents === null || !currency ? null : money(priceCents, currency);
    // Not every marketplace says what it went for. Then it is only what was asked.
    const known = sale.price_cents !== null;
    const down = elsewhere.filter((e) => e.state === 'coming_down').map((e) => this.name(e.marketplace));
    return {
      title: `Sold on ${this.name(sale.marketplace)}${price && known ? ` for ${price}` : ''}`,
      body: [
        `${sale.quantity > 1 ? `${sale.quantity} × ` : ''}${title}${price && !known ? `, listed at ${price}` : ''}`,
        ...(sale.awaiting_payment ? ["The buyer hasn't paid yet."] : []),
        ...(down.length ? [`Coming down on ${down.join(' and ')}.`] : []),
      ].join('\n'),
    };
  }

  private async aboutAlert(id: string): Promise<PushMessage | null> {
    const alert = await this.db.selectFrom('alert').selectAll().where('id', '=', id).executeTakeFirst();
    if (!alert || alert.resolved_at || stale(alert.created_at)) return null;
    const text = await this.alertText(alert);
    return text && { id, channel: 'problems', ...text };
  }

  private async alertText(alert: Alert): Promise<Pick<PushMessage, 'title' | 'body' | 'path'> | null> {
    const account = alert.account_id
      ? await this.db.selectFrom('marketplace_account').select('marketplace').where('id', '=', alert.account_id).executeTakeFirst()
      : undefined;
    const item = alert.item_id ? await this.db.selectFrom('item').select(['title', 'status']).where('id', '=', alert.item_id).executeTakeFirst() : undefined;
    const listing = alert.listing_id
      ? await this.db.selectFrom('listing').select('title').where('id', '=', alert.listing_id).executeTakeFirst()
      : undefined;
    const where = this.name(account?.marketplace ?? null);
    // Someone takes down what is still for sale: that can wait, and they know.
    if ((alert.kind === 'delist_failed' || alert.kind === 'manual_delist') && item?.status !== 'sold') return null;
    const what = item?.title ?? listing?.title ?? 'An item';
    switch (alert.kind as AlertKind) {
      case 'double_sale':
        return { title: 'Sold twice', body: `${what}\nIt sold on ${where} too. Two buyers may be waiting.`, path: '/alerts' };
      case 'delist_failed':
        return { title: `Still up on ${where}`, body: `${what}\nOpenVend couldn't take it down. Remove it there yourself.`, path: '/alerts' };
      case 'manual_delist':
        return { title: `Take it down on ${where}`, body: `${what}\nRemove it there, or it could sell twice.`, path: '/alerts' };
      case 'auth_required':
        return { title: `Sign in to ${where} again`, body: "Until then, OpenVend can't see what sells there.", path: '/marketplaces' };
      case 'checkpoint':
        return { title: `${where} needs your attention`, body: "Until that's done, OpenVend can't see what sells there.", path: '/marketplaces' };
      default:
        return null;
    }
  }
}

const stale = (since: Date) => Date.now() - since.getTime() > STALE_MS;

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, trailingZeroDisplay: 'stripIfInteger' }).format(cents / 100);
}
