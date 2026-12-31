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
  /** What the form for a new listing was sent, the newest last. */
  listed: Record<string, string>[];
  /** Where the form goes once a listing is up: its own page, or the seller's list. */
  afterList: 'confirmation' | 'item' | 'list';
  /** "refuse": the form takes everything and lists nothing. */
  listing: 'works' | 'refuse' | 'fickle' | 'card' | 'window';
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

/**
 * The form for a new listing, with the names Mercari's own page gives its fields. Like there: the
 * category comes from a window with three levels, the brand from a list that narrows, a size is asked
 * only for clothing, and a shipping label is suggested once there is a title and a category.
 */
const SELL_FORM = `
<h1>List an item</h1>
<form method="post" action="/sell/" id="sell">
  <input type="file" accept="image/*" multiple data-testid="SellPhotoInput" style="display:none"><p id="photos">0/12</p><input type="hidden" name="photos" value="0">
  <input name="sellName" data-testid="Title" maxlength="80" placeholder="What are you selling?">
  <textarea name="sellDescription" data-testid="Description" maxlength="1000" placeholder="Describe your item (5+ words)"></textarea>
  <button type="button" data-testid="SellCategoryFieldButton">Select category</button><input type="hidden" name="category">
  <input data-testid="Brand" id="sellBrandId" placeholder="Select brand" autocomplete="off"><input type="hidden" name="brand"><ul id="brands" role="listbox" style="position:absolute;z-index:2;background:#fff;margin:0;padding:0;list-style:none;width:300px"></ul>
  <div data-testid="NoBrandLink"><input type="checkbox" id="-1" value="-1" form="none" style="display:inline;width:auto"><label for="-1">No brand / Not sure</label></div><p data-testid="BrandErrorText" hidden></p>
  ${['New', 'LikeNew', 'Good', 'Fair', 'Poor'].map((c) => `<label data-testid="Condition${c}"><input type="radio" name="condition" value="${c.replace('LikeNew', 'Like new')}" style="display:inline;width:auto"> ${c}</label>`).join('')}
  <div id="sizeBox"></div><input type="hidden" name="size">
  <p data-testid="ShipsFrom">46000</p>
  <label for="MERCARI" data-testid="RadioLabel"><input id="MERCARI" type="radio" form="none" name="deliveryOptions" value="MERCARI" style="display:inline;width:auto"></label><button type="button" data-testid="MercariShipping">Prepaid label</button>
  <div id="labelBox" hidden><input data-testid="SelectShipping" readonly value="Add title and category to enable shipping">
  <div data-testid="ShippingPayerOption" id="ShippingPayerOption" tabindex="0" aria-haspopup="listbox">Offer buyers free shipping? <b>Yes (Recommended)</b></div><ul id="payers" hidden>
    <li data-testid="FreeShippingYesButton" role="option">Yes (Recommended)</li><li data-testid="FreeShippingNoButton" role="option">No</li></ul>
  </div><input type="hidden" name="freeShipping" value="yes"><input type="hidden" name="delivery" value="">
  <label for="SOYO" data-testid="RadioLabel"><input id="SOYO" type="radio" form="none" name="deliveryOptions" value="SOYO" style="display:inline;width:auto"></label><button type="button" data-testid="ShipOnYourOwn">Ship on your own</button>
  <input name="sellPrice" data-testid="Price" id="Price" inputmode="decimal" placeholder="(min $1/max $2000)"><p data-testid="PriceError" hidden></p>
  <button type="button" data-testid="SmartPricingButton" role="button" aria-pressed="true">ON</button><input type="hidden" name="smart" value="on"><p data-testid="ErrorText" hidden></p>
  <p data-testid="ItemPrice">$0.00</p>
  <button type="button" data-testid="SaveDraftButton">Save draft</button><button type="submit" data-testid="ListButton">List</button>
</form>
<div role="dialog" data-testid="ListingTemplatesEducationDialog" style="position:fixed;top:10px;right:10px;background:#fff">Listing templates <button type="button" data-testid="ListingTemplatesEducationGotIt">Got it</button></div>
<div role="dialog" data-testid="DialogWrapper" id="smartSure" hidden>Before you turn off Smart Pricing... <button type="button" id="smartOff">Turn off</button><button type="button" id="smartKeep">Cancel</button></div>
<div role="dialog" id="categories" hidden><button type="button" aria-label="Close">x</button><button type="button" aria-label="Back">&lt;</button><div data-testid="CategoryDialogBody"></div></div>
<script>(() => {
  const TREE = { Women: { 'Athletic apparel': ['Jackets', 'Athletic Skirts', 'All Athletic apparel'], Dresses: ['Midi', 'Maxi', 'All Dresses'] }, Home: { Bedding: ['Quilts', 'Blankets', 'Other', 'All Bedding'], 'Home decor': ['Vases', 'Home Decor Lamps', 'All Home decor'] }, Other: { Other: [] } };
  const BRANDS = ['Nick Jr.', 'Nike', 'Nikki Rich', 'CRZ YOGA', 'Stiffel', 'Patagonia'];
  const SIZES = ['XS (0-2)', 'S (4-6)', 'M (8-10)', 'L (12-14)', 'One Size'];
  const at = (id) => document.querySelector('[data-testid="' + id + '"]');
  const named = (n) => document.querySelector('[name="' + n + '"]');
  at('ListingTemplatesEducationGotIt').onclick = (e) => e.target.parentElement.remove();
  at('SellPhotoInput').onchange = (e) => { named('photos').value = e.target.files.length; document.getElementById('photos').textContent = e.target.files.length + '/12'; };

  const box = document.getElementById('categories'), body = at('CategoryDialogBody');
  let path = [];
  const suggest = () => { at('SelectShipping').value = at('Title').value.trim() && named('category').value ? 'USPS Ground Advantage' : 'Add title and category to enable shipping'; };
  const sizes = () => {
    const wears = named('category').value.startsWith('Women');
    document.getElementById('sizeBox').innerHTML = wears ? '<input data-testid="Size" id="itemSizeId" placeholder="Select size" readonly><ul id="sizes" role="listbox" hidden></ul>' : '';
    named('size').value = '';
    if (!wears) return;
    const list = document.getElementById('sizes');
    for (const s of SIZES) { const li = document.createElement('li'); li.dataset.testid = 'Size-option'; li.textContent = s; li.onclick = () => { at('Size').value = s; named('size').value = s; list.hidden = true; }; list.append(li); }
    at('Size').onclick = () => (list.hidden = false);
    at('Size').onkeydown = (e) => e.key === 'Escape' && (list.hidden = true);
  };
  // How it ships is chosen for you only where Mercari is sure of a label: here, for what is worn.
  const ship = (how) => { document.getElementById('MERCARI').checked = how === 'label'; document.getElementById('SOYO').checked = how === 'own'; named('delivery').value = how; document.getElementById('labelBox').hidden = how !== 'label'; };
  const choose = (parts) => { named('category').value = parts.join(' > '); at('SellCategoryFieldButton').textContent = parts.join(' > '); box.hidden = true; sizes(); suggest(); if (parts[0] === 'Women' && !named('delivery').value) ship('label'); };
  const show = () => {
    const level = path.length === 0 ? Object.keys(TREE) : path.length === 1 ? Object.keys(TREE[path[0]]) : TREE[path[0]][path[1]];
    body.innerHTML = '';
    for (const name of level) {
      const row = document.createElement('button'); row.type = 'button'; row.dataset.testid = 'CategoryRow'; row.textContent = name;
      row.onclick = () => {
        if (path.length === 2) return choose(name.startsWith('All ') ? path : [...path, name]);
        path = [...path, name];
        if (path.length === 2 && !TREE[path[0]][path[1]].length) return choose(path);
        show();
      };
      body.append(row);
    }
  };
  at('SellCategoryFieldButton').onclick = () => { path = []; box.hidden = false; show(); };
  box.querySelector('[aria-label=Back]').onclick = () => { path = path.slice(0, -1); show(); };
  box.querySelector('[aria-label=Close]').onclick = () => (box.hidden = true);
  at('Title').oninput = suggest;

  const brands = document.getElementById('brands');
  at('Brand').oninput = () => {
    brands.innerHTML = ''; named('brand').value = ''; document.getElementById('-1').checked = false;
    const typed = at('Brand').value.trim().toLowerCase();
    // Emptied, it offers them all, and it stays open over what is below until Escape or a choice.
    for (const b of BRANDS.filter((x) => !typed || x.toLowerCase().includes(typed.slice(0, 3)))) {
      const li = document.createElement('li'); li.dataset.testid = 'Brand-option'; li.setAttribute('role', 'option'); li.textContent = b;
      li.onmousedown = (e) => { e.preventDefault(); at('Brand').value = b; named('brand').value = b; brands.innerHTML = ''; };
      brands.append(li);
    }
  };
  // Like Mercari's: what was typed and not picked from the list goes.
  at('Brand').onblur = () => { if (!named('brand').value && !document.getElementById('-1').checked) at('Brand').value = ''; };
  at('Brand').onkeydown = (e) => e.key === 'Escape' && (brands.innerHTML = '');

  document.getElementById('-1').onchange = (e) => { at('Brand').value = e.target.checked ? 'No brand / Not sure' : ''; named('brand').value = e.target.checked ? '-1' : ''; };
  const smart = at('SmartPricingButton');
  smart.onclick = () => { if (smart.getAttribute('aria-pressed') === 'true') document.getElementById('smartSure').hidden = false; else { smart.setAttribute('aria-pressed', 'true'); smart.textContent = 'ON'; named('smart').value = 'on'; } };
  document.getElementById('smartOff').onclick = () => { smart.setAttribute('aria-pressed', 'false'); smart.textContent = 'OFF'; named('smart').value = 'off'; document.getElementById('smartSure').hidden = true; };
  document.getElementById('smartKeep').onclick = () => (document.getElementById('smartSure').hidden = true);
  const payer = at('ShippingPayerOption'), payers = document.getElementById('payers');
  payer.onclick = () => (payers.hidden = false);
  for (const li of payers.children) li.onclick = () => { payer.querySelector('b').textContent = li.textContent; named('freeShipping').value = li.textContent.startsWith('Yes') ? 'yes' : 'no'; payers.hidden = true; };
  at('ShipOnYourOwn').onclick = () => ship('own');
  at('MercariShipping').onclick = () => ship('label');
  at('Price').oninput = () => { const n = Number(at('Price').value); at('ItemPrice').textContent = '$' + (Number.isFinite(n) ? n.toFixed(2) : '0.00'); };
  document.getElementById('sell').onsubmit = (e) => {
    const price = Number(at('Price').value);
    const missing = !named('delivery').value || !at('Title').value.trim() || !named('category').value || !document.querySelector('[name=condition]:checked') || (at('Size') && !named('size').value) || !(price >= 1 && price <= 2000) || named('photos').value === '0';
    const say = (id, text) => { at(id).hidden = !text; at(id).textContent = text; };
    // As Mercari's does: no brand said is an error, and so is a floor too close to a low price.
    say('BrandErrorText', named('brand').value ? '' : 'Please select a brand.');
    say('ErrorText', named('smart').value === 'on' ? 'The floor price needs to be more than $9.' : '');
    if (!named('brand').value || named('smart').value === 'on') e.preventDefault();
    if (missing) { e.preventDefault(); at('PriceError').hidden = false; at('PriceError').textContent = 'Something is missing.'; }
  };
})();</script>`;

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
    if (/^\/sell\/confirmation\/m\d+\/$/.test(url.pathname)) return page('Your Go-to Marketplace | Mercari', `${HEADER}<h1>Your listing is live</h1>`);
    if (url.pathname === '/sell/' && req.method === 'POST') {
      const sent = Object.fromEntries(await form(req));
      mercari.listed.push(sent);
      if (mercari.listing === 'refuse') return go('/sell/');
      const id = `m${Date.now()}${mercari.listings.length}`;
      mercari.listings.unshift({
        id,
        name: sent.sellName ?? '',
        price: Math.round(Number(sent.sellPrice) * 100),
        status: 'on_sale',
        updated: Math.floor(Date.now() / 1000),
        detail: { description: sent.sellDescription ?? '', condition: sent.condition ?? '', ...(sent.size ? { size: sent.size } : {}), ...(sent.brand ? { brand: sent.brand } : {}) },
      });
      mercari.onChange?.();
      return go(mercari.afterList === 'confirmation' ? `/sell/confirmation/${id}/` : mercari.afterList === 'item' ? `/us/item/${id}/` : '/mypage/listings/active/');
    }
    // A form that forgets the condition once a price is typed.
    const fickle = mercari.listing === 'fickle' ? `<script>document.querySelector('[data-testid=Price]').addEventListener('change', () => { for (const c of document.querySelectorAll('[name=condition]')) c.checked = false; });</script>` : '';
    // An account Mercari wants a card from: the form stays, under a window.
    const card = mercari.listing === 'card' ? `<div role="dialog" data-testid="DialogWrapper" id="card" hidden style="position:fixed;top:40px;left:40px;background:#fff">You're almost done <button type="button">Instant Pay</button><button type="button" data-testid="AddCardButton">Add credit / debit card</button></div><script>document.getElementById('sell').addEventListener('submit', (e) => { if (!e.defaultPrevented) { e.preventDefault(); document.getElementById('card').hidden = false; } });</script>` : '';
    // Something new that Mercari wants, in a window nobody has seen before.
    const unknown = mercari.listing === 'window' ? `<div role="dialog" id="new" hidden style="position:fixed;top:40px;left:40px;background:#fff">Please confirm your address before listing. <button type="button">Confirm</button></div><script>document.getElementById('sell').addEventListener('submit', (e) => { if (!e.defaultPrevented) { e.preventDefault(); document.getElementById('new').hidden = false; } });</script>` : '';
    if (url.pathname === '/sell/') return page('List an item | Mercari', `${HEADER}${warning}${SELL_FORM}${fickle}${card}${unknown}`);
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
    listed: [],
    afterList: 'confirmation',
    listing: 'works',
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
