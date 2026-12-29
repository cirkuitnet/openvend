import { createSign } from 'node:crypto';
import { AdapterError } from '@openvend/contract';
import { z } from 'zod';

/** The phone apps' id, the same on Android and iPhone. */
export const APP_ID = 'io.github.cirkuitnet.openvend';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MANAGEMENT = 'https://firebase.googleapis.com/v1beta1';
const SCOPES = 'https://www.googleapis.com/auth/firebase https://www.googleapis.com/auth/firebase.messaging';
const TIMEOUT_MS = 20_000;
const CREATE_POLLS = 15;

/** What we need of the file that "Generate new private key" downloads. */
export const ServiceAccount = z.object({
  type: z.literal('service_account'),
  project_id: z.string().regex(/^[a-z0-9:.-]{1,100}$/),
  client_email: z.string().min(3).max(300),
  private_key: z.string().min(100).max(10_000),
});
export type ServiceAccount = z.infer<typeof ServiceAccount>;

/** What an app needs to register with the project. Not secret: every copy of an app carries it. */
export const AppOptions = z.object({
  apiKey: z.string().min(1),
  appId: z.string().min(1),
  messagingSenderId: z.string().min(1),
  projectId: z.string().min(1),
});
export type AppOptions = z.infer<typeof AppOptions>;

export interface PushMessage {
  /** Sent twice, the second replaces the first. */
  id: string;
  /** The Android channel, and what iPhones group by. */
  channel: 'sales' | 'problems';
  title: string;
  body: string;
  /** The page in the app that a tap opens. */
  path: string;
}

/** The phone is gone: the app was removed, or registered with another project. */
export class DeviceGoneError extends Error {}

/** Worth another try later. */
export class PushBusyError extends AdapterError {
  constructor(message: string, options: { retryAfterSeconds?: number; cause?: unknown } = {}) {
    super('transient', message, options);
  }
}

/** Nobody but the admin can solve this, by looking at the Firebase project. */
export class PushSetupError extends Error {}

const GoogleError = z.object({
  error: z.object({
    message: z.string().default(''),
    status: z.string().default(''),
    details: z.array(z.looseObject({ errorCode: z.string().optional() })).default([]),
  }),
});

