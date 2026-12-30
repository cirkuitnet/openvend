import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Config, StandInAt } from '../../config.js';
import { errorText, log } from '../../log.js';

/** A listing as the stand-in keeps it. `buyer` is there so that tests can prove nobody reads it. */
export interface FakeItem {
  id: string;
  name: string;
  /** In cents. */
  price: number;
  status: 'on_sale' | 'stop' | 'trading' | 'sold_out';
  updated: number;
  order?: { orderId: string; status: string };
  buyer?: { id: string; name: string };
  /** Its first photo. Absent: one at Mercari's address for them. Null: none. */
  photo?: string | null;
  /** What its own page says beyond that. Absent: something plain. Null: the page says nothing. */
  detail?: { description?: string; condition?: string; size?: string; brand?: string } | null;
}

export interface FakeMercari {
  origin: string;
  /** Mercari's number for whoever signs in. */
  user: string;
  listings: FakeItem[];
  /** Listings a page. */
  pageSize: number;
  /** The first page of a list comes with the page itself, and isn't asked for. */
  rendered: boolean;
  /** Shown in place of every page: 'check' is a "Just a moment..." page, 'limited' a warning. */
  trouble: 'check' | 'limited' | 'slow down' | null;
  /** Sorts the finished orders by something other than their last change. */
  sortSoldBy: 'updated' | 'created';
  /** Leaves this out of what it says about a list. */
  silentOn: ('totalCount' | 'hasNext' | 'activeOrder')[];
  /** After "Deactivate", asks "Are you sure?" first. */
  asksFirst: boolean;
  /** Called when "Deactivate" was clicked, before anything changes. Return false, and nothing does. */
  onDeactivate: ((item: FakeItem) => boolean | void) | null;
  /** What was clicked on edit pages, as `Deactivate m1`. */
  clicked: string[];
  /** Called before a page of a list is answered. */
  onPage: ((status: string, page: number) => void) | null;
  /** Every page of a list that was asked for, as `status page`. */
  asked: string[];
  /** Requests for data that came without the page's own token. */
  refused: number;
  /** For a server in dev mode: called when a listing changed, and to bring the first ones back. With these, its home page can sell things. */
  onChange: (() => void) | null;
  onReset: (() => void) | null;
  signOut(): void;
  close(): Promise<void>;
}

const TABS: Record<string, FakeItem['status']> = { active: 'on_sale', inactive: 'stop', in_progress: 'trading', complete: 'sold_out' };
const PHOTO = (id: string) => `https://u-mercari-images.mercdn.net/thumb/photos/${id}_1.jpg`;

/** What Mercari's own page code does with a list, as far as OpenVend relies on it. */
const PAGE_SCRIPT = `
(async () => {
  const boot = JSON.parse(document.getElementById('boot').textContent);
  const cache = { ROOT_QUERY: { __typename: 'Query' } };
  window.__APOLLO_CLIENT__ = { cache: { extract: () => JSON.parse(JSON.stringify(cache)) } };
  const keep = (input, list) => {
    for (const item of list.items) {
      if (item.buyer) { cache['User:' + item.buyer.id] = item.buyer; item.buyer = { __ref: 'User:' + item.buyer.id }; }
      cache['Item:' + item.id] = item;
    }
    cache.ROOT_QUERY['userItems(' + JSON.stringify({ input }) + ')'] = { items: list.items.map((i) => ({ __ref: 'Item:' + i.id })), pagination: list.pagination };
    document.getElementById('list').innerHTML = list.items.map((i) => '<li><a href="/us/item/' + i.id + '/"></a> <input inputmode="decimal" value="' + (i.price / 100).toFixed(2) + '"></li>').join('');
    list.items.forEach((i, n) => (document.querySelectorAll('#list a')[n].textContent = i.name));
    if (!list.items.length) document.getElementById('list').textContent = 'No listings here yet';
  };
  if (boot.list) return keep(boot.input, boot.list);
  const { token } = await (await fetch('/v1/initialize', { method: 'POST' })).json();
  const query = new URLSearchParams({ operationName: 'userItemsQuery', variables: JSON.stringify({ userItemsInput: boot.input }), extensions: '{"persistedQuery":{"version":1}}' });
  const res = await fetch('/v1/api?' + query, { headers: { authorization: 'Bearer ' + token } });
  if (res.ok) keep(boot.input, (await res.json()).data.userItems);
})();`;

