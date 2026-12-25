import { AdapterError } from '@openvend/contract';
import type { EbayConfig } from '../../config.js';
import { EBAY_ENDPOINTS, EBAY_SITE_COUNTRIES } from './constants.js';
import { applicationToken } from './oauth.js';

export interface EbayCategory {
  id: string;
  name: string;
  /** From the top of the tree down to its parent, like "Clothing > Women". */
  path: string;
}

export interface EbayAspect {
  name: string;
  required: boolean;
  /** Takes more than one value. */
  multiple: boolean;
  /** Takes values that aren't in the list. */
  freeText: boolean;
  /** Longest value, in characters. */
  maxLength: number;
  values: string[];
}

/** What eBay asks about items in one category. */
export interface CategoryForm {
  conditions: { id: string; name: string }[];
  conditionRequired: boolean;
  aspects: EbayAspect[];
}

/** Some lists run to thousands of brands. Those take other values too. */
const MAX_FREE_VALUES = 200;
const KEEP_MS = 24 * 3600_000;
const MAX_KEPT = 500;

interface Suggestions {
  categorySuggestions?: {
    category?: { categoryId?: string; categoryName?: string };
    categoryTreeNodeAncestors?: { categoryName?: string; categoryTreeNodeLevel?: number }[];
  }[];
}
interface Aspects {
  aspects?: {
    localizedAspectName?: string;
    aspectConstraint?: { aspectRequired?: boolean; aspectMode?: string; itemToAspectCardinality?: string; aspectMaxLength?: number };
    aspectValues?: { localizedValue?: string }[];
  }[];
}
interface Conditions {
  itemConditionPolicies?: {
    itemConditionRequired?: boolean;
    itemConditions?: {
      conditionId?: string;
      conditionDescription?: string;
      conditionDescriptors?: { conditionDescriptorConstraint?: { usage?: string } }[];
    }[];
  }[];
}

/**
 * eBay's categories and what it asks in each (Taxonomy and Metadata API). The same for every
 * seller, so it uses the app's own token: trouble here says nothing about an account.
 */
export class EbayCatalog {
  private token: { token: string; expiresAt: number } | null = null;
  private treeId: Promise<string> | null = null;
  private readonly forms = new Map<string, { at: number; form: Promise<CategoryForm> }>();
  readonly country: string;

  constructor(
    private readonly config: EbayConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.country = EBAY_SITE_COUNTRIES[config.siteId] ?? 'US';
  }

  /** What the REST APIs call this eBay site. */
  get marketplaceId(): string {
    return `EBAY_${this.country}`;
  }

  /** The best categories for some words, or for a category number someone typed. */
  async suggest(text: string): Promise<EbayCategory[]> {
    const q = text.trim().slice(0, 350);
    if (!q) return [];
    if (/^\d+$/.test(q)) return [{ id: q, name: `Category ${q}`, path: '' }];
    const res = await this.get<Suggestions>(
      `/commerce/taxonomy/v1/category_tree/${await this.tree()}/get_category_suggestions?q=${encodeURIComponent(q)}`,
    );
    return (res.categorySuggestions ?? []).flatMap(({ category, categoryTreeNodeAncestors }) =>
      category?.categoryId
        ? {
            id: category.categoryId,
            name: category.categoryName ?? category.categoryId,
            path: [...(categoryTreeNodeAncestors ?? [])]
              .sort((a, b) => (a.categoryTreeNodeLevel ?? 0) - (b.categoryTreeNodeLevel ?? 0))
              .map((a) => a.categoryName)
              .filter(Boolean)
              .join(' > '),
          }
        : [],
    );
  }

  form(categoryId: string): Promise<CategoryForm> {
    const kept = this.forms.get(categoryId);
    if (kept && Date.now() - kept.at < KEEP_MS) return kept.form;
    const form = this.loadForm(categoryId);
    this.forms.delete(categoryId);
    this.forms.set(categoryId, { at: Date.now(), form });
    if (this.forms.size > MAX_KEPT) this.forms.delete(this.forms.keys().next().value!);
    form.catch(() => {
      if (this.forms.get(categoryId)?.form === form) this.forms.delete(categoryId);
    });
    return form;
  }

