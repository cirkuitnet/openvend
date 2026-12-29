import { isDeepStrictEqual } from 'node:util';
import { AdapterError } from '@openvend/contract';
import { z } from 'zod';
import { type EbayClient, EbayRestError } from './client.js';

/**
 * Business policies: how the listings of a seller are shipped, paid and returned. They live on eBay
 * (Account API). OpenVend shows them all, but only changes the ones that fit its few questions:
 * the rest have settings it would hide from whoever edits them.
 */

export const ShippingTerms = z
  .object({
    /** Who pays: `free` the seller, `flat` the buyer, always the same, `calculated` the buyer, by weight and distance. */
    cost: z.enum(['free', 'flat', 'calculated']),
    /** eBay's code of the shipping service. */
    service: z.string().min(1).max(100),
    /** What the buyer pays when `cost` is `flat`. */
    priceCents: z.number().int().min(1).max(100_000).nullable(),
    /** Business days until the parcel is on its way. */
    handlingDays: z.number().int().min(0).max(30),
  })
  .meta({ id: 'EbayShippingTerms' });
export type ShippingTerms = z.infer<typeof ShippingTerms>;

export const ReturnTerms = z
  .object({
    /** How long buyers have to send something back. 0: no returns. */
    days: z.number().int().min(0).max(60),
    /** Who pays to send it back. */
    paidBy: z.enum(['buyer', 'seller']),
  })
  .meta({ id: 'EbayReturnTerms' });
export type ReturnTerms = z.infer<typeof ReturnTerms>;

export const PaymentTerms = z
  .object({
    /** Buyers pay at once. Otherwise an order can wait for its payment. */
    immediate: z.boolean(),
  })
  .meta({ id: 'EbayPaymentTerms' });
export type PaymentTerms = z.infer<typeof PaymentTerms>;

const terms = {
  shipping: ShippingTerms.optional(),
  payment: PaymentTerms.optional(),
  returns: ReturnTerms.optional(),
};

export const EbayPolicy = z
  .object({
    id: z.string(),
    name: z.string(),
    /** Only the one of its kind is there. None: it has settings OpenVend doesn't know, so change it on eBay. */
    ...terms,
  })
  .meta({ id: 'EbayPolicy' });
export type EbayPolicy = z.infer<typeof EbayPolicy>;

/** A policy to add, with exactly one kind of terms. */
export const EbayPolicyDraft = z.object({ name: z.string().trim().min(1).max(64), ...terms }).meta({ id: 'EbayPolicyDraft' });
export type EbayPolicyDraft = z.infer<typeof EbayPolicyDraft>;

export const EbayShippingService = z
  .object({ code: z.string(), name: z.string(), flat: z.boolean(), calculated: z.boolean() })
  .meta({ id: 'EbayShippingService' });
export type EbayShippingService = z.infer<typeof EbayShippingService> & { carrier: string | null };

export type PolicyKind = 'shipping' | 'payment' | 'returns';
const API_NAMES = { shipping: 'fulfillment', payment: 'payment', returns: 'return' } as const;

export interface PolicySite {
  /** `EBAY_US` */
  marketplaceId: string;
  currency: string;
}

// ---- eBay's side ----------------------------------------------------------------------------

interface Amount {
  value?: string;
  currency?: string;
}
interface RawService {
  shippingServiceCode?: string;
  shippingCarrierCode?: string;
  freeShipping?: boolean;
  shippingCost?: Amount;
  additionalShippingCost?: Amount;
  [other: string]: unknown;
}
interface RawShippingOption {
  optionType?: string;
  costType?: string;
  packageHandlingCost?: Amount;
  rateTableId?: string;
  shippingServices?: RawService[];
  [other: string]: unknown;
}
interface RawPolicy {
  name?: string;
  categoryTypes?: { name?: string; default?: boolean }[];
  fulfillmentPolicyId?: string;
  paymentPolicyId?: string;
  returnPolicyId?: string;
  handlingTime?: { value?: number; unit?: string };
  shippingOptions?: RawShippingOption[];
  freightShipping?: boolean;
  immediatePay?: boolean;
  returnsAccepted?: boolean;
  returnPeriod?: { value?: number; unit?: string };
  returnShippingCostPayer?: string;
  internationalOverride?: unknown;
  [other: string]: unknown;
}

const cents = (a: Amount | undefined) => Math.round(Number(a?.value ?? 0) * 100);

