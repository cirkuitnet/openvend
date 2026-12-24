import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { FetchMock, type MockRequest, type TestDb, createTestDb, json, testApp, testServices } from './helpers.js';

const HOME_AI = 'http://192.168.1.60:11434';
const EMPTY = { title: null, description: null, brand: null, size: null, condition: null, category: null, tags: [], check: [] };

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let net: FetchMock;
let admin: string;
let user: string;

beforeAll(async () => {
  t = await createTestDb();
  const password_hash = await hashPassword('correct horse battery');
  await t.db
    .insertInto('app_user')
    .values([
      { email: 'sam@example.com', name: 'Sam', password_hash, is_admin: true },
      { email: 'robin@example.com', name: 'Robin', password_hash },
    ])
    .execute();
});
afterAll(async () => {
  await app?.close();
  await t.drop();
});
beforeEach(async () => {
  await app?.close();
  await t.db.deleteFrom('ai_settings').execute();
  net = new FetchMock();
  s = await testServices(t.db, net.fetch);
  ({ app } = await testApp(s));
  const login = async (email: string) =>
    (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'correct horse battery' } })).json().token;
  admin = await login('sam@example.com');
  user = await login('robin@example.com');
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, token = admin) =>
  app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });

/** A server like Ollama: answers under /v1, with whatever `reply` makes of the request. */
function homeServer(reply: (body: any) => unknown) {
  net
    .on((r) => r.url.origin === HOME_AI && r.url.pathname === '/v1/models', () => json({ object: 'list', data: [{ id: 'qwen4:35b', object: 'model' }] }))
    .on((r) => r.url.origin === HOME_AI && r.url.pathname === '/v1/chat/completions', (r) => {
      const out = reply(JSON.parse(r.body));
      if (out instanceof Response) return out;
      const content = typeof out === 'string' ? out : JSON.stringify(out);
      return json({ id: 'x', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
    });
}
const chats = () => net.calls.filter((c) => c.url.pathname.endsWith('/chat/completions')).map((c) => JSON.parse(c.body));
const useHome = (changes: object = {}) => call('PUT', '/ai/settings', { provider: 'custom', baseUrl: `${HOME_AI}/v1`, model: 'qwen4:35b', ...changes });

async function draft(parts: { photo?: Buffer; type?: string; photoId?: string; note?: string }[], token = user) {
  const form = new FormData();
  for (const [i, p] of parts.entries()) {
    const name = `photo${i + 1}`;
    if (p.photo) form.append(name, new Blob([new Uint8Array(p.photo)], { type: p.type ?? 'image/jpeg' }), 'a.jpg');
    if (p.photoId) form.append(name, p.photoId);
    if (p.note) form.append('note', p.note);
  }
  const req = new Request('http://x/', { method: 'POST', body: form });
  return app.inject({
    method: 'POST',
    url: '/api/ai/draft',
    headers: { authorization: `Bearer ${token}`, 'content-type': req.headers.get('content-type')! },
    payload: Buffer.from(await req.arrayBuffer()),
  });
}

const photo = (width = 3000, height = 2000) =>
  sharp({ create: { width, height, channels: 3, background: '#336699' } })
    .withExif({ IFD0: { Model: 'Phone' }, IFD3: { GPSLatitude: '40/1 0/1 0/1' } })
    .jpeg()
    .toBuffer();

describe('off by default', () => {
  it('offers nothing and calls nobody', async () => {
    expect((await call('GET', '/ai', undefined, user)).json()).toEqual({ draft: false, autoDraft: false, search: false, adapt: false });
    expect((await call('GET', '/ai/settings')).json()).toEqual({});
    expect((await draft([{ photo: await photo() }])).json().message).toMatch(/AI features are off/);
    expect((await call('POST', '/ai/search', { text: 'blue dress' }, user)).statusCode).toBe(424);
    expect(net.calls).toHaveLength(0);
  });

  it('only lets admins connect a model', async () => {
    expect((await call('GET', '/ai/settings', undefined, user)).statusCode).toBe(403);
    expect((await call('POST', '/ai/models', { provider: 'custom', baseUrl: HOME_AI }, user)).statusCode).toBe(403);
    expect((await call('PUT', '/ai/settings', { provider: 'custom', baseUrl: HOME_AI, model: 'x' }, user)).statusCode).toBe(403);
    expect((await call('POST', '/ai/check', undefined, user)).statusCode).toBe(403);
    expect((await call('DELETE', '/ai/settings', undefined, user)).statusCode).toBe(403);
    expect(net.calls).toHaveLength(0);
  });
});

describe('connecting', () => {
  it('finds the API behind an address without /v1, no key needed', async () => {
    homeServer(() => '');
    const res = await call('POST', '/ai/models', { provider: 'custom', baseUrl: `${HOME_AI}/` });
    expect(res.json()).toEqual({ baseUrl: `${HOME_AI}/v1`, models: [{ id: 'qwen4:35b', name: 'qwen4:35b' }] });
  });

  it('says what is wrong with an address or a key', async () => {
    net.on(() => true, () => { throw new TypeError('fetch failed'); });
    const none = await call('POST', '/ai/models', { provider: 'custom', baseUrl: HOME_AI });
    expect(none.statusCode).toBe(424);
    expect(none.json().message).toContain(`reach an AI server at ${HOME_AI}`);

    net.on(() => true, () => json({ error: { message: 'bad key sk-secret' } }, 401));
    const key = await call('POST', '/ai/models', { provider: 'openai', apiKey: 'sk-secret' });
    expect(key.json().message).toBe('OpenAI didn’t accept the API key.');
    expect((await call('POST', '/ai/models', { provider: 'claude' })).json().message).toBe('Enter the API key');
    expect((await call('POST', '/ai/models', { provider: 'custom' })).statusCode).toBe(400);
  });

  it('lists only models that chat, the suggested one first', async () => {
    net.on((r) => r.url.href.startsWith('https://api.openai.com/v1/models'), () =>
      json({ object: 'list', data: ['gpt-6-luna', 'text-embedding-3-small', 'gpt-realtime-2', 'gpt-6.2-sol'].map((id) => ({ id, object: 'model' })) }),
    );
    const res = await call('POST', '/ai/models', { provider: 'openai', apiKey: 'sk-1' });
    expect(res.json().models.map((m: { id: string }) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6-luna']);
  });

  it('keeps the key sealed, and never sends it to another address or provider', async () => {
    homeServer(() => '');
    const saved = await useHome({ apiKey: 'home-key' });
    expect(saved.json()).toMatchObject({ provider: 'custom', hasKey: true, readsPhotos: null, autoDraft: true, smartSearch: true });
    expect(saved.body).not.toContain('home-key');
    expect((await s.ai.settings())!.api_key!.toString('latin1')).not.toContain('home-key');

    await call('POST', '/ai/models', { provider: 'custom', baseUrl: `${HOME_AI}/v1` });
    expect(net.calls.at(-1)!.headers.get('authorization')).toBe('Bearer home-key');
    await call('POST', '/ai/models', { provider: 'custom', baseUrl: 'http://192.168.1.99/v1' });
    expect(net.calls.at(-1)!.headers.get('authorization')).not.toContain('home-key');
    expect((await call('PUT', '/ai/settings', { provider: 'openai', model: 'gpt-6.2-sol' })).json().message).toBe('Enter the API key');

    // Changing a switch keeps it.
    expect((await useHome({ autoDraft: false })).json()).toMatchObject({ hasKey: true, autoDraft: false });
    await call('DELETE', '/ai/settings');
    expect(await s.ai.settings()).toBeNull();
  });

  it('sends extra headers to a server behind a proxy, and keeps their values to itself', async () => {
    homeServer(() => ({ colour: 'Red' }));
    const headers = [{ name: 'CF-Access-Client-Id', value: 'id-1' }, { name: 'CF-Access-Client-Secret', value: 'hush' }];
    await call('POST', '/ai/models', { provider: 'custom', baseUrl: HOME_AI, headers });
    expect(net.calls.at(-1)!.headers.get('cf-access-client-secret')).toBe('hush');
    const saved = await useHome({ headers });
    expect(saved.json().headers).toEqual(['CF-Access-Client-Id', 'CF-Access-Client-Secret']);
    expect((await call('GET', '/ai/settings')).body).not.toContain('hush');
    expect((await s.ai.settings())!.headers!.toString('latin1')).not.toContain('hush');

    // Changing a switch keeps them, and they go along with every question.
    await useHome({ autoDraft: false });
    await call('POST', '/ai/check');
    expect(net.calls.at(-1)!.headers.get('cf-access-client-id')).toBe('id-1');
    // But never to another address.
    await call('POST', '/ai/models', { provider: 'custom', baseUrl: 'http://192.168.1.99/v1' });
    expect(net.calls.at(-1)!.headers.get('cf-access-client-secret')).toBeNull();
    expect((await call('POST', '/ai/models', { provider: 'custom', baseUrl: 'http://192.168.1.99/v1', headers: [{ name: 'CF-Access-Client-Id' }] })).json().message)
      .toBe('Enter a value for CF-Access-Client-Id');

    // One stays as it is, the other goes. A header can also take the place of the key.
    const changed = await useHome({ headers: [{ name: 'CF-Access-Client-Id' }, { name: 'Authorization', value: 'Basic abc' }] });
    expect(changed.json().headers).toEqual(['CF-Access-Client-Id', 'Authorization']);
    await call('POST', '/ai/check');
    expect(net.calls.at(-1)!.headers.get('cf-access-client-id')).toBe('id-1');
    expect(net.calls.at(-1)!.headers.get('cf-access-client-secret')).toBeNull();
    expect(net.calls.at(-1)!.headers.get('authorization')).toBe('Basic abc');
    expect((await useHome({ headers: [] })).json().headers).toEqual([]);

    for (const bad of [{ name: 'Two words', value: 'x' }, { name: 'Host', value: 'x' }, { name: 'X-A', value: 'a\r\nX-B: c' }]) {
      expect((await useHome({ headers: [bad] })).statusCode).toBe(400);
    }
  });

  it('does not follow a proxy to its sign-in page', async () => {
    net.on(() => true, () => new Response(null, { status: 302, headers: { location: 'https://login.example.com/' } }));
    const res = await call('POST', '/ai/models', { provider: 'custom', baseUrl: HOME_AI, headers: [{ name: 'X-Pass', value: 'no' }] });
    expect(res.statusCode).toBe(424);
    expect(res.json().message).toMatch(/sends OpenVend on to another address/);
    expect(net.calls.every((c) => c.url.origin === HOME_AI)).toBe(true);
  });

  it('says so at once when nobody is there, without asking the question', async () => {
    await useHome();
    net.on(() => true, () => { throw new TypeError('fetch failed'); });
    const res = await call('POST', '/ai/search', { text: 'blue dress' }, user);
    expect(res.statusCode).toBe(424);
    expect(res.json().message).toMatch(/^Couldn’t reach an AI server at .*VPN/);
    expect(net.calls.map((c) => c.url.pathname)).toEqual(['/v1/models']);
  });

  it('finds out whether the model sees photos', async () => {
    await useHome();
    homeServer(() => ({ colour: 'Red' }));
    expect((await call('POST', '/ai/check')).json()).toEqual({ readsPhotos: true });
    expect(chats()[0].messages[1].content[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);

    homeServer((b) => (JSON.stringify(b).includes('image_url') ? json({ error: 'image input is not supported' }, 400) : { colour: 'blue' }));
    expect((await call('POST', '/ai/check')).json()).toEqual({ readsPhotos: false });
    expect((await call('GET', '/ai')).json()).toEqual({ draft: false, autoDraft: false, search: true, adapt: true });

    homeServer(() => json({ error: { message: 'model "qwen4:35b" not found' } }, 404));
    const broken = await call('POST', '/ai/check');
    expect(broken.statusCode).toBe(424);
    expect(broken.json().message).toContain('model "qwen4:35b" not found');
  });
});

describe('listing drafts', () => {
  it('sends small photos without their location, and returns suggestions', async () => {
    await useHome();
    homeServer(() => ({
      ...EMPTY,
      title: 'Pendleton  Wool Throw Blanket Red Plaid Tartan Fringe 50x60 Made in USA Vintage Lodge Cabin Decor',
      description: 'A red plaid throw.\n\nSmall pull near one corner.',
      brand: ' Pendleton ',
      size: 'null',
      tags: ['Wool', 'wool', 'blanket'],
      check: ['How big is it?'],
    }));
    const res = await draft([{ photo: await photo() }, { note: 'from a cabin sale' }]);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.title.length).toBeLessThanOrEqual(80);
    expect(d.title).toMatch(/^Pendleton Wool Throw .*\w$/);
    expect(d).toMatchObject({ brand: 'Pendleton', size: null, category: null, tags: ['wool', 'blanket'] });
    expect(d.check).toEqual(['Is the brand really Pendleton? Compare it with the label.', 'How big is it?']);

    const [system, message] = chats()[0].messages;
    expect(system.content).toContain('JSON Schema');
    expect(message.content.at(-1).text).toContain('from a cabin sale');
    const sent = await sharp(Buffer.from(message.content[0].image_url.url.split(',')[1], 'base64')).metadata();
    expect(sent).toMatchObject({ format: 'jpeg', width: 1280, height: 853 });
    expect(sent.exif).toBeUndefined();
  });

  it('uses photos that are already saved, in order, and the tags in use', async () => {
    await useHome();
    homeServer(() => EMPTY);
    const item = (await call('POST', '/items', { title: 'Lamp', tags: ['shelf 3'] })).json();
    const saved = await t.db.insertInto('photo').values({ item_id: item.id }).returning('id').executeTakeFirstOrThrow();
    await s.photos.write(item.id, saved.id, await photo(400, 300), 'image/jpeg');
    const extra = { photo: await photo(40, 30) };
    await draft([{ photoId: saved.id }, extra, extra, extra]);
    const content = chats()[0].messages[1].content;
    expect(content.filter((c: { type: string }) => c.type === 'image_url')).toHaveLength(4);
    expect(content.at(-1).text).toContain('shelf 3');
    expect((await sharp(Buffer.from(content[0].image_url.url.split(',')[1], 'base64')).metadata()).width).toBe(400);
    expect((await draft([{ photoId: item.id }])).statusCode).toBe(404);
    expect((await draft([extra, extra, extra, extra, extra])).statusCode).toBe(400);
  });

  it('copes with servers that know less than OpenAI', async () => {
    await useHome();
    homeServer((b) =>
      b.response_format || b.reasoning_effort
        ? json({ error: { message: 'unknown field' } }, 400)
        : '<think>{"title": "no"}</think>Here you go:\n```json\n{"title": "Brass Lamp"}\n```',
    );
    expect((await draft([{ photo: await photo() }])).json()).toEqual({ ...EMPTY, title: 'Brass Lamp' });
    expect(chats()).toHaveLength(3);

    homeServer(() => 'I see a lamp.');
    const res = await draft([{ photo: await photo() }]);
    expect(res.statusCode).toBe(424);
    expect(res.json().message).toMatch(/can’t use/);
  });

  it('says so when there is no usable photo', async () => {
    await useHome();
    expect((await draft([{ note: 'x' }])).statusCode).toBe(400);
    expect((await draft([{ photo: Buffer.from('not a photo') }])).json().message).toMatch(/Save it as a JPEG/);
  });

  it('works with Claude', async () => {
    net.on((r) => r.url.href === 'https://api.anthropic.com/v1/messages', () =>
      json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: JSON.stringify({ ...EMPTY, title: 'Brass Lamp' }) }] }),
    );
    await call('PUT', '/ai/settings', { provider: 'claude', apiKey: 'k', model: 'claude-opus-5-6' });
    expect((await draft([{ photo: await photo() }])).json().title).toBe('Brass Lamp');
    const sent = net.calls.at(-1) as MockRequest;
    expect(sent.headers.get('authorization')).toBe('Bearer k');
    const body = JSON.parse(sent.body);
    expect(body.messages[0].content[0].source).toMatchObject({ type: 'base64', media_type: 'image/jpeg' });
    expect(body.output_config.format.type).toBe('json_schema');

    net.on(() => true, () => json({ id: 'm', type: 'message', role: 'assistant', stop_reason: 'refusal', usage: {}, content: [] }));
    expect((await draft([{ photo: await photo() }])).json().message).toBe('The AI declined to answer this one.');
  });

  it('works with OpenAI', async () => {
    net.on((r) => r.url.href === 'https://api.openai.com/v1/chat/completions', () =>
      json({ id: 'x', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ ...EMPTY, title: 'Brass Lamp' }) } }] }),
    );
    await call('PUT', '/ai/settings', { provider: 'openai', apiKey: 'k', model: 'gpt-6.2-sol' });
    expect((await draft([{ photo: await photo() }])).json().title).toBe('Brass Lamp');
    const body = chats()[0];
    expect(body.response_format.json_schema.schema).toMatchObject({ additionalProperties: false, required: expect.arrayContaining(['title', 'check']) });
    expect(body).not.toHaveProperty('reasoning_effort');
  });
});

