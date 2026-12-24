import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { photoForModel } from '../ai/photo.js';
import { DRAFT_PHOTOS } from '../ai/service.js';
import type { Services } from '../app.js';
import type { AiSettings } from '../db/schema.js';
import { HttpError, requireAdmin, requireUser } from '../http/auth.js';
import { ItemStatusDto, Ok } from '../http/dto.js';
import { ItemFilter, ItemSort } from '../inventory/search.js';
import { NotFoundError } from '../inventory/service.js';

const PHOTO_FIELD = new RegExp(`^photo[1-${DRAFT_PHOTOS}]$`);

const Provider = z.enum(['openai', 'claude', 'custom']).meta({ id: 'AiProvider' });

const ConnectionInput = {
  provider: Provider,
  /** Only for `custom`: the address of a server with an OpenAI-compatible API. */
  baseUrl: z.url({ protocol: /^https?$/ }).max(500).optional(),
  /** Leave out to keep the saved one. */
  apiKey: z.string().trim().min(1).max(1000).optional(),
};

const SettingsDto = z
  .object({
    provider: Provider,
    baseUrl: z.string().nullable(),
    model: z.string(),
    hasKey: z.boolean(),
    /** Whether the model sees photos, as far as the last check could tell. Null: not checked. */
    readsPhotos: z.boolean().nullable(),
    autoDraft: z.boolean(),
    smartSearch: z.boolean(),
  })
  .meta({ id: 'AiSettings' });

const toSettingsDto = (a: AiSettings): z.infer<typeof SettingsDto> => ({
  provider: a.provider,
  baseUrl: a.base_url,
  model: a.model,
  hasKey: a.api_key !== null,
  readsPhotos: a.reads_photos,
  autoDraft: a.auto_draft,
  smartSearch: a.smart_search,
});

const DraftDto = z
  .object({
    title: z.string().nullable(),
    description: z.string().nullable(),
    brand: z.string().nullable(),
    size: z.string().nullable(),
    condition: z.string().nullable(),
    category: z.string().nullable(),
    tags: z.array(z.string()),
    /** Questions the photos leave open. */
    check: z.array(z.string()),
  })
  .meta({ id: 'ListingDraft' });

