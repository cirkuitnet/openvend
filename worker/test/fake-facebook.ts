import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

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
  /** Called for each further page. A string replaces the answer; a number is a status. */
  onMore: ((offset: number) => string | number | undefined) | null;
  /** What the "Mark as sold" button does, given the listing's id. By default it does that. */
  onSold: ((id: string) => void) | null;
  /** Ids whose button was clicked, and the answers given to the question that follows. */
  clicked: string[];
  answers: string[];
  /** Where "Your listings" sends you instead. */
  sellingPage: string | null;
  /** Listing pages by id: the data in them, or a path to go to instead. */
  details: Record<string, Record<string, unknown> | string>;
  /** Ids of the listing pages that were opened. */
  opened: string[];
  /** Further pages asked for, by offset. */
  asked: number[];
  close(): Promise<void>;
}

const html = (body: string) =>
  `<!doctype html><meta charset="utf-8"><title>Stand-in</title>
  <style>body{font:16px sans-serif;margin:0;padding:40px;background:#f0f2f5;overflow-anchor:none}form{background:#fff;padding:24px;max-width:340px;display:grid;gap:12px;border-radius:8px}
  input,button{font:inherit;padding:12px}</style>${body}`;

/** Stands in for Facebook: password, then a code, then "Your listings" with its data in JSON. */
export async function fakeFacebook(port = 0): Promise<FakeFacebook> {
  const fb: Omit<FakeFacebook, 'origin' | 'close'> = { posted: [], listings: [], emptyText: true, user: '1000123', pageSize: 20, onMore: null, onSold: null, clicked: [], answers: [], sellingPage: null, details: {}, opened: [], asked: [] };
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
         <input name="pass" type="password" placeholder="Password"><button>Log in</button></form>`,
      );
    }
    if (url.pathname === '/api/graphql/' && url.searchParams.has('sold')) {
      const id = url.searchParams.get('sold')!;
      fb.clicked.push(id);
      if (fb.onSold) fb.onSold(id);
      else fb.listings.find((l) => l.id === id)!.is_sold = true;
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
      return res.end(instead ?? JSON.stringify({ data: { nodes: fb.listings.slice(from, from + fb.pageSize) } }));
    }
    const item = /^\/marketplace\/item\/(\d+)\/$/.exec(url.pathname)?.[1];
    if (item) {
      fb.opened.push(item);
      const d = fb.details[item];
      if (typeof d === 'string') return go(d);
      if (!d) return page("<h1>This listing isn't available anymore</h1>");
      // The photos come later than the rest, and other people's listings with them.
      const { listing_photos, ...rest } = d;
      const other = { id: '999', redacted_description: { text: 'Someone else’s' }, listing_photos: [{ image: { uri: 'https://photos.example/other.jpg' } }] };
      const late = JSON.stringify({ data: { target: { id: item, listing_photos }, related: [other] } });
      return page(
        `<h1>Listing</h1><p>${(rest.redacted_description as { text?: string } | undefined)?.text ?? ''}</p><button>Mark as sold</button>
         <script type="application/json">${JSON.stringify({ data: { target: { id: item, ...rest }, related: [other] } })}</script>
         <script>fetch('/api/graphql/?data=' + encodeURIComponent(${JSON.stringify(late)}), { method: 'POST' })</script><div style="height:1500px"></div>`,
      );
    }
    if (url.pathname === '/marketplace/you/selling' && fb.sellingPage) return go(fb.sellingPage);
    if (url.pathname === '/marketplace/you/selling' || url.pathname === fb.sellingPage) {
      return page(
        `<h1>Your listings</h1><script type="application/json">${JSON.stringify({ data: { nodes: fb.listings.slice(0, fb.pageSize) } })}</script>
         <main></main><script>
           const main = document.querySelector('main');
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
           };
           const card = (l) => {
             const div = document.createElement('div');
             div.style.height = '120px';
             div.append(l.marketplace_listing_title);
             if (!l.is_sold) {
               const b = document.createElement('button');
               b.textContent = 'Mark as sold';
               b.setAttribute('aria-label', 'Mark as sold ' + l.marketplace_listing_title);
               b.onclick = async () => { await post({ sold: l.id }); ask(); };
               div.append(b);
             }
             main.append(div);
           };
           let shown = Math.min(${fb.pageSize}, ${fb.listings.length}), busy = false;
           JSON.parse(document.querySelector('script[type="application/json"]').textContent).data.nodes.forEach(card);
           addEventListener('scroll', async () => {
             if (busy || shown >= ${fb.listings.length} || scrollY + innerHeight < document.body.scrollHeight - 1200) return;
             busy = true;
             const r = await fetch('/api/graphql/?from=' + shown, { method: 'POST' });
             const nodes = r.ok ? (await r.json()).data?.nodes ?? [] : [];
             nodes.forEach(card);
             shown += nodes.length;
             busy = false;
           });
         </script>
         ${fb.emptyText && !fb.listings.length ? '<p>When you start selling, your listings will appear here.</p>' : ''}<div style="height:1500px"></div>`,
      );
    }
    return page('<h1>Home</h1>');
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return Object.assign(fb, {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  });
}