const html = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:0;padding:40px}input,button{font:inherit;display:block;margin:8px 0;padding:8px;width:300px}</style></head><body>${body}<footer><a href="/signup/">Create an account</a> <a href="/help/">Help</a></footer></body></html>`;

const HEADER = '<header><a href="/">Mercari</a> <a href="/mypage/">My page</a> <a href="/sell/">Sell</a></header>';
const BANNER = '<div id="cookies">Privacy settings <button>Customize</button><button>Got it</button></div>';

async function form(req: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
}

/**
 * A small site that behaves like Mercari where OpenVend touches it: a sign-in with email, password and a
 * code, the seller's lists page by page, loaded by the page itself with a token that only the page has.
 */
export async function fakeMercari(port = 0, host = '127.0.0.1'): Promise<FakeMercari> {
  /** Sessions by cookie: half-way (password given) and all the way in. */
  const sessions = new Map<string, { in: boolean; token: string }>();
  const session = (req: IncomingMessage) => sessions.get(/(?:^|; )_mercari_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '');

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers }).end(body);
    const page = (title: string, body: string, status = 200) => send(status, 'text/html; charset=utf-8', html(title, body));
    const go = (to: string, headers: Record<string, string> = {}) => res.writeHead(302, { location: to, ...headers }).end();
    const me = session(req);

    if (url.pathname.startsWith('/v1/')) {
      if (mercari.trouble === 'slow down') return send(429, 'application/json', '{"errors":[{"message":"Too many requests"}]}');
      if (!me?.in) return send(401, 'application/json', '{}');
      if (url.pathname === '/v1/initialize') return send(200, 'application/json', JSON.stringify({ token: me.token }));
      if (req.headers.authorization !== `Bearer ${me.token}`) {
        mercari.refused++;
        return send(401, 'application/json', '{}');
      }
      if (req.method === 'POST') {
        // The page's own request to change a listing.
        const { operationName, variables } = JSON.parse((await form(req)).get('body') ?? '{}') as { operationName?: string; variables?: { id?: string } };
        const target = mercari.listings.find((l) => l.id === variables?.id);
        if (!target) return send(404, 'application/json', '{}');
        mercari.clicked.push(`${operationName} ${target.id}`);
        if (operationName === 'Deactivate' && target.status === 'on_sale' && mercari.onDeactivate?.(target) !== false && target.status === 'on_sale') target.status = 'stop';
        if (operationName === 'Activate' && target.status === 'stop') target.status = 'on_sale';
        if (operationName === 'Delete') mercari.listings = mercari.listings.filter((l) => l !== target);
        mercari.onChange?.();
        return send(200, 'application/json', '{"data":{}}');
      }
      const { userItemsInput: input } = JSON.parse(url.searchParams.get('variables') ?? '{}') as { userItemsInput: Input };
      return send(200, 'application/json', JSON.stringify({ data: { userItems: list(input) } }));
    }
    if (mercari.trouble === 'check') return page('Just a moment...', '<div id="challenge-form">Verifying you are human</div>', 403);

    if (url.pathname === '/login/' && req.method === 'POST') {
      const id = randomUUID();
      sessions.set(id, { in: false, token: randomUUID() });
      return go('/verification/', { 'set-cookie': `_mercari_session=${id}; Path=/; Max-Age=2592000; HttpOnly` });
    }
    if (url.pathname === '/verification/' && req.method === 'POST') {
      if (!me || (await form(req)).get('code') !== '123456') return go('/verification/');
      me.in = true;
      return go('/mypage/listings/active/');
    }
    if (url.pathname === '/login/' || (url.pathname === '/verification/' && !me)) {
      return page('Log in - Mercari', `<h1>Log in</h1><form method="post" action="/login/"><input name="email" type="email" placeholder="Email" autofocus><input name="password" type="password" placeholder="Password"><button>Log in</button></form><a href="/signup/">Sign up</a>`);
    }
    if (url.pathname === '/verification/') {
      return page('Verify - Mercari', `<h1>Enter the code we sent you</h1><form method="post"><input name="code" inputmode="numeric" placeholder="Code" autofocus><button>Verify</button></form><p>The stand-in's code is 123456.</p>`);
    }
    if (url.pathname === '/logout/') {
      for (const [id, s] of sessions) if (s === me) sessions.delete(id);
      return go('/');
    }
    if (!me?.in) {
      if (url.pathname === '/') return page('Mercari', '<header><a href="/">Mercari</a> <a href="/login/">Log in</a> <a href="/signup/">Sign up</a></header><h1>Mercari</h1>');
      return go('/login/');
    }
    if (req.method === 'POST' && mercari.onChange) {
      const selling = mercari.listings.find((l) => url.pathname === `/stand-in/sell/${l.id}/` && l.status === 'on_sale');
      if (selling) Object.assign(selling, { status: 'sold_out', updated: Math.floor(Date.now() / 1000), order: { orderId: randomUUID(), status: 'done' }, buyer: { id: '1', name: 'Stand-in buyer' } });
      if (url.pathname === '/stand-in/start-over/') mercari.onReset?.();
      else mercari.onChange();
      return go('/');
    }
    const warning = mercari.trouble === 'limited' ? '<p role="alert">Your account has been limited.</p>' : '';
    const tab = /^\/mypage\/listings\/([a-z_]+)\/$/.exec(url.pathname)?.[1];
    if (tab && TABS[tab]) {
      const n = Number(url.searchParams.get('page') ?? 1);
      const input: Input = { sellerId: Number(mercari.user), status: TABS[tab], keyword: '', sortBy: tab === 'complete' ? mercari.sortSoldBy : 'created', sortType: 'desc', page: n, includeTotalCount: true };
      const boot = { input, list: mercari.rendered && n === 1 ? list(input) : null };
      return page(
        'My listings - Mercari',
        `${HEADER}${warning}<nav>${Object.keys(TABS).map((t) => `<a href="/mypage/listings/${t}/">${t}</a>`).join(' ')}</nav><ul id="list"></ul>` +
          `<a href="?page=${n + 1}">Next</a>${BANNER}<div role="dialog">Clicks and views <button>OK</button></div>` +
          `<script type="application/json" id="boot">${JSON.stringify(boot).replaceAll('<', '\\u003c')}</script><script>${PAGE_SCRIPT}</script>`,
      );
    }
    if (url.pathname === '/mypage/listings/') return go('/mypage/listings/active/');
    const editing = mercari.listings.find((l) => url.pathname === `/sell/edit/${l.id}/`);
    if (editing) {
      const toggle = editing.status === 'stop' ? 'Activate' : 'Deactivate';
      return page(
        `Edit ${editing.name.replace(/[&<>"]/g, '')} | Mercari`,
        `${HEADER}${warning}<h1>Edit listing</h1><form onsubmit="return false"><input name="name"><div style="height:900px"></div>` +
          `<button type="button" data-testid="ActivateDeactivateButton">${toggle}</button><button data-testid="DeleteButton" type="button">Delete</button><button data-testid="ListButton" type="submit">Update</button></form>` +
          `<div role="dialog" id="sure" hidden>Are you sure? <button type="button" id="yes">${toggle}</button><button type="button" id="no">Cancel</button></div>` +
          `<script>(() => {
            const change = async (operationName) => {
              const { token } = await (await fetch('/v1/initialize', { method: 'POST' })).json();
              await fetch('/v1/api', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ body: JSON.stringify({ operationName, variables: { id: ${JSON.stringify(editing.id)} } }) }) });
              location.href = '/mypage/listings/active/';
            };
            const ask = ${JSON.stringify(mercari.asksFirst)};
            document.querySelector('[data-testid=ActivateDeactivateButton]').onclick = () => (ask ? (document.getElementById('sure').hidden = false) : change(${JSON.stringify(toggle)}));
            document.getElementById('yes').onclick = () => change(${JSON.stringify(toggle)});
            document.getElementById('no').onclick = () => (document.getElementById('sure').hidden = true);
            document.querySelector('[data-testid=DeleteButton]').onclick = () => change('Delete');
          })();</script>`,
      );
    }
    const item = mercari.listings.find((l) => url.pathname === `/us/item/${l.id}/`);
    if (item) {
      // The listing's own page keeps more of it than a list does, its buyer too.
      const more = item.detail === null ? {} : {
        description: item.detail?.description ?? `${item.name}. Smoke-free home.`,
        itemCondition: { __typename: 'ItemDetailItemCondition', id: 3, name: item.detail?.condition ?? 'Good' },
        itemSize: item.detail?.size ? { __typename: 'ItemDetailItemSize', id: 5, name: item.detail.size } : null,
        itemCategory: { __typename: 'MasterItemCategory', id: 1975, level: 2, name: 'Athletic Skirts' },
        itemCategoryHierarchy: [{ __typename: 'MasterItemCategory', id: 1, level: 0, name: 'Women' }, { __typename: 'MasterItemCategory', id: 19, level: 1, name: 'Athletic apparel' }],
        brand: { __typename: 'ItemDetailItemBrand', id: 8081, name: item.detail?.brand ?? 'No brand' },
        shippingPayer: { __typename: 'MasterShippingPayer', id: 2, name: 'Seller', code: 'seller' },
        shippingClass: { __typename: 'ItemDetailShippingClass', id: 2550, name: '0.5 lb', fee: 599 },
        created: item.updated - 86_400,
        photos: [1, 2].map((n) => ({ __typename: 'Photo', imageUrl: `https://u-mercari-images.mercdn.net/photos/${item.id}_${n}.jpg?width=1200`, thumbnail: PHOTO(item.id) })),
      };
      const detail = { __typename: 'ItemDetail', id: item.id, name: item.name, price: item.price, status: item.status, updated: item.updated, buyer: item.buyer ?? null, seller: { id: mercari.user }, ...more };
      return page(
        `${item.name.replace(/[&<>"]/g, '')} | Mercari`,
        `${HEADER}${warning}<h1 id="name"></h1><p>$${(item.price / 100).toFixed(2)}</p><a data-testid="EditListing" href="/sell/edit/${item.id}/">Edit item</a>` +
          `<script type="application/json" id="boot">${JSON.stringify(detail).replaceAll('<', '\\u003c')}</script>` +
          `<script>(() => {
            const detail = JSON.parse(document.getElementById('boot').textContent);
            document.getElementById('name').textContent = detail.name;
            const cache = { ROOT_QUERY: { __typename: 'Query' } };
            cache['ItemDetail:' + detail.id] = detail;
            cache.ROOT_QUERY['item(' + JSON.stringify({ id: detail.id }) + ')'] = { __ref: 'ItemDetail:' + detail.id };
            setTimeout(() => (window.__APOLLO_CLIENT__ = { cache: { extract: () => JSON.parse(JSON.stringify(cache)) } }), 150);
          })();</script>`,
      );
    }
    if (url.pathname === '/' || url.pathname === '/mypage/') {
      // A buyer, for a server in dev mode.
      const shop = mercari.listings
        .filter((l) => l.status === 'on_sale')
        .map((l) => `<form method="post" action="/stand-in/sell/${l.id}/"><span>${l.name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}, $${(l.price / 100).toFixed(2)}</span><button>Buy this one</button></form>`);
      const dev = mercari.onChange ? `<h2>For sale</h2>${shop.join('') || '<p>Nothing.</p>'}<form method="post" action="/stand-in/start-over/"><button>Start over with the first listings</button></form>` : '';
      return page('Mercari', `${HEADER}${warning}<h1>Mercari</h1><a href="/mypage/listings/active/">My listings</a> <a href="/logout/">Log out</a>${dev}${BANNER}`);
    }
    return page('Not found - Mercari', `${HEADER}<h1>Page not found</h1>`, 404);
  });

  interface Input {
    sellerId: number;
    status: FakeItem['status'];
    keyword: string;
    sortBy: string;
    sortType: string;
    page: number;
    includeTotalCount: boolean;
  }
  /** One page of a list, as the data request answers it: the whole listing, its buyer too. */
  function list(input: Input) {
    mercari.onPage?.(input.status, input.page);
    mercari.asked.push(`${input.status} ${input.page}`);
    const all = mercari.listings.filter((l) => l.status === input.status);
    // As kept is as created, the newest first.
    if (input.sortBy === 'updated') all.sort((a, b) => b.updated - a.updated);
    const start = (input.page - 1) * mercari.pageSize;
    const silent = (what: FakeMercari['silentOn'][number]) => mercari.silentOn.includes(what);
    return {
      items: all.slice(start, start + mercari.pageSize).map((l) => ({
        __typename: 'Item',
        id: l.id,
        name: l.name,
        price: l.price,
        originalPrice: l.price,
        status: l.status,
        subStatus: null,
        updated: l.updated,
        numLikes: 0,
        itemPv: 3,
        photos: l.photo === null ? [] : [{ thumbnail: l.photo ?? PHOTO(l.id), imageUrl: l.photo ?? PHOTO(l.id) }],
        activeOrder: l.order && !silent('activeOrder') ? { __typename: 'Order', ...l.order } : null,
        buyer: l.buyer ? { __typename: 'User', ...l.buyer } : null,
      })),
      pagination: {
        __typename: 'Pagination',
        pageSize: mercari.pageSize,
        currentPage: input.page,
        ...(silent('totalCount') ? {} : { totalCount: all.length }),
        ...(silent('hasNext') ? {} : { hasNext: start + mercari.pageSize < all.length }),
      },
    };
  }

  await new Promise<void>((r) => server.listen(port, host, r));
  const mercari: FakeMercari = {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    user: '700123',
    listings: [],
    pageSize: 20,
    rendered: false,
    trouble: null,
    sortSoldBy: 'updated',
    silentOn: [],
    asksFirst: false,
    onDeactivate: null,
    clicked: [],
    onPage: null,
    asked: [],
    refused: 0,
    onChange: null,
    onReset: null,
    signOut: () => sessions.clear(),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  return mercari;
}

