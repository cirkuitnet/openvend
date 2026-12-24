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
  const fb: Omit<FakeFacebook, 'origin' | 'close'> = { posted: [], listings: [], emptyText: true, user: '1000123', pageSize: 20, onMore: null, asked: [] };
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
    if (url.pathname === '/api/graphql/') {
      const from = Number(url.searchParams.get('from'));
      fb.asked.push(from);
      const instead = fb.onMore?.(from);
      if (typeof instead === 'number') return res.writeHead(instead).end();
      return res.end(instead ?? JSON.stringify({ data: { nodes: fb.listings.slice(from, from + fb.pageSize) } }));
    }
    if (url.pathname === '/marketplace/you/selling') {
      return page(
        `<h1>Your listings</h1><script type="application/json">${JSON.stringify({ data: { nodes: fb.listings.slice(0, fb.pageSize) } })}</script>
         <main></main><script>
           const main = document.querySelector('main');
           const show = (n) => { for (let i = 0; i < n; i++) main.insertAdjacentHTML('beforeend', '<div style="height:120px">A listing</div>'); };
           let shown = Math.min(${fb.pageSize}, ${fb.listings.length}), busy = false;
           show(shown);
           addEventListener('scroll', async () => {
             if (busy || shown >= ${fb.listings.length} || scrollY + innerHeight < document.body.scrollHeight - 1200) return;
             busy = true;
             const r = await fetch('/api/graphql/?from=' + shown, { method: 'POST' });
             const nodes = r.ok ? (await r.json()).data?.nodes ?? [] : [];
             show(nodes.length);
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
