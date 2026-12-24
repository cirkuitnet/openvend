import { Browsers, type LaunchChoice } from './browsers.js';
import type { Config } from './config.js';
import { JobLoop } from './jobs.js';
import { LiveLink } from './live.js';
import type { BrowserAdapter } from './marketplaces/adapter.js';

export function startWorker(
  config: Config,
  adapters: BrowserAdapter[],
  launch?: LaunchChoice,
): { stop(): Promise<void> } {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const browsers = new Browsers(config.profileDir, launch);
  const live = new LiveLink(config, browsers, byId, () => jobs.makeWay());
  const jobs: JobLoop = new JobLoop(config, browsers, byId, () => live.busy);
  void live.start();
  void jobs.start();
  return {
    async stop() {
      jobs.stop();
      live.stop();
      await browsers.stop();
    },
  };
}
