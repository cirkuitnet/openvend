import { readFile } from 'node:fs/promises';

export interface Config {
  /** The OpenVend server, e.g. http://server:8080. */
  serverUrl: string;
  /** Browser profiles, one per account. They hold logged-in sessions: treat them like passwords. */
  profileDir: string;
  token(): Promise<string>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const serverUrl = env.OPENVEND_URL;
  if (!serverUrl || !URL.canParse(serverUrl)) {
    throw new Error('Set OPENVEND_URL to the address of your OpenVend server, like http://192.168.1.20:2290');
  }
  const { WORKER_TOKEN: token, WORKER_TOKEN_FILE: file } = env;
  if (!token && !file) throw new Error('Set WORKER_TOKEN to a token from the Workers page');
  return {
    serverUrl: serverUrl.replace(/\/+$/, ''),
    profileDir: env.PROFILE_DIR ?? '/profiles',
    // Read each time: the server writes the file when it first starts, which may be after us.
    token: async () => token ?? (await readFile(file!, 'utf8')).trim(),
  };
}