export const aiRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, ai, photos, registry, sealer } = s;

    const knownTags = async () => {
      const rows = await db
        .selectFrom('tag')
        .innerJoin('item_tag', 'item_tag.tag_id', 'tag.id')
        .select('tag.name')
        .groupBy(['tag.id', 'tag.name'])
        .orderBy((eb) => eb.fn.countAll(), 'desc')
        .limit(200)
        .execute();
      return rows.map((r) => r.name);
    };

    async function savedPhoto(id: unknown): Promise<Buffer> {
      const valid = z.uuid().safeParse(id);
      const photo = valid.success
        ? await db.selectFrom('photo').select('storage_key').where('id', '=', valid.data).executeTakeFirst()
        : null;
      if (!photo?.storage_key) throw new NotFoundError('photo');
      return readFile(photos.path(photo.storage_key));
    }

    app.get(
      '/ai',
      {
        schema: {
          operationId: 'getAiFeatures',
          tags: ['ai'],
          description: 'Which AI features the app can offer.',
          response: {
            200: z
              .object({
                /** Suggest details from photos. */
                draft: z.boolean(),
                /** Do so by itself when a new item gets its first photos. */
                autoDraft: z.boolean(),
                search: z.boolean(),
                /** Rewrite an item's text for a marketplace. */
                adapt: z.boolean(),
              })
              .meta({ id: 'AiFeatures' }),
          },
        },
        preHandler: requireUser(db),
      },
      async () => {
        const a = await ai.settings();
        const draft = a !== null && a.reads_photos !== false;
        return { draft, autoDraft: draft && a.auto_draft, search: a?.smart_search ?? false, adapt: a !== null };
      },
    );

    app.get(
      '/ai/settings',
      {
        schema: {
          operationId: 'getAiSettings',
          tags: ['ai'],
          description: 'No `settings`: the AI features are off.',
          response: { 200: z.object({ settings: SettingsDto.optional() }).meta({ id: 'AiSettingsState' }) },
        },
        preHandler: requireAdmin(db),
      },
      async () => {
        const a = await ai.settings();
        return a ? { settings: toSettingsDto(a) } : {};
      },
    );

    app.post(
      '/ai/models',
      {
        schema: {
          operationId: 'findAiModels',
          tags: ['ai'],
          description: 'Try an address and key, and list the models there, the suggested one first. Saves nothing.',
          body: z.object(ConnectionInput),
          response: {
            200: z
              .object({
                /** The address that worked: the one given, or with /v1 behind it. */
                baseUrl: z.string().nullable(),
                models: z.array(z.object({ id: z.string(), name: z.string() }).meta({ id: 'AiModel' })),
              })
              .meta({ id: 'AiModels' }),
          },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const { provider, apiKey } = req.body;
        const baseUrl = provider === 'custom' ? (req.body.baseUrl ?? null) : null;
        if (provider === 'custom' && !baseUrl) throw new HttpError(400, 'Enter the address of the AI server');
        const key = apiKey ?? ai.savedKey(await ai.settings(), provider, baseUrl);
        if (provider !== 'custom' && !key) throw new HttpError(400, 'Enter the API key');
        return ai.findModels({ provider, baseUrl, apiKey: key });
      },
    );

    app.put(
      '/ai/settings',
      {
        schema: {
          operationId: 'setAiSettings',
          tags: ['ai'],
          description: 'Turn the AI features on with this model. Check it with /ai/check afterwards.',
          body: z.object({
            ...ConnectionInput,
            model: z.string().trim().min(1).max(200),
            autoDraft: z.boolean().default(true),
            smartSearch: z.boolean().default(true),
          }),
          response: { 200: SettingsDto },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const { provider, model, apiKey, autoDraft, smartSearch } = req.body;
        const baseUrl = provider === 'custom' ? (req.body.baseUrl ?? null) : null;
        if (provider === 'custom' && !baseUrl) throw new HttpError(400, 'Enter the address of the AI server');
        const current = await ai.settings();
        const key = apiKey ?? ai.savedKey(current, provider, baseUrl);
        if (provider !== 'custom' && !key) throw new HttpError(400, 'Enter the API key');
        const same = current?.provider === provider && current.base_url === baseUrl && current.model === model;
        const values = {
          provider,
          base_url: baseUrl,
          model,
          api_key: key ? sealer.seal(key) : null,
          reads_photos: same ? current.reads_photos : null,
          auto_draft: autoDraft,
          smart_search: smartSearch,
          updated_at: new Date(),
        };
        const saved = await db
          .insertInto('ai_settings')
          .values(values)
          .onConflict((oc) => oc.column('id').doUpdateSet(values))
          .returningAll()
          .executeTakeFirstOrThrow();
        return toSettingsDto(saved);
      },
    );

    app.post(
      '/ai/check',
      {
        schema: {
          operationId: 'checkAi',
          tags: ['ai'],
          description: 'Ask the model something about a small test picture: does it answer, and does it see photos?',
          response: { 200: z.object({ readsPhotos: z.boolean() }).meta({ id: 'AiCheck' }) },
        },
        preHandler: requireAdmin(db),
      },
      async () => ({ readsPhotos: await ai.checkPhotos() }),
    );

    app.delete(
      '/ai/settings',
      {
        schema: {
          operationId: 'removeAi',
          tags: ['ai'],
          description: 'Turn the AI features off and forget the key.',
          response: { 200: Ok },
        },
        preHandler: requireAdmin(db),
      },
      async () => {
        await db.deleteFrom('ai_settings').execute();
        return { ok: true as const };
      },
    );

    app.post(
      '/ai/draft',
      {
        schema: {
          operationId: 'draftListing',
          tags: ['ai'],
          description:
            "Suggest an item's details from its photos. Saves nothing. multipart/form-data: `photo1` (the cover) to " +
            `\`photo${DRAFT_PHOTOS}\`, each a new file or the id of a photo that is already here, and optionally a \`note\` ` +
            'with what the seller knows.',
          consumes: ['multipart/form-data'],
          response: { 200: DraftDto },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const images = new Map<string, Buffer>();
        let note: string | null = null;
        for await (const part of req.parts()) {
          if (part.fieldname === 'note' && part.type === 'field') {
            note = String(part.value).trim().slice(0, 1000) || null;
            continue;
          }
          if (!PHOTO_FIELD.test(part.fieldname)) throw new HttpError(400, `Unknown field ${part.fieldname}`);
          images.set(part.fieldname, await photoForModel(part.type === 'file' ? await part.toBuffer() : await savedPhoto(part.value)));
        }
        if (!images.size) throw new HttpError(400, 'Add a photo first');
        // The cover first, in whatever order they came.
        const inOrder = [...images.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, image]) => image);
        return ai.draft(inOrder, note, await knownTags());
      },
    );

    app.post(
      '/ai/adapt',
      {
        schema: {
          operationId: 'adaptText',
          tags: ['ai'],
          description: "Suggest a title and description for each marketplace, from an item's own. Saves nothing.",
          body: z.object({
            title: z.string().trim().min(1).max(500),
            description: z.string().max(100_000).default(''),
            brand: z.string().max(200).optional(),
            size: z.string().max(100).optional(),
            condition: z.string().max(200).optional(),
            category: z.string().max(500).optional(),
            marketplaces: z.array(z.string().max(50)).min(1).max(10),
          }),
          response: {
            200: z
              .object({
                texts: z.array(
                  z.object({ marketplace: z.string(), title: z.string(), description: z.string() }).meta({ id: 'AdaptedText' }),
                ),
              })
              .meta({ id: 'AdaptedTexts' }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const { marketplaces, ...item } = req.body;
        const targets = [...new Set(marketplaces)].flatMap((id) => {
          const d = registry.get(id);
          return d?.text ? [{ id, name: d.displayName, ...d.text }] : [];
        });
        return { texts: targets.length ? await ai.adapt(item, targets) : [] };
      },
    );

    app.post(
      '/ai/search',
      {
        schema: {
          operationId: 'smartSearch',
          tags: ['ai'],
          description: 'Turn a sentence into filters for GET /items. The model gets the sentence and your tag names, no items.',
          body: z.object({ text: z.string().trim().min(1).max(300) }),
          response: {
            200: ItemFilter.extend({ status: ItemStatusDto.optional(), tag: z.string().optional(), sort: ItemSort.optional() }).meta({
              id: 'SmartSearchResult',
            }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const f = await ai.search(req.body.text, registry.list().map((d) => d.id), await knownTags());
        const count = (n: number | null, scale = 1) => (n !== null && n >= 0 && n < 1e7 ? Math.round(n * scale) : undefined);
        return {
          q: f.words?.slice(0, 200) || undefined,
          status: f.status ?? undefined,
          minPriceCents: count(f.minPrice, 100),
          maxPriceCents: count(f.maxPrice, 100),
          marketplace: f.notListed ? 'none' : (f.marketplace ?? undefined),
          minDays: count(f.minDays),
          maxDays: count(f.maxDays),
          missing: f.missing ?? undefined,
          sort: f.sort ?? undefined,
          tag: f.tag ?? undefined,
        };
      },
    );
  };