  private async loadForm(categoryId: string): Promise<CategoryForm> {
    const id = encodeURIComponent(categoryId);
    const [aspects, policies] = await Promise.all([
      this.get<Aspects>(`/commerce/taxonomy/v1/category_tree/${await this.tree()}/get_item_aspects_for_category?category_id=${id}`),
      this.get<Conditions>(
        `/sell/metadata/v1/marketplace/${this.marketplaceId}/get_item_condition_policies?filter=${encodeURIComponent(`categoryIds:{${categoryId}}`)}`,
      ),
    ]);
    const policy = policies.itemConditionPolicies?.[0];
    // Only clothes and shoes are made for someone. eBay calls their sizes free text, but since
    // August 2026 it blocks listings with one that isn't on its list.
    const worn = (aspects.aspects ?? []).some((a) => a.localizedAspectName === 'Department');
    return {
      conditionRequired: policy?.itemConditionRequired ?? false,
      conditions: (policy?.itemConditions ?? []).flatMap((c) =>
        // Graded trading cards and coins need a grade as well, which OpenVend has no field for.
        !c.conditionId || c.conditionDescriptors?.some((d) => d.conditionDescriptorConstraint?.usage === 'REQUIRED')
          ? []
          : { id: c.conditionId, name: c.conditionDescription ?? c.conditionId },
      ),
      aspects: (aspects.aspects ?? []).flatMap((a) => {
        if (!a.localizedAspectName) return [];
        const c = a.aspectConstraint ?? {};
        // eBay escapes some of these for HTML, like "&amp; Other Stories".
        const values = (a.aspectValues ?? []).flatMap((v) => v.localizedValue?.replaceAll('&amp;', '&') ?? []);
        const fixedSize = worn && values.length > 0 && /^(US Shoe )?Size$/.test(a.localizedAspectName);
        const freeText = c.aspectMode !== 'SELECTION_ONLY' && !fixedSize;
        return {
          name: a.localizedAspectName,
          required: c.aspectRequired ?? false,
          multiple: c.itemToAspectCardinality === 'MULTI',
          freeText,
          maxLength: c.aspectMaxLength ?? 65,
          values: freeText ? values.slice(0, MAX_FREE_VALUES) : values,
        };
      }),
    };
  }

  private tree(): Promise<string> {
    this.treeId ??= this.get<{ categoryTreeId?: string }>(
      `/commerce/taxonomy/v1/get_default_category_tree_id?marketplace_id=${this.marketplaceId}`,
    ).then((r) => {
      if (!r.categoryTreeId) throw new AdapterError('error', 'eBay has no categories for this site');
      return r.categoryTreeId;
    });
    this.treeId.catch(() => (this.treeId = null));
    return this.treeId;
  }

  private async get<T>(path: string): Promise<T> {
    if (!this.token || this.token.expiresAt - Date.now() < 120_000) {
      this.token = await applicationToken(this.config, this.fetchImpl);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${EBAY_ENDPOINTS[this.config.env].api}${path}`, {
        headers: { authorization: `Bearer ${this.token.token}`, accept: 'application/json', 'accept-encoding': 'gzip' },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (cause) {
      throw new AdapterError('transient', `eBay unreachable: ${String(cause)}`, { cause });
    }
    if (res.status === 401) this.token = null;
    if (res.status === 401 || res.status >= 500) throw new AdapterError('transient', `eBay's categories: HTTP ${res.status}`);
    if (res.status === 429) throw new AdapterError('rate_limited', "eBay's daily limit for looking up categories is used up.");
    const text = await res.text();
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        message = (JSON.parse(text) as { errors?: { message?: string }[] }).errors?.[0]?.message ?? message;
      } catch {
        /* not JSON */
      }
      throw new AdapterError('error', `eBay: ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
}
