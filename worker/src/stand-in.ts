import { type Server, createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { Config } from './config.js';
import { errorText, log } from './log.js';

/**
 * A stand-in for Facebook, for the tests and for dev mode: just enough of its pages for the worker to
 * sign in, read listings, put one up, renew one and mark one sold. Nothing here talks to the real one.
 */
export interface FakeFacebook {
  origin: string;
  /** What arrived in the login forms. */
  posted: Record<string, string>[];
  listings: Record<string, unknown>[];
  /** Show the empty-list text when there are no listings. */
  emptyText: boolean;
  user: string;
  /** Listings per page: the first come with the page, the rest on scrolling down. */
  pageSize: number;
  /** The list scrolls in a part of the page, not the page itself. */
  scrollsInside: boolean;
  /** Say with each page whether there are more. */
  saysMore: boolean;
  /** What the dashboard says is up, if not the truth (up to 100). Null: it doesn't say. */
  active: number | null | undefined;
  /** Listings that aren't up any more, shown next to the others, with more to come. */
  inactive: Record<string, unknown>[];
  /** This filter's list says that there are more, and never loads them. */
  stuck: string | null;
  /** Take notice of the filter on "Your listings". */
  filters: boolean;
  /** Called for each further page. A string replaces the answer; a number is a status. */
  onMore: ((offset: number) => string | number | undefined) | null;
  /** What the "Mark as sold" button does, given the listing's id. By default it does that. */
  onSold: ((id: string) => void) | null;
  /** Ids whose button was clicked, and the answers given to the question that follows. */
  clicked: string[];
  answers: string[];
  /** What "Renew" does, given the listing's id. By default it works. False: it says it didn't. */
  onRenew: ((id: string) => boolean) | null;
  /** Ids whose "Renew" was clicked, and those whose "Delete & Relist" was. */
  renewed: string[];
  relisted: string[];
  /** Where "Your listings" sends you instead. */
  sellingPage: string | null;
  /** Listing pages by id: the data in them, or a path to go to instead. */
  details: Record<string, Record<string, unknown> | string>;
  /** Whether those pages have the button to mark the listing sold, or available again. */
  itemButton: boolean;
  /** Whether they have the button to renew the listing, once it can be renewed. */
  renewButton: boolean;
  /** How long its buttons take to appear. */
  buttonAfterMs: number;
  /** Ids of the listing pages that were opened. */
  opened: string[];
  /** The form for a new listing. */
  form: {
    /** Where the form sends you instead. */
    goTo: string | null;
    /** Pages between the first and "Publish". */
    pages: number;
    categories: string[];
    /** What publishing does with what was filled in. By default it adds a listing to the top. */
    onPublish: ((sent: Record<string, unknown>) => void) | null;
  };
  /** What was published. */
  published: Record<string, unknown>[];
  /** Further pages asked for, by offset. */
  asked: number[];
  /** Dev mode: called when the listings or their pages changed, and to begin again. */
  onChange: (() => void) | null;
  onReset: (() => void) | null;
  close(): Promise<void>;
}

/** For a page's script: the question that follows "Mark as sold". */
const ASK_WHERE_IT_SOLD = `
const post = (q) => fetch('/api/graphql/?' + new URLSearchParams(q), { method: 'POST' });
const ask = () => {
  const d = document.createElement('div');
  d.setAttribute('role', 'dialog');
  d.style = 'position:fixed;top:100px;left:100px;background:#fff;padding:40px';
  d.innerHTML = '<p>Did you sell this item?</p><label><input type="radio" name="a" value="here">Yes, sold on Facebook</label>' +
    '<label><input type="radio" name="a" value="elsewhere">Yes, sold elsewhere</label><button type="button">Next</button>';
  document.body.append(d);
  d.querySelector('button').onclick = () => {
    post({ answer: d.querySelector('input:checked').value });
    d.innerHTML = '<button type="button">Done</button>';
    d.querySelector('button').onclick = () => d.remove();
  };
};`;

const html = (body: string) =>
  `<!doctype html><meta charset="utf-8"><title>Stand-in</title>
  <style>body{font:16px sans-serif;margin:0;padding:40px;background:#f0f2f5;overflow-anchor:none}form{background:#fff;padding:24px;max-width:340px;display:grid;gap:12px;border-radius:8px}
  input,button{font:inherit;padding:12px}</style>${body}`;

export const newForm = (): FakeFacebook['form'] => ({ goTo: null, pages: 2, categories: ["Women's clothing & shoes", 'Furniture', 'Miscellaneous'], onPublish: null });

/** Built like the real form, and a little worse: fields that show up late, and dropdowns that aren't selects. */
const formPage = (form: FakeFacebook['form']) => `
  <h1>Item for sale</h1><style>label{display:block;margin:12px 0}[hidden]{display:none!important}[role=option],[role=combobox],[role=button]{cursor:pointer;padding:8px}</style>
  <p>Photos · <span id="count">0</span> / 10</p>
  <input type="file" accept="image/*,image/heif,image/heic" multiple hidden>
  <div id="fields"><label><span>Title</span><input id="title"></label></div>
  <div id="rest" hidden>
    <label><span>Price</span><input id="price"></label>
    <label role="combobox" aria-expanded="false" id="category" tabindex="0"><span>Category</span> <b></b></label>
    <label role="combobox" aria-expanded="false" id="condition" tabindex="0"><span>Condition</span> <b></b></label>
    <div role="button" tabindex="0" id="more">More details <small>Attract more interest</small></div>
    <label id="about" hidden><span>Description</span><textarea></textarea></label>
  </div>
  <div role="listbox" hidden></div>
  <div role="button" tabindex="0" id="go" aria-label="Next" aria-disabled="true">Next</div>
  <script>
    const form = ${JSON.stringify(form)}, $ = (q) => document.querySelector(q);
    const sent = { photos: [] };
    let step = 0;
    addEventListener('beforeunload', (e) => { if (!sent.done && $('#title').value) e.preventDefault(); });
    const refresh = () => {
      $('#rest').hidden = !$('#title').value;
      const ok = $('#title').value && $('#price').value && sent.category && sent.condition && +$('#count').textContent === sent.photos.length;
      $('#go').setAttribute('aria-disabled', String(!ok));
    };
    $('#title').oninput = refresh;
    $('#price').oninput = () => {
      const digits = $('#price').value.replace(/\\D/g, '');
      $('#price').value = digits && '$' + Number(digits).toLocaleString('en-US');
      refresh();
    };
    $('[type=file]').onchange = async (e) => {
      for (const f of e.target.files) sent.photos.push({ name: f.name, size: f.size, head: [...new Uint8Array(await f.slice(0, 2).arrayBuffer())] });
      setTimeout(() => { $('#count').textContent = sent.photos.length; refresh(); }, 300);
    };
    const choices = { category: form.categories, condition: ['New', 'Used - Like New', 'Used - Good', 'Used - Fair'] };
    for (const name in choices) $('#' + name).onclick = () => setTimeout(() => {
      const list = $('[role=listbox]');
      list.hidden = false;
      list.replaceChildren(...choices[name].map((c) => {
        const o = document.createElement('div');
        o.setAttribute('role', name === 'category' ? 'button' : 'option');
        o.tabIndex = 0;
        o.innerHTML = '<div><span></span></div>' + (name === 'category' && c !== 'Furniture' ? '<div><i>Shipping available</i></div>' : '');
        o.querySelector('span').textContent = c;
        o.onclick = () => { sent[name] = c; $('#' + name + ' b').textContent = c; list.hidden = true; refresh(); };
        return o;
      }));
    }, 100);
    $('#more').onclick = () => { $('#about').hidden = !$('#about').hidden; };
    $('#go').onclick = async () => {
      if ($('#go').getAttribute('aria-disabled') === 'true') return;
      if (++step <= form.pages) {
        $('#rest').hidden = $('#fields').hidden = true;
        const last = step === form.pages;
        $('#go').textContent = last ? 'Publish' : 'Next';
        $('#go').setAttribute('aria-label', last ? 'Publish' : 'Next');
        return;
      }
      sent.title = $('#title').value; sent.price = $('#price').value; sent.description = $('textarea').value; sent.done = true;
      await fetch('/api/graphql/?publish', { method: 'POST', body: JSON.stringify(sent) }).then((r) => r.text());
      setTimeout(() => { location = '/marketplace/you/selling'; }, 200);
    };
  </script>`;

export const renewal = (inDays: number, count = 0) => ({ bump_count: count, days_until_next_bump: inDays, max_bump_count: 5 });
const bumps = (l: Record<string, unknown>) => (l.marketplace_bump_info as { bump_count: number } | undefined)?.bump_count ?? 0;

/** The window with listings to renew, 20 at a time, and below them the ones that can only be posted again. */
const renewPage = (listings: Record<string, unknown>[]) => {
  const up = listings.filter((l) => !l.is_sold && (l.marketplace_bump_info as { days_until_next_bump: number } | undefined)?.days_until_next_bump === 0);
  const row = (l: Record<string, unknown>) => ({
    id: `9${String(l.id)}`,
    cso: { id: l.id },
    marketplace_listing_title: l.marketplace_listing_title,
    listing_price: l.listing_price ?? { formatted_amount: '$1' },
    primary_listing_photo: l.primary_listing_photo ?? { image: { uri: 'https://photos.example/1.jpg' } },
  });
  const renewable = up.filter((l) => bumps(l) < 5).slice(0, 20).map(row);
  const relistable = up.filter((l) => bumps(l) >= 5).map(row);
  const viewer = { marketplace_renew_eligible_listings: { nodes: renewable }, marketplace_active_relistable_listings: { nodes: relistable.map((r) => ({ canonical_listing: { ...r, id: r.cso.id } })) } };
  return `<h1>Seller dashboard</h1><script type="application/json">${JSON.stringify({ data: { viewer } }).replaceAll('<', '\\u003c')}</script>
  <div role="dialog" aria-label="Renew listings"><h2>Renew listings</h2><div id="body"></div></div>
  <script>
    const { viewer } = JSON.parse(document.querySelector('script[type="application/json"]').textContent).data;
    const body = document.querySelector('#body');
    const make = (tag, text, to) => { const e = document.createElement(tag); e.textContent = text; to.append(e); return e; };
    const row = (l, label, onclick) => {
      const div = make('div', '', body);
      make('span', l.marketplace_listing_title, make('div', '', div));
      make('div', l.listing_price.formatted_amount, div);
      const b = make('div', label, make('div', '', div));
      b.setAttribute('role', 'button');
      b.setAttribute('aria-label', label);
      b.tabIndex = 0;
      b.onclick = () => b.getAttribute('aria-disabled') || onclick(b);
    };
    const post = (q) => fetch('/api/graphql/?' + new URLSearchParams(q), { method: 'POST' }).then((r) => r.json());
    // Like the real one, it leaves out what has no price.
    const renewable = viewer.marketplace_renew_eligible_listings.nodes.filter((l) => l.listing_price.formatted_amount), relistable = viewer.marketplace_active_relistable_listings.nodes;
    setTimeout(() => {
      if (!renewable.length) return make('h2', 'You have no more listings eligible to be renewed.', body);
      make('h3', 'Renew listings', body);
      for (const l of renewable) row(l, 'Renew', async (b) => {
        const answer = await post({ renew: l.cso.id });
        if (answer.errors) {
          const d = make('div', '', document.body);
          d.setAttribute('role', 'dialog');
          d.style = 'position:fixed;inset:80px;background:#fff';
          make('h2', 'Problem Renewing Post', d);
          make('button', 'Close', d).onclick = () => d.remove();
          return;
        }
        b.textContent = 'Renewed';
        b.setAttribute('aria-label', 'Renewed');
        b.setAttribute('aria-disabled', 'true');
      });
      if (relistable.length) make('h3', 'Relist other items', body);
      for (const { canonical_listing: l } of relistable) row(l, 'Delete & Relist', () => post({ relist: l.id }));
      make('button', 'Done', body);
    }, 50);
  </script>`;
};

/** Stands in for Facebook: password, then a code, then "Your listings" with its data in JSON. */
export async function fakeFacebook(port = 0, host = '127.0.0.1'): Promise<FakeFacebook> {
  /** The listings a filter leaves. */
  const kept = (status: string | null) =>
    !status ? fb.listings
    : status === 'OUT_OF_STOCK' ? fb.listings.filter((l) => l.is_sold)
    : fb.listings.filter((l) => !l.is_sold && !l.is_draft && !!l.is_pending === (status === 'PENDING'));
  const part = (from: number, status: string | null) => {
    const all = kept(status);
    return { nodes: all.slice(from, from + fb.pageSize), ...(fb.saysMore ? { page_info: { has_next_page: from + fb.pageSize < all.length || (!!status && status === fb.stuck) } } : {}) };
  };
  const fb: Omit<FakeFacebook, 'origin' | 'close'> = { posted: [], listings: [], emptyText: true, user: '1000123', pageSize: 20, scrollsInside: false, saysMore: false, active: undefined, inactive: [], stuck: null, filters: true, onMore: null, onSold: null, onRenew: null, renewed: [], relisted: [], clicked: [], answers: [], sellingPage: null, details: {}, itemButton: true, renewButton: true, buttonAfterMs: 0, opened: [], published: [], form: newForm(), asked: [], onChange: null, onReset: null };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const signedIn = /xs=/.test(req.headers.cookie ?? '');
    let body = '';
    for await (const chunk of req) body += chunk;
    const go = (to: string, cookies: string[] = []) => res.writeHead(302, { location: to, 'set-cookie': cookies }).end();
    const page = (content: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(html(content));

    if (req.method === 'POST') fb.posted.push(Object.fromEntries(new URLSearchParams(body)));
    if (url.pathname === '/login/' && req.method === 'POST') return go('/two_step_verification/');
    if (url.pathname === '/two_step_verification/' && req.method === 'POST') {
      return go('/', [`c_user=${fb.user}; Path=/; Max-Age=86400`, 'xs=secret; Path=/; HttpOnly; Max-Age=86400']);
    }
    if (url.pathname === '/two_step_verification/') {
      return page('<h1>Enter your code</h1><form method="post"><input name="code" autofocus><button>Continue</button></form>');
    }
    if (!signedIn) {
      return page(
        `<h1>Stand-in login page</h1><form method="post" action="/login/"><input name="email" placeholder="Email" autofocus>
         <input name="pass" type="password" placeholder="Password"><button>Log in</button></form>
         <p>This is not Facebook. It is a stand-in for testing, and any email address, password and code will do. Don't type a real password.</p>`,
      );
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('publish')) {
      const sent = JSON.parse(body) as Record<string, unknown>;
      fb.published.push(sent);
      if (fb.form.onPublish) fb.form.onPublish(sent);
      else {
        const id = String(Math.max(7000, ...fb.listings.map((l) => Number(l.id))) + 1);
        fb.listings.unshift({ id, marketplace_listing_title: sent.title, is_sold: false, is_live: true, listing_price: { formatted_amount: sent.price }, marketplace_bump_info: renewal(7), primary_listing_photo: picture(Number(id)) });
        fb.details[id] = detailsOf(Number(id), String(sent.description), String(sent.condition));
        fb.onChange?.();
      }
      // The answer names the new listing, before any list does.
      return res.end(JSON.stringify({ data: { create: { listing: fb.form.onPublish ? null : fb.listings[0] } } }));
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('sold')) {
      const id = url.searchParams.get('sold')!;
      fb.clicked.push(id);
      if (fb.onSold) fb.onSold(id);
      else fb.listings.find((l) => l.id === id)!.is_sold = true;
      fb.onChange?.();
      return res.end('{}');
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('renew')) {
      const id = url.searchParams.get('renew')!;
      fb.renewed.push(id);
      if (fb.onRenew && !fb.onRenew(id)) return res.end(JSON.stringify({ data: { marketplace_bump_item: null }, errors: [{ message: 'no' }] }));
      const l = fb.listings.find((x) => x.id === id)!;
      l.marketplace_bump_info = renewal(7, bumps(l) + 1);
      fb.onChange?.();
      return res.end(JSON.stringify({ data: { marketplace_bump_item: { for_sale_item: { id, marketplace_bump_info: l.marketplace_bump_info } } } }));
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('relist')) {
      fb.relisted.push(url.searchParams.get('relist')!);
      return res.end('{}');
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('answer')) {
      fb.answers.push(url.searchParams.get('answer')!);
      return res.end('{}');
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('data')) return res.end(url.searchParams.get('data')!);
    if (url.pathname === '/api/graphql/') {
      const from = Number(url.searchParams.get('from'));
      fb.asked.push(from);
      const instead = fb.onMore?.(from);
      if (typeof instead === 'number') return res.writeHead(instead).end();
      return res.end(instead ?? JSON.stringify({ data: { listings: part(from, url.searchParams.get('status')) } }));
    }
    const item = /^\/marketplace\/item\/(\d+)\/$/.exec(url.pathname)?.[1];
    if (item) {
      fb.opened.push(item);
      const d = fb.details[item];
      if (typeof d === 'string') return go(d);
      if (!d && fb.listings.some((l) => l.id === item)) return page('<h1>Marketplace</h1>');
      if (!d) return page("<h1>This listing isn't available anymore</h1>");
      // The photos come later than the rest, and other people's listings with them.
      const { listing_photos, ...rest } = d;
      const other = { id: '999', redacted_description: { text: 'Someone else’s' }, listing_photos: [{ image: { uri: 'https://photos.example/other.jpg' } }] };
      const isSold = fb.listings.find((l) => l.id === item)?.is_sold;
      const button = fb.itemButton === false ? '' : isSold ? '<button>Mark as available</button>' : '<button id="sell">Mark as sold</button>';
      const mine = fb.listings.find((l) => l.id === item);
      const canRenew = fb.renewButton && !!mine && !mine.is_sold && (mine.marketplace_bump_info as { days_until_next_bump?: number } | undefined)?.days_until_next_bump === 0;
      const again = canRenew ? '<button id="renew">Renew listing</button><button id="relist">Relist this item</button>' : '';
      const late = JSON.stringify({ data: { target: { id: item, listing_photos }, related: [other] } });
      return page(
        `<h1>${String(rest.marketplace_listing_title ?? 'Listing')}</h1><p>${(rest.redacted_description as { text?: string } | undefined)?.text ?? ''}</p>${button}${again}
         <script>
           ${ASK_WHERE_IT_SOLD}
           const sell = document.getElementById('sell');
           if (sell && ${fb.buttonAfterMs}) {
             sell.hidden = true;
             setTimeout(() => (sell.hidden = false), ${fb.buttonAfterMs});
           }
           if (sell) sell.onclick = async () => { await post({ sold: '${item}' }); ask(); };
           const renew = document.getElementById('renew');
           if (renew) renew.onclick = async () => { await (await post({ renew: '${item}' })).text(); renew.remove(); };
           const relist = document.getElementById('relist');
           if (relist) relist.onclick = () => post({ relist: '${item}' });
         </script>
         <script type="application/json">${JSON.stringify({ data: { target: { id: item, ...rest }, related: [other] } })}</script>
         <script>fetch('/api/graphql/?data=' + encodeURIComponent(${JSON.stringify(late)}), { method: 'POST' })</script><div style="height:1500px"></div>`,
      );
    }
    if (url.pathname === '/marketplace/selling/renew_listings/') return page(renewPage(fb.listings));
    if (url.pathname === '/marketplace/create/item') return fb.form.goTo ? go(fb.form.goTo) : page(formPage(fb.form));
    if (url.pathname === '/marketplace/you/dashboard/') {
      const active = fb.active === undefined ? Math.min(100, fb.listings.filter((l) => !l.is_sold && !l.is_draft).length) : fb.active;
      const viewer = active === null ? {} : { activeAndPending: { count_up_to: active } };
      return page(`<h1>Overview</h1><script type="application/json">${JSON.stringify({ data: { viewer } })}</script>`);
    }
    if (url.pathname === '/marketplace/you/selling' && fb.sellingPage) return go(fb.sellingPage);
    if (url.pathname === '/marketplace/you/selling' || url.pathname === fb.sellingPage) {
      const status = fb.filters ? url.searchParams.get('status[0]') : null;
      const { length } = kept(status);
      const nothing = status ? "We didn't find anything" : 'When you start selling, your listings will appear here.';
      return page(
        `<h1>Your listings</h1><script type="application/json">${JSON.stringify({ data: { listings: part(0, status), ...(fb.inactive.length ? { inactive_listing_sets: { nodes: fb.inactive, page_info: { has_next_page: true } } } : {}) } })}</script>
         ${fb.scrollsInside ? '<style>body{height:100vh;box-sizing:border-box;overflow:hidden}main{position:fixed;inset:80px 0 0 360px;overflow-y:auto}</style>' : ''}<main></main><script>
           const main = document.querySelector('main');
           ${ASK_WHERE_IT_SOLD}
           const card = (l) => {
             const div = document.createElement('div');
             div.style.height = '120px';
             div.append(l.marketplace_listing_title);
             const photo = l.primary_listing_photo?.image?.uri;
             if (photo) {
               const img = document.createElement('img');
               img.style.height = '40px';
               img.src = photo;
               div.append(img);
             }
             if (!l.is_sold) {
               const b = document.createElement('button');
               b.textContent = 'Mark as sold';
               b.setAttribute('aria-label', 'Mark as sold ' + l.marketplace_listing_title);
               b.onclick = async () => { await post({ sold: l.id }); ask(); };
               div.append(b);
               if (l.marketplace_bump_info?.days_until_next_bump === 0) {
                 const r = document.createElement('button');
                 r.textContent = 'Renew listing';
                 r.setAttribute('aria-label', 'Renew listing ' + l.marketplace_listing_title);
                 r.onclick = async () => { await (await post({ renew: l.id })).text(); r.remove(); };
                 div.append(r);
               }
             }
             main.append(div);
           };
           let shown = Math.min(${fb.pageSize}, ${length}), busy = false;
           JSON.parse(document.querySelector('script[type="application/json"]').textContent).data.listings.nodes.forEach(card);
           const area = ${fb.scrollsInside} ? main : document.scrollingElement;
           (${fb.scrollsInside} ? main : window).addEventListener('scroll', async () => {
             if (busy || shown >= ${length} || area.scrollTop + area.clientHeight < area.scrollHeight - 1200) return;
             busy = true;
             const r = await fetch('/api/graphql/?from=' + shown + '${status ? `&status=${encodeURIComponent(status)}` : ''}', { method: 'POST' });
             const nodes = r.ok ? (await r.json()).data?.listings?.nodes ?? [] : [];
             nodes.forEach(card);
             shown += nodes.length;
             busy = false;
           });
         </script>
         ${fb.emptyText && !length ? `<p>${nothing}</p>` : ''}${fb.scrollsInside ? '' : '<div style="height:1500px"></div>'}`,
      );
    }
    if (url.pathname.startsWith('/photo/')) {
      const [, data] = picture(Number(url.pathname.slice(7))).image.uri.split(',');
      return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from(data!, 'base64'));
    }
    if (url.pathname === '/start-over' && req.method === 'POST' && fb.onReset) {
      fb.onReset();
      return go('/marketplace/you/selling');
    }
    return page(
      `<h1>Home</h1><p><a href="/marketplace/you/selling">Your listings</a></p>${fb.onReset ? '<form method="post" action="/start-over"><button>Start over with the first listings</button></form>' : ''}`,
    );
  });
  await new Promise<void>((r) => server.listen(port, host, r));
  return Object.assign(fb, {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  });
}

