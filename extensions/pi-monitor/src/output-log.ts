import { appendFileSync, createWriteStream, openSync, type WriteStream } from "node:fs";
import { finished } from "node:stream/promises";

const MAX_BUFFERED_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Buffered append-only copy of a monitor's output. Writes stay in order across `close()`:
 * text written while the stream flushes is appended once it has closed.
 */
export class OutputLog {
    private readonly stream: WriteStream;
    private failed = false;
    private closing: Promise<void> | undefined;
    private closed = false;
    private late: (string | Uint8Array)[] = [];
    private lateBytes = 0;
    private readonly path: string;

    constructor(path: string) {
        this.path = path;

        // Append mode: the monitored shell appends stderr to the same file.
        this.stream = createWriteStream("", { fd: openSync(path, "ax", 0o600) });
        this.stream.on("error", () => {
            this.failed = true;
        });
    }

    write(data: string | Uint8Array): void {
        if (this.closed) {
            this.appendDirectly(data);
            return;
        }

        if (this.closing !== undefined) {
            if (this.lateBytes > MAX_BUFFERED_OUTPUT_BYTES) return;

            this.late.push(data);
            this.lateBytes += Buffer.byteLength(data);
            return;
        }

        if (this.failed) return;

        this.stream.write(data);

        // A source faster than the disk would otherwise buffer without bound; drop the copy.
        if (this.stream.writableLength > MAX_BUFFERED_OUTPUT_BYTES) {
            this.failed = true;
            this.stream.destroy();
        }
    }

    async close(): Promise<void> {
        this.closing ??= this.flush();
        return this.closing;
    }

    private async flush(): Promise<void> {
        try {
            await finished(this.stream.end());
        } catch {
            this.failed = true;
        }

        this.closed = true;

        const late = this.late;
        this.late = [];
        this.lateBytes = 0;

        for (const data of late) this.appendDirectly(data);
    }

    private appendDirectly(data: string | Uint8Array): void {
        try {
            appendFileSync(this.path, data);
        } catch {
            // The output file is a convenience copy; events still reach the agent.
        }
    }
}
