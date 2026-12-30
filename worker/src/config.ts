import { readFile } from 'node:fs/promises';

export interface Config {
  /** The OpenVend server, e.g. http://server:8080. */
  serverUrl: string;
  /** Browser profiles, one per account. They hold logged-in sessions: treat them like passwords. */
  profileDir: string;
  token(): Promise<string>;
  /**
   * For a server in dev mode: use a stand-in for each marketplace, never the real one. `port` is where one
   * listens and `url` where people open it: Facebook's first, then the others by name.
   */
  dev: (StandInAt & { mercari: StandInAt }) | null;
}

export interface StandInAt {
  port: number;
  url: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const serverUrl = env.OPENVEND_URL;
  if (!serverUrl || !URL.canParse(serverUrl)) {
    throw new Error('Set OPENVEND_URL to the address of your OpenVend server, like http://192.168.1.20:2290');
  }
  const { WORKER_TOKEN: token, WORKER_TOKEN_FILE: file } = env;
  if (!token && !file) throw new Error('Set WORKER_TOKEN to a token from the Workers page');
  const { OPENVEND_MODE: mode = 'normal', STAND_IN_URL: standInUrl = 'http://localhost:2292', MERCARI_STAND_IN_URL: mercariUrl = 'http://localhost:2293' } = env;
  if (mode !== 'normal' && mode !== 'dev') throw new Error('OPENVEND_MODE is normal or dev');
  if (!URL.canParse(standInUrl)) throw new Error('Set STAND_IN_URL to the address you open the stand-in at, like http://192.168.1.20:2292');
  if (!URL.canParse(mercariUrl)) throw new Error("Set MERCARI_STAND_IN_URL to the address you open Mercari's stand-in at, like http://192.168.1.20:2293");
  const bare = (url: string) => url.replace(/\/+$/, '');
  return {
    serverUrl: serverUrl.replace(/\/+$/, ''),
    profileDir: env.PROFILE_DIR ?? '/profiles',
    // Read each time: the server writes the file when it first starts, which may be after us.
    token: async () => token ?? (await readFile(file!, 'utf8')).trim(),
    dev: mode === 'dev' ? { port: 8090, url: bare(standInUrl), mercari: { port: 8091, url: bare(mercariUrl) } } : null,
  };
}

export const serverHeaders = async (config: Config): Promise<Record<string, string>> => ({
  authorization: `Bearer ${await config.token()}`,
  // The server turns away a worker of the other kind.
  ...(config.dev ? { 'x-openvend-mode': 'dev' } : {}),
});
