import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Services } from '../app.js';
import { HttpError, requireUser } from '../http/auth.js';
import { IdParams, Ok, TagName } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';

const TagDto = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** Items with this tag, sold and archived ones included. */
    itemCount: z.number().int(),
  })
  .meta({ id: 'Tag' });

/** Tags are created by putting them on an item. */
export const tagRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/tags',
      { schema: { operationId: 'listTags', tags: ['tags'], response: { 200: z.array(TagDto) } } },
      async () => {
        const rows = await db
          .selectFrom('tag')
          .leftJoin('item_tag', 'item_tag.tag_id', 'tag.id')
          .select(['tag.id', 'tag.name', (eb) => eb.fn.count<string>('item_tag.item_id').as('n')])
          .groupBy('tag.id')
          .orderBy(sql`lower(tag.name)`)
          .execute();
        return rows.map((r) => ({ id: r.id, name: r.name, itemCount: Number(r.n) }));
      },
    );

    app.patch(
      '/tags/:id',
      {
        schema: {
          operationId: 'renameTag',
          tags: ['tags'],
          description: 'Rename a tag on every item that has it.',
          params: IdParams,
          body: z.object({ name: TagName }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        const { name } = req.body;
        const taken = await db
          .selectFrom('tag')
          .select('name')
          .where(sql`lower(name)`, '=', sql`lower(${name})`)
          .where('id', '!=', req.params.id)
          .executeTakeFirst();
        if (taken) throw new HttpError(409, `There is already a tag called "${taken.name}".`);
        const renamed = await db.updateTable('tag').set({ name }).where('id', '=', req.params.id).executeTakeFirst();
        if (!renamed.numUpdatedRows) throw new NotFoundError('tag');
        return { ok: true };
      },
    );

    app.delete(
      '/tags/:id',
      {
        schema: {
          operationId: 'deleteTag',
          tags: ['tags'],
          description: 'Delete a tag and take it off every item. The items stay.',
          params: IdParams,
          response: { 200: Ok },
        },
      },
      async (req) => {
        const deleted = await db.deleteFrom('tag').where('id', '=', req.params.id).executeTakeFirst();
        if (!deleted.numDeletedRows) throw new NotFoundError('tag');
        return { ok: true };
      },
    );
  };