function readShipping(raw: RawPolicy): ShippingTerms | null {
  const domestic = (raw.shippingOptions ?? []).filter((o) => o.optionType === 'DOMESTIC');
  const [option] = domestic;
  const [service] = option?.shippingServices ?? [];
  if (domestic.length !== 1 || option!.shippingServices?.length !== 1 || !service?.shippingServiceCode) return null;
  if (raw.freightShipping || option!.rateTableId || cents(option!.packageHandlingCost)) return null;
  if ((raw.handlingTime?.unit ?? 'DAY') !== 'DAY') return null;
  const base = { service: service.shippingServiceCode, handlingDays: raw.handlingTime?.value ?? 0 };
  if (service.freeShipping) return { cost: 'free', priceCents: null, ...base };
  if (option!.costType === 'CALCULATED') return { cost: 'calculated', priceCents: null, ...base };
  if (option!.costType !== 'FLAT_RATE') return null;
  const priceCents = cents(service.shippingCost);
  return priceCents ? { cost: 'flat', priceCents, ...base } : { cost: 'free', priceCents: null, ...base };
}

function readReturns(raw: RawPolicy): ReturnTerms | null {
  if (raw.internationalOverride) return null;
  const paidBy = raw.returnShippingCostPayer === 'SELLER' ? 'seller' : 'buyer';
  if (!raw.returnsAccepted) return { days: 0, paidBy };
  const { value, unit } = raw.returnPeriod ?? {};
  return value && (unit ?? 'DAY') === 'DAY' ? { days: value, paidBy } : null;
}

const readPayment = (raw: RawPolicy): PaymentTerms => ({ immediate: raw.immediatePay ?? false });

export function readPolicy(kind: PolicyKind, raw: RawPolicy): EbayPolicy | null {
  const id = raw[`${API_NAMES[kind]}PolicyId`] as string | undefined;
  if (!id) return null;
  const policy = { id, name: raw.name ?? id };
  // Cars have deposits and deadlines.
  if (raw.categoryTypes?.some((c) => c.name === 'MOTORS_VEHICLES')) return policy;
  const terms = { shipping: readShipping, payment: readPayment, returns: readReturns }[kind](raw);
  const read = EbayPolicy.safeParse({ ...policy, ...(terms ? { [kind]: terms } : {}) });
  // Say, 40 days until it ships.
  return read.success ? read.data : policy;
}

/** `raw` with other terms. Everything OpenVend doesn't ask about stays: eBay replaces a policy as a whole. */
export function applyTerms(raw: RawPolicy, t: EbayPolicyDraft, services: EbayShippingService[], site: PolicySite): RawPolicy {
  const next = structuredClone(raw);
  if (t.payment) next.immediatePay = t.payment.immediate;
  if (t.returns) {
    next.returnsAccepted = t.returns.days > 0;
    if (t.returns.days) {
      next.returnPeriod = { value: t.returns.days, unit: 'DAY' };
      next.returnShippingCostPayer = t.returns.paidBy.toUpperCase();
    } else {
      delete next.returnPeriod;
      delete next.returnShippingCostPayer;
    }
  }
  if (t.shipping) {
    const { cost, priceCents, handlingDays } = t.shipping;
    next.handlingTime = { value: handlingDays, unit: 'DAY' };
    next.shippingOptions ??= [];
    let option = next.shippingOptions.find((o) => o.optionType === 'DOMESTIC');
    if (!option) next.shippingOptions.unshift((option = { optionType: 'DOMESTIC' }));
    const before = option.shippingServices?.[0];
    const service: RawService = { ...before, shippingServiceCode: t.shipping.service, freeShipping: cost === 'free' };
    if (before?.shippingServiceCode !== t.shipping.service) {
      const carrier = services.find((s) => s.code === t.shipping!.service)?.carrier;
      if (carrier) service.shippingCarrierCode = carrier;
      else delete service.shippingCarrierCode;
    }
    const costType = cost === 'calculated' ? 'CALCULATED' : 'FLAT_RATE';
    // Discounts are made for one or the other.
    if (option.costType !== costType) delete option.shippingDiscountProfileId;
    option.costType = costType;
    if (cost !== 'flat') {
      delete service.shippingCost;
      delete service.additionalShippingCost;
    } else if (cents(before?.shippingCost) !== priceCents) {
      service.shippingCost = { value: (priceCents! / 100).toFixed(2), currency: site.currency };
      // What a second item in the parcel costs: eBay wants no more than for the first.
      if (cents(service.additionalShippingCost) > priceCents!) service.additionalShippingCost = service.shippingCost;
    }
    if (cost === 'free') delete option.packageHandlingCost;
    option.shippingServices = [service];
  }
  return next;
}