describe('text for each marketplace', () => {
  const item = { title: 'Wool coat', description: 'Warm. Small hole in the left cuff.', size: 'M', marketplaces: ['ebay', 'facebook'] };

  it('asks once, with the rules of each, and keeps to the title limits', async () => {
    await useHome();
    homeServer(() => ({
      texts: [
        { marketplace: 'eBay', title: `Wool Coat Womens Medium ${'Warm Winter '.repeat(8)}`, description: ' Long. ' },
        { marketplace: 'facebook', title: 'Wool coat, size M', description: 'Short.' },
        { marketplace: 'etsy', title: 'Not asked for', description: '' },
      ],
    }));
    const res = await call('POST', '/ai/adapt', { ...item, marketplaces: [...item.marketplaces, 'nowhere'] }, user);
    const { texts } = res.json();
    expect(texts.map((x: { marketplace: string }) => x.marketplace)).toEqual(['ebay', 'facebook']);
    expect(texts[0].title.length).toBeLessThanOrEqual(80);
    expect(texts[0]).toMatchObject({ description: 'Long.' });
    expect(chats()).toHaveLength(1);
    const [system, question] = chats()[0].messages;
    expect(system.content).toMatch(/ebay \(eBay\)\. Title of at most 80/);
    expect(system.content).toMatch(/facebook \(Facebook Marketplace\)\. Title of at most 99/);
    expect(JSON.stringify(question.content)).toContain('left cuff');
  });

  it('is offered as soon as a model is connected, one that sees no photos too', async () => {
    expect((await call('GET', '/ai', undefined, user)).json().adapt).toBe(false);
    expect((await call('POST', '/ai/adapt', item, user)).statusCode).toBe(424);
    await useHome();
    await t.db.updateTable('ai_settings').set({ reads_photos: false }).execute();
    expect((await call('GET', '/ai', undefined, user)).json()).toMatchObject({ draft: false, adapt: true });
  });
});

describe('plain-language search', () => {
  it('turns a sentence into filters, and drops what does not exist', async () => {
    await useHome();
    homeServer(() => ({ words: 'blue|navy dress', status: 'active', maxPrice: 30, marketplace: 'eBay', minDays: 60, tag: 'made up', sort: 'price_low' }));
    const res = await call('POST', '/ai/search', { text: 'blue dresses under $30 on ebay for 2 months, cheapest first' }, user);
    expect(res.json()).toEqual({ q: 'blue|navy dress', status: 'active', maxPriceCents: 3000, marketplace: 'ebay', minDays: 60, sort: 'price_low' });
    // No items leave the server for this.
    expect(JSON.stringify(chats()[0].messages)).not.toContain('Lamp');
  });
});