/** Listings to start with, for a server in dev mode. */
export function firstListings(now = Date.now()): FakeItem[] {
  const ago = (days: number) => Math.floor(now / 1000) - days * 86_400;
  const up = ['Levi\'s 501 jeans 32x30', 'Pyrex mixing bowl set', 'Nike Air Max 90 size 9', 'Vintage Coach crossbody bag', 'LEGO Star Wars set 75301'];
  return [
    ...up.map((name, i): FakeItem => ({ id: `m9000000${i + 1}`, name, price: 1800 + i * 700, status: 'on_sale', updated: ago(i + 2), photo: null })),
    { id: 'm90000010', name: 'Corelle dinner plates, set of 4', price: 2200, status: 'stop', updated: ago(9), photo: null },
    { id: 'm90000020', name: 'Patagonia fleece vest M', price: 3465, status: 'sold_out', updated: ago(20), order: { orderId: randomUUID(), status: 'done' }, buyer: { id: '1', name: 'Stand-in buyer' }, photo: null },
  ];
}

/** The stand-in for a server in dev mode: it keeps its listings, and its home page can buy one. */
export async function startMercariStandIn(config: Pick<Config, 'profileDir'> & { dev: StandInAt }): Promise<FakeMercari> {
  const file = join(config.profileDir, 'stand-in-mercari.json');
  const saved = await readFile(file, 'utf8').then((text) => JSON.parse(text) as FakeItem[], () => null);
  const mercari = await fakeMercari(config.dev.port, '0.0.0.0');
  mercari.listings = saved ?? firstListings();
  let saving = Promise.resolve();
  mercari.onChange = () => {
    const now = JSON.stringify(mercari.listings);
    saving = saving.then(() => writeFile(file, now)).catch((err: unknown) => log(`couldn't save the Mercari stand-in's listings: ${errorText(err)}`));
  };
  mercari.onReset = () => {
    mercari.listings = firstListings();
    mercari.onChange?.();
  };
  log(`dev mode: a stand-in for Mercari is at ${config.dev.url}`);
  return mercari;
}