/** Someone changed it on eBay, or on another device. */
export class PolicyChangedError extends Error {}

// ---- calls ----------------------------------------------------------------------------------

export interface PolicyList {
  /** False: the seller doesn't use business policies yet. */
  available: boolean;
  shipping: EbayPolicy[];
  payment: EbayPolicy[];
  returns: EbayPolicy[];
}

/** eBay's answer to someone who doesn't use business policies, when asked for theirs. */
const NOT_OPTED_IN = '20403';

export async function listPolicies(client: EbayClient, site: PolicySite): Promise<PolicyList> {
  const list = async (kind: PolicyKind) => {
    const api = API_NAMES[kind];
    const res = await client.rest<Record<string, RawPolicy[] | undefined>>('GET', `/sell/account/v1/${api}_policy?marketplace_id=${site.marketplaceId}`);
    return (res[`${api}Policies`] ?? []).flatMap((p) => readPolicy(kind, p) ?? []);
  };
  try {
    const [shipping, payment, returns] = await Promise.all([list('shipping'), list('payment'), list('returns')]);
    return { available: true, shipping, payment, returns };
  } catch (err) {
    if (err instanceof EbayRestError && err.errorIds.includes(NOT_OPTED_IN)) {
      return { available: false, shipping: [], payment: [], returns: [] };
    }
    throw err;
  }
}

const PROGRAM = 'SELLING_POLICY_MANAGEMENT';

/** Switch business policies on for a seller who doesn't use them yet. True when that had to be done. */
async function optIn(client: EbayClient): Promise<boolean> {
  const { programs } = await client.rest<{ programs?: { programType?: string }[] }>('GET', '/sell/account/v1/program/get_opted_in_programs');
  if (programs?.some((p) => p.programType === PROGRAM)) return false;
  await client.rest('POST', '/sell/account/v1/program/opt_in', { programType: PROGRAM });
  return true;
}

function kindOf(t: EbayPolicyDraft): PolicyKind {
  return t.shipping ? 'shipping' : t.payment ? 'payment' : 'returns';
}

export async function createPolicy(client: EbayClient, draft: EbayPolicyDraft, services: EbayShippingService[], site: PolicySite): Promise<EbayPolicy> {
  const kind = kindOf(draft);
  const body = applyTerms(
    { name: draft.name, marketplaceId: site.marketplaceId, categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }] },
    draft,
    services,
    site,
  );
  const justOptedIn = await optIn(client);
  try {
    const made = await client.rest<RawPolicy>('POST', `/sell/account/v1/${API_NAMES[kind]}_policy`, body);
    const policy = readPolicy(kind, { ...body, ...made });
    if (!policy) throw new AdapterError('error', 'eBay gave no number for the new policy');
    return policy;
  } catch (err) {
    if (err instanceof EbayRestError && err.errorIds.includes(NOT_OPTED_IN) && (justOptedIn || /opted in/i.test(err.explanation))) {
      throw new AdapterError('error', 'eBay is switching on business policies for your account. That can take up to a day. Try again later.', { cause: err });
    }
    throw err;
  }
}

/**
 * Change the terms of a policy from `before`, which is what someone saw when they started. Its name
 * stays: eBay's guide says it can't be changed.
 */
export async function updatePolicy(client: EbayClient, id: string, before: EbayPolicyDraft, draft: EbayPolicyDraft, services: EbayShippingService[], site: PolicySite): Promise<EbayPolicy> {
  const kind = kindOf(draft);
  const path = `/sell/account/v1/${API_NAMES[kind]}_policy/${encodeURIComponent(id)}`;
  const { warnings: _, ...raw } = await client.rest<RawPolicy>('GET', path);
  const now = readPolicy(kind, raw)?.[kind];
  if (!now) {
    throw new AdapterError('error', "This policy has settings OpenVend doesn't know. Change it on eBay.");
  }
  if (!isDeepStrictEqual(now, before[kind])) throw new PolicyChangedError();
  const body = applyTerms(raw, draft, services, site);
  delete body[`${API_NAMES[kind]}PolicyId`];
  // No longer in use, and refused by some calls.
  body.categoryTypes = body.categoryTypes?.map(({ default: _, ...c }) => c);
  await client.rest('PUT', path, body);
  return readPolicy(kind, { ...raw, ...body })!;
}

// ---- shipping services ----------------------------------------------------------------------

