import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DAYS = 14;
/** Something that goes wrong in a loop shouldn't fill the disk. */
const MAX_BYTES = 20 * 1024 * 1024;
const NAME = /^server-\d{4}-\d{2}-\d{2}\.log$/;

/** The log as usual, and a copy in a file per day that outlives the container. */
export class LogFiles {
  private file = '';
  private bytes = 0;
  private broken = false;

  constructor(
    private readonly dir: string,
    private readonly out: { write(line: string): unknown } = process.stdout,
    private readonly now = () => new Date(),
    private readonly maxBytes = MAX_BYTES,
  ) {}

  write(line: string): void {
    this.out.write(line);
    try {
      this.keep(line);
      this.broken = false;
    } catch (err) {
      // Not worth stopping for. Said once.
      if (!this.broken) this.out.write(`${JSON.stringify({ level: 40, time: Date.now(), msg: `could not write the log file: ${String(err)}` })}\n`);
      this.broken = true;
    }
  }

  private keep(line: string): void {
    const at = this.now();
    const two = (n: number) => String(n).padStart(2, '0');
    const file = `server-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.log`;
    if (file !== this.file) {
      mkdirSync(this.dir, { recursive: true });
      const old = readdirSync(this.dir).filter((f) => NAME.test(f) && f < file).sort().slice(0, -(DAYS - 1));
      for (const f of old) rmSync(join(this.dir, f), { force: true });
      this.bytes = statSync(join(this.dir, file), { throwIfNoEntry: false })?.size ?? 0;
      this.file = file;
    }
    if (this.bytes >= this.maxBytes) return;
    this.bytes += Buffer.byteLength(line);
    appendFileSync(join(this.dir, file), this.bytes >= this.maxBytes ? `${line}{"msg":"too much for one day, the rest is not kept"}\n` : line, { mode: 0o600 });
  }
}