/** Striped, in colors and widths that depend on the listing, so no two look alike. */
function picture(seed: number): { image: { uri: string } } {
  const side = 480;
  const color = (n: number) => [60 + ((seed * 83 + n * 97) % 180), 60 + ((seed * 47 + n * 151) % 180), 60 + ((seed * 29 + n * 61) % 180)];
  const palette = Buffer.from([0, 1, 2, 3].flatMap(color));
  const rows = Buffer.alloc((side + 1) * side);
  const [across, down] = [40 + ((seed * 37) % 90), 40 + ((seed * 53) % 90)];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) rows[y * (side + 1) + x + 1] = (Math.floor(x / across) + 2 * Math.floor(y / down)) % 4;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 3, 0, 0, 0], 8);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('PLTE', palette),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  // Inside the address, because the server can't reach this stand-in.
  return { image: { uri: `data:image/png;base64,${png.toString('base64')}` } };
}

/** The photo of the server's sample blanket (server/src/dev/samples.ts), as another marketplace would have it: smaller. */
const BLANKET = {
  image: {
    uri:
      'data:image/png;base64,' +
      'iVBORw0KGgoAAAANSUhEUgAAASwAAAEsBAMAAACLU5NGAAAAJFBMVEW1QCzz47Pf5tofP0ZqQDm3STbVvK68WkfAalfGgnHZzsHa0MIbX92pAA' +
      'AACXBIWXMAAAsTAAALEwEAmpwYAAABU0lEQVR42u3dLY4CURCF0TLNj2QLiAkByRZmAa3QhGQ8FkdYAQ7PElghciyppJICzreCI/t1+t2OZcsC' +
      'CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLC+udWD+3MUoaToc8a32Osmb3NOsvCttlWeuxkjU8kqxVlHZJsva1rEmSda' +
      '1lzZOsYy1rmmSNtawhyYrisLCwsLCwsLCwsF5nLYrDwsLCwsLCwsLC8iyPhYWFhYWFhYWFhYX1329xSda2OCwsLCwsLCwsLCwsLCysz2U1Pex7' +
      'Y4OFhYWFhYWFhYWFFW5F+UoXCwsLCwsLCwvLrSgsLCwsLCwsLKwvZDWdYW06Wtt04ncfLQeRm85Hb3qObTedJq8dcn982uz90r8LsLCwsLCwsL' +
      'CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsDr0BDnsY1QV4Kw/AAAAAElFTkSuQmCC',
  },
};