interface RawServiceDetails {
  Description?: string;
  ShippingService?: string;
  ShippingServiceID?: string;
  ServiceType?: string[];
  ShippingCarrier?: string[];
  ValidForSellingFlow?: string;
  InternationalService?: string;
}

const KEEP_MS = 24 * 3600_000;

/** The services an eBay site ships with inside its country. The same for every seller. */
export class ShippingServices {
  private kept: { at: number; list: EbayShippingService[] } | null = null;

  async list(client: EbayClient): Promise<EbayShippingService[]> {
    if (this.kept && Date.now() - this.kept.at < KEEP_MS) return this.kept.list;
    const res = await client.trading('GeteBayDetails', '<DetailName>ShippingServiceDetails</DetailName>');
    const list = ((res.ShippingServiceDetails as RawServiceDetails[] | undefined) ?? []).flatMap((d): EbayShippingService[] => {
      const usable = d.ValidForSellingFlow === 'true' && d.InternationalService !== 'true' && d.ShippingService;
      const flat = d.ServiceType?.includes('Flat') ?? false;
      const calculated = d.ServiceType?.includes('Calculated') ?? false;
      if (!usable || !(flat || calculated)) return [];
      return [{ code: d.ShippingService!, name: d.Description ?? d.ShippingService!, flat, calculated, carrier: d.ShippingCarrier?.[0] ?? null }];
    });
    if (list.length) this.kept = { at: Date.now(), list };
    return list;
  }
}

// ---- ready-made ones ------------------------------------------------------------------------

const draft = (name: string, terms: Omit<EbayPolicyDraft, 'name'>): EbayPolicyDraft => ({ name, ...terms });

export interface PolicySuggestions {
  shipping: EbayPolicyDraft[];
  payment: EbayPolicyDraft[];
  returns: EbayPolicyDraft[];
}

/** Common policies to pick from, without the ones the seller has already. */
export function suggestPolicies(have: PolicyList, services: EbayShippingService[], site: PolicySite): PolicySuggestions {
  const find = (name: RegExp, by: 'flat' | 'calculated') => services.find((s) => s[by] && name.test(s.name))?.code;
  const shipping: EbayPolicyDraft[] = [];
  // A flat rate comes without a price: whoever picks it fills that in.
  const offer = (name: string, cost: ShippingTerms['cost'], service: string | undefined) => {
    if (service) shipping.push(draft(name, { shipping: { cost, service, priceCents: null, handlingDays: 2 } }));
  };
  const usps = /^USPS Ground Advantage\b/i;
  const ups = /^UPS Ground\b(?!.*saver)/i;
  offer('Free shipping, USPS Ground Advantage', 'free', find(usps, 'flat'));
  offer('Buyer pays by weight, USPS Ground Advantage', 'calculated', find(usps, 'calculated'));
  offer('Buyer pays a flat rate, USPS Ground Advantage', 'flat', find(usps, 'flat'));
  offer('Buyer pays by weight, UPS Ground', 'calculated', find(ups, 'calculated'));

  const returns = [
    draft('30-day returns, buyer pays', { returns: { days: 30, paidBy: 'buyer' } }),
    draft('30-day returns, free for buyers', { returns: { days: 30, paidBy: 'seller' } }),
    // Elsewhere the law often says otherwise.
    ...(site.marketplaceId === 'EBAY_US' ? [draft('No returns', { returns: { days: 0, paidBy: 'buyer' } })] : []),
  ];
  const payment = [draft('Pay right away', { payment: { immediate: true } })];

  const left = (kind: PolicyKind, drafts: EbayPolicyDraft[]) => {
    const names = new Set(have[kind].map((p) => p.name.toLowerCase()));
    return drafts
      .filter((d) => !have[kind].some((p) => sameTerms(p, d)))
      .map((d) => {
        // eBay wants names used once.
        let name = d.name;
        for (let n = 2; names.has(name.toLowerCase()); n++) name = `${d.name} (${n})`;
        return { ...d, name };
      });
  };
  return { shipping: left('shipping', shipping), payment: left('payment', payment), returns: left('returns', returns) };
}

function sameTerms(p: EbayPolicy, d: EbayPolicyDraft): boolean {
  if (p.shipping && d.shipping) return p.shipping.cost === d.shipping.cost && p.shipping.service === d.shipping.service;
  if (p.payment && d.payment) return p.payment.immediate === d.payment.immediate;
  if (p.returns && d.returns) return p.returns.days === d.returns.days && (!d.returns.days || p.returns.paidBy === d.returns.paidBy);
  return false;
}
