import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';

/**
 * A virtual screen for the browser. It runs with a window like anyone's, not headless, and
 * only while there is something to do, so an idle worker needs little memory.
 */
export async function startDisplay(): Promise<{ name: string; stop(): Promise<void> }> {
  // Xvfb picks a free display number and writes it to fd 3 once it accepts clients.
  const xvfb: ChildProcess = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const number = await new Promise<string>((resolve, reject) => {
    xvfb.once('error', reject);
    xvfb.once('exit', (code) => reject(new Error(`Xvfb exited with code ${code}`)));
    let out = '';
    xvfb.stdio[3]!.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('\n')) resolve(out.trim());
    });
  });
  return {
    name: `:${number}`,
    async stop() {
      if (xvfb.exitCode !== null) return;
      const exited = once(xvfb, 'exit');
      xvfb.kill();
      await exited;
    },
  };
}