/** Google's APIs for one Firebase project. No SDK: it is four calls. */
export class Firebase {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly account: ServiceAccount,
    private readonly fetchImpl: typeof fetch,
    private readonly pollMs = 1000,
  ) {}

  /** Find OpenVend's Android and iPhone apps in the project, or add them. */
  async apps(): Promise<{ android: AppOptions; ios: AppOptions }> {
    const android = await this.app('androidApps', 'packageName');
    const ios = await this.app('iosApps', 'bundleId');
    return { android: fromAndroidConfig(android), ios: fromIosConfig(ios, this.account.project_id) };
  }

  /** The app's configuration file, as text. */
  private async app(kind: 'androidApps' | 'iosApps', idField: 'packageName' | 'bundleId'): Promise<string> {
    const base = `${MANAGEMENT}/projects/${this.account.project_id}/${kind}`;
    const App = z.looseObject({ appId: z.string() });
    let page = '';
    let appId: string | undefined;
    do {
      const list = z
        .object({ apps: z.array(App).default([]), nextPageToken: z.string().default('') })
        .parse(await this.manage(`${base}?pageSize=100${page && `&pageToken=${encodeURIComponent(page)}`}`));
      appId = list.apps.find((a) => a[idField] === APP_ID)?.appId;
      page = list.nextPageToken;
    } while (!appId && page);
    if (!appId) {
      const Operation = z.object({ name: z.string(), done: z.boolean().default(false), response: App.optional() });
      let op = Operation.parse(await this.manage(base, { [idField]: APP_ID, displayName: 'OpenVend' }));
      for (let i = 0; !op.done && i < CREATE_POLLS; i++) {
        await new Promise((r) => setTimeout(r, this.pollMs));
        op = Operation.parse(await this.manage(`${MANAGEMENT}/${op.name}`));
      }
      if (!op.response) throw new PushSetupError("Firebase didn't finish adding the app. Try again in a minute.");
      appId = op.response.appId;
    }
    const config = z.object({ configFileContents: z.string() }).parse(await this.manage(`${base}/${encodeURIComponent(appId)}/config`));
    return Buffer.from(config.configFileContents, 'base64').toString('utf8');
  }

  private async manage(url: string, body?: object): Promise<unknown> {
    const res = await this.call(url, body);
    if (res.ok) return res.json();
    const { message } = await readError(res);
    throw new PushSetupError(`Firebase refused: ${message || `error ${res.status}`}`);
  }

  async send(fid: string, platform: 'android' | 'ios', m: PushMessage): Promise<void> {
    const day = 86_400;
    const res = await this.call(`https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`, {
      message: {
        fid,
        notification: { title: m.title, body: m.body },
        data: { path: m.path },
        ...(platform === 'android'
          ? { android: { priority: 'HIGH', ttl: `${day}s`, notification: { channel_id: m.channel, tag: m.id } } }
          : {
              apns: {
                headers: {
                  'apns-priority': '10',
                  'apns-collapse-id': m.id,
                  'apns-expiration': String(Math.floor(Date.now() / 1000) + day),
                },
                payload: { aps: { sound: 'default', 'thread-id': m.channel } },
              },
            }),
      },
    });
    if (res.ok) return;
    const { message, status, code } = await readError(res);
    if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || res.status === 404) throw new DeviceGoneError();
    if (code === 'THIRD_PARTY_AUTH_ERROR') {
      throw new PushSetupError('Apple refused. Upload an APNs key to the Firebase project, under Cloud Messaging.');
    }
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after'));
      throw new PushBusyError(`Firebase is busy (${res.status})`, wait > 0 ? { retryAfterSeconds: Math.min(Math.ceil(wait), 3600) } : {});
    }
    throw new PushSetupError(`Firebase refused: ${message || status || `error ${res.status}`}`);
  }

  private async call(url: string, body?: object): Promise<Response> {
    const authorization = `Bearer ${await this.accessToken()}`;
    return this.request(url, {
      headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (cause) {
      throw new PushBusyError("Couldn't reach Google. Is the server online?", { cause });
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const claims = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: this.account.client_email, scope: SCOPES, aud: TOKEN_URL, iat: now, exp: now + 3600 })}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256').update(claims).sign(this.account.private_key, 'base64url');
    } catch {
      throw new PushSetupError("The private key in this file can't be read. Generate a new one in Firebase.");
    }
    const res = await this.request(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${claims}.${signature}` }),
    });
    if (res.status === 429 || res.status >= 500) throw new PushBusyError(`Google is busy (${res.status})`);
    if (!res.ok) throw new PushSetupError("Google doesn't accept this key. It may have been deleted. Generate a new one in Firebase.");
    const { access_token, expires_in } = z.object({ access_token: z.string(), expires_in: z.number() }).parse(await res.json());
    this.token = { value: access_token, until: Date.now() + (expires_in - 300) * 1000 };
    return access_token;
  }
}

async function readError(res: Response): Promise<{ message: string; status: string; code: string }> {
  const parsed = GoogleError.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { message: '', status: '', code: '' };
  const { message, status, details } = parsed.data.error;
  return { message: message.slice(0, 500), status, code: details.find((d) => d.errorCode)?.errorCode ?? '' };
}

/** google-services.json */
function fromAndroidConfig(text: string): AppOptions {
  const config = z
    .object({
      project_info: z.object({ project_number: z.string(), project_id: z.string() }),
      client: z.array(
        z.object({
          client_info: z.object({
            mobilesdk_app_id: z.string(),
            android_client_info: z.object({ package_name: z.string() }).optional(),
          }),
          api_key: z.array(z.object({ current_key: z.string() })).min(1),
        }),
      ),
    })
    .parse(JSON.parse(text));
  const client = config.client.find((c) => c.client_info.android_client_info?.package_name === APP_ID);
  if (!client) throw new PushSetupError("Firebase's configuration doesn't name the Android app");
  return {
    apiKey: client.api_key[0]!.current_key,
    appId: client.client_info.mobilesdk_app_id,
    messagingSenderId: config.project_info.project_number,
    projectId: config.project_info.project_id,
  };
}

/** GoogleService-Info.plist */
function fromIosConfig(text: string, projectId: string): AppOptions {
  const value = (key: string) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text)?.[1] ?? '';
  const options = AppOptions.safeParse({
    apiKey: value('API_KEY'),
    appId: value('GOOGLE_APP_ID'),
    messagingSenderId: value('GCM_SENDER_ID'),
    projectId,
  });
  if (!options.success) throw new PushSetupError("Firebase's configuration of the iPhone app is incomplete");
  return options.data;
}
