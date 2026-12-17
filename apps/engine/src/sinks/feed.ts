import type { LaunchEvent } from '@lh/shared';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { serializeLaunch } from './serialize';

/** Append-only NDJSON launch feed, one file per UTC day. Raw material for replay fixtures. */
export class FeedFile {
  private stream: WriteStream | undefined;
  private day = '';
  written = 0;

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  emit(e: LaunchEvent): void {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) {
      this.stream?.end();
      this.stream = createWriteStream(join(this.dir, `${day}.ndjson`), { flags: 'a' });
      this.day = day;
    }
    this.stream!.write(`${JSON.stringify({ at: new Date().toISOString(), ...serializeLaunch(e) })}\n`);
    this.written++;
  }

  close(): Promise<void> {
    return new Promise((r) => (this.stream ? this.stream.end(r) : r()));
  }
}
