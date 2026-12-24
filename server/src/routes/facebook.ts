import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { PostingDetailsDto } from '../http/dto.js';
import { FACEBOOK_CATEGORIES, FACEBOOK_CONDITIONS, prepareFacebookListing } from '../marketplaces/facebook/listing.js';

export const facebookRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.post(
      '/marketplaces/facebook/prepare',
      {
        schema: {
          operationId: 'prepareFacebookListing',
          tags: ['facebook'],
          description: 'What Facebook asks about an item, with the answers OpenVend would give. Saves nothing and lists nothing.',
          body: z.object({
            title: z.string().max(500),
            condition: z.string().max(200).nullable().optional(),
            category: z.string().max(500).nullable().optional(),
            details: PostingDetailsDto.optional(),
          }),
          response: {
            200: z
              .object({ details: PostingDetailsDto, missing: z.array(z.string()), categories: z.array(z.string()), conditions: z.array(z.string()) })
              .meta({ id: 'FacebookForm' }),
          },
        },
        preHandler: requireUser(s.db),
      },
      async (req) => {
        const { details, ...facts } = req.body;
        return { ...prepareFacebookListing(facts, details ?? {}), categories: [...FACEBOOK_CATEGORIES], conditions: [...FACEBOOK_CONDITIONS] };
      },
    );
  };
