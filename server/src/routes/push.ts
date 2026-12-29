import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { HttpError, requireAdmin, requireUser } from '../http/auth.js';
import { Ok } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';
import { AppOptions, DeviceGoneError } from '../push/firebase.js';

const Platform = z.enum(['android', 'ios']).meta({ id: 'PhonePlatform' });
const Choice = {
  /** Something sold. */
  sales: z.boolean(),
  /** Something that can't wait: a listing that has to come down, a marketplace to sign in to again. */
  problems: z.boolean(),
};

export const pushRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, push } = s;

    app.get(
      '/push',
      {
        schema: {
          operationId: 'getPush',
          tags: ['push'],
          description: 'Notifications on this phone. No `options`: they are off on this server. No `device`: they are off on this phone.',
          querystring: z.object({ platform: Platform }),
          response: {
            200: z
              .object({
                options: AppOptions.meta({ id: 'FirebaseAppOptions' }).optional(),
                device: z.object({ fid: z.string().optional(), ...Choice }).meta({ id: 'PushDevice' }).optional(),
              })
              .meta({ id: 'PushState' }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const settings = await push.settings();
        if (!settings) return {};
        const device = await push.device(req.sessionId!);
        // The app asks this whenever it opens. A phone in use shouldn't fall silent because its login ran out.
        if (device) {
          const expires_at = new Date(Date.now() + s.config.SESSION_TTL_DAYS * 86_400_000);
          await db.updateTable('session').set({ expires_at }).where('id', '=', req.sessionId!).execute();
        }
        return {
          options: settings[req.query.platform],
          ...(device ? { device: { ...(device.fid ? { fid: device.fid } : {}), sales: device.sales, problems: device.problems } } : {}),
        };
      },
    );

    app.put(
      '/push/device',
      {
        schema: {
          operationId: 'setPushDevice',
          tags: ['push'],
          description: 'Send notifications to this phone until it logs out.',
          body: z.object({ fid: z.string().trim().min(1).max(500), platform: Platform, ...Choice }),
          response: { 200: Ok },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        if (!(await push.settings())) throw new HttpError(409, 'Notifications are off on this server');
        const { fid, platform, sales, problems } = req.body;
        await push.register(req.sessionId!, fid, platform, { sales, problems });
        return { ok: true as const };
      },
    );

    app.delete(
      '/push/device',
      {
        schema: { operationId: 'removePushDevice', tags: ['push'], description: 'No more notifications on this phone.', response: { 200: Ok } },
        preHandler: requireUser(db),
      },
      async (req) => {
        await push.unregister(req.sessionId!);
        return { ok: true as const };
      },
    );

    app.post(
      '/push/test',
      {
        schema: { operationId: 'testPush', tags: ['push'], description: 'Send this phone a notification now.', response: { 200: Ok } },
        preHandler: requireUser(db),
      },
      async (req) => {
        const device = await push.device(req.sessionId!);
        if (!device) throw new NotFoundError('phone');
        try {
          await push.sendTest(device);
        } catch (err) {
          if (err instanceof DeviceGoneError) throw new HttpError(409, 'Firebase no longer knows this phone. Close OpenVend, open it again and try once more.');
          throw err;
        }
        return { ok: true as const };
      },
    );

    // ---- setup -----------------------------------------------------------------------------

    const Settings = z
      .object({
        /** Null: not set up. */
        projectId: z.string().nullable(),
        /** Phones that get notifications. */
        phones: z.array(z.object({ platform: Platform, userName: z.string() }).meta({ id: 'PushPhone' })),
      })
      .meta({ id: 'PushSettings' });
    const current = async (): Promise<z.infer<typeof Settings>> => ({
      projectId: (await push.settings())?.project_id ?? null,
      phones: await db
        .selectFrom('push_device')
        .innerJoin('session', 'session.id', 'push_device.session_id')
        .innerJoin('app_user', 'app_user.id', 'session.user_id')
        .select(['push_device.platform', 'app_user.name as userName'])
        .where('push_device.fid', 'is not', null)
        .orderBy('app_user.name')
        .orderBy('push_device.created_at')
        .execute(),
    });

    app.get(
      '/push/settings',
      {
        schema: { operationId: 'getPushSettings', tags: ['push'], response: { 200: Settings } },
        preHandler: requireAdmin(db),
      },
      current,
    );

    app.put(
      '/push/settings',
      {
        schema: {
          operationId: 'setPushSettings',
          tags: ['push'],
          description:
            "Connect a Firebase project with its private key: the text of the file from Project settings, Service accounts. Adds OpenVend's apps to the project if they aren't there.",
          body: z.object({ key: z.string().min(1).max(20_000) }),
          response: { 200: Settings },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        await push.connect(req.body.key);
        return current();
      },
    );

    app.delete(
      '/push/settings',
      {
        schema: { operationId: 'removePush', tags: ['push'], description: 'Turn notifications off for everyone and forget the key.', response: { 200: Ok } },
        preHandler: requireAdmin(db),
      },
      async () => {
        await push.disconnect();
        return { ok: true as const };
      },
    );
  };