export const detailsOf = (id: number, text: string, condition: string, cover = picture(id)) => ({
  redacted_description: { text },
  attribute_data: [{ attribute_name: 'Condition', label: condition }],
  listing_photos: [cover, picture(id + 500)],
});

/** The ones on the real form that OpenVend picks from (server/src/marketplaces/facebook/listing.ts). */
const CATEGORIES = [
  'Tools', 'Furniture', 'Household', 'Garden', 'Appliances', 'Video Games', 'Books, Movies & Music', 'Bags & Luggage',
  "Women's clothing & shoes", "Men's clothing & shoes", 'Jewelry & Accessories', 'Health & beauty', 'Pet Supplies',
  'Baby & kids', 'Toys & Games', 'Electronics & computers', 'Mobile phones', 'Bicycles', 'Arts & Crafts',
  'Sports & Outdoors', 'Auto parts', 'Musical Instruments', 'Antiques & Collectibles', 'Garage Sale', 'Miscellaneous',
];

function firstListings(): Pick<FakeFacebook, 'listings' | 'details'> {
  const first: [title: string, price: string, condition: string, sold?: boolean][] = [
    // One of the server's sample items, with the same photo, so an import asks about it.
    ['Pendleton wool blanket twin size', '$65', 'Used - Good'],
    ['Oak side table', '$40', 'Used - Good'],
    ['Kids bike, 16 inch', '$35', 'Used - Fair'],
    ['Set of 4 wine glasses', '$12', 'Used - Like New'],
    ['Garden hose reel', '$15', 'Used - Good', true],
    // Only a title like that of a sample item.
    ['Brass desk lamp, dented', '$20', 'Used - Fair'],
  ];
  const id = (i: number) => String(1001 + i);
  const cover = (i: number) => (i === 0 ? BLANKET : picture(1001 + i));
  return {
    listings: first.map(([title, price, , sold = false], i) => ({
      id: id(i),
      marketplace_listing_title: title,
      is_sold: sold,
      is_live: !sold,
      listing_price: { formatted_amount: price },
      primary_listing_photo: cover(i),
      // Two are old enough to renew.
      marketplace_bump_info: renewal(i === 1 || i === 2 ? 0 : 4),
    })),
    details: Object.fromEntries(first.map(([title, , condition], i) => [id(i), detailsOf(1001 + i, `${title}. A made-up listing for testing.`, condition, cover(i))])),
  };
}

/** For dev mode: open to people too, and it remembers its listings when the worker restarts. */
export async function startStandIn(config: Pick<Config, 'profileDir'> & { dev: NonNullable<Config['dev']> }): Promise<FakeFacebook> {
  const file = join(config.profileDir, 'stand-in.json');
  const saved = await readFile(file, 'utf8').then((text) => JSON.parse(text) as ReturnType<typeof firstListings>, () => null);
  const fb = await fakeFacebook(config.dev.port, '0.0.0.0');
  Object.assign(fb, saved ?? firstListings());
  fb.form.categories = CATEGORIES;
  let saving = Promise.resolve();
  fb.onChange = () => {
    const now = JSON.stringify({ listings: fb.listings, details: fb.details });
    saving = saving.then(() => writeFile(file, now)).catch((err: unknown) => log(`couldn't save the stand-in's listings: ${errorText(err)}`));
  };
  fb.onReset = () => {
    Object.assign(fb, firstListings());
    fb.onChange?.();
  };
  log(`dev mode: a stand-in for Facebook is at ${config.dev.url}`);
  return fb;
}
