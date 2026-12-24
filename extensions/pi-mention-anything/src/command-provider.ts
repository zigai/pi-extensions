import { spawn } from "node:child_process";
import { Type, type StaticParse, type TSchema } from "typebox";
import { Value } from "typebox/value";

import {
    parseOwnedDiscoveryResponse,
    parseOwnedResolution,
    type Candidate,
    type DiscoveryResponse,
    type Provider,
    type Resolution,
} from "./source-contract.ts";

export const COMMAND_PROVIDER_PROTOCOL_VERSION = 1 as const;

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const INVALID_PROTOCOL_RESPONSE = "command returned an invalid protocol v1 response";

export type CommandProcessOptions = {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
};

export type JsonCommandResponse<Schema extends TSchema> = {
    readonly schema: Schema;
    readonly invalidMessage: string;
};

export type CommandProviderOptions = CommandProcessOptions & {
    readonly filtering?: "local" | "provider";
};

export type CommandDiscoveryRequestV1 = {
    readonly version: typeof COMMAND_PROVIDER_PROTOCOL_VERSION;
    readonly method: "discover";
    readonly sourceId: string;
    readonly cwd: string;
    readonly trusted: boolean;
    readonly query: string;
    readonly path: readonly Candidate[];
    readonly limit: number;
    readonly cursor?: string;
};

export type CommandResolveRequestV1 = {
    readonly version: typeof COMMAND_PROVIDER_PROTOCOL_VERSION;
    readonly method: "resolve";
    readonly sourceId: string;
    readonly cwd: string;
    readonly trusted: boolean;
    readonly segments: readonly string[];
};

export type CommandRequestV1 = CommandDiscoveryRequestV1 | CommandResolveRequestV1;

export type CommandDiscoveryResponseV1 = {
    readonly version: typeof COMMAND_PROVIDER_PROTOCOL_VERSION;
    readonly method: "discover";
    readonly result: DiscoveryResponse;
};

export type CommandResolveResponseV1 = {
    readonly version: typeof COMMAND_PROVIDER_PROTOCOL_VERSION;
    readonly method: "resolve";
    readonly result: Resolution;
};

export type CommandResponseV1 = CommandDiscoveryResponseV1 | CommandResolveResponseV1;

const commandDiscoveryResponseSchema = Type.Object(
    {
        version: Type.Literal(COMMAND_PROVIDER_PROTOCOL_VERSION),
        method: Type.Literal("discover"),
        result: Type.Unknown(),
    },
    { additionalProperties: false },
);

const commandResolveResponseSchema = Type.Object(
    {
        version: Type.Literal(COMMAND_PROVIDER_PROTOCOL_VERSION),
        method: Type.Literal("resolve"),
        result: Type.Unknown(),
    },
    { additionalProperties: false },
);

function validateProcessOptions(options: CommandProcessOptions): void {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        throw new Error("timeoutMs must be positive");

    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
        throw new Error("maxOutputBytes must be a positive integer");
    }
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
    const pid = child.pid;
    if (pid !== undefined && process.platform !== "win32") {
        try {
            process.kill(-pid, "SIGKILL");
            return;
        } catch {
            // The process may have exited between the event and termination attempt.
        }
    }

    child.kill("SIGKILL");
}

/**
 * Executes a JSON-producing command without a shell. An undefined request closes stdin without
 * writing bytes, which is the explicit adapter for commands that only return a JSON array.
 */
export async function executeJsonCommand<const Schema extends TSchema>(
    options: CommandProcessOptions,
    request: CommandRequestV1 | undefined,
    response: JsonCommandResponse<Schema>,
    signal: AbortSignal,
): Promise<StaticParse<Schema>> {
    validateProcessOptions(options);
    signal.throwIfAborted();
    let input: string | undefined;
    if (request !== undefined) input = JSON.stringify(request);

    const child = spawn(options.command, [...options.args], {
        cwd: options.cwd,
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
    });

    return new Promise<StaticParse<Schema>>((resolve, reject) => {
        const stdout: Buffer[] = [];
        const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
        let outputBytes = 0;
        let failure: Error | undefined;
        let settled = false;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let abortListener: (() => void) | undefined;

        const finishFailure = (cause: Error): void => {
            if (settled) return;

            settled = true;
            clearTimeout(timeout);

            if (abortListener !== undefined) signal.removeEventListener("abort", abortListener);
            killProcessTree(child);
            reject(cause);
        };

        abortListener = (): void => {
            let cause: Error = new DOMException("The operation was aborted", "AbortError");
            if (signal.reason instanceof Error) cause = signal.reason;
            finishFailure(cause);
        };
        timeout = setTimeout(
            () => finishFailure(new Error("command timed out")),
            options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        );

        signal.addEventListener("abort", abortListener, { once: true });
        child.once("error", () => {
            finishFailure(new Error("command could not be started"));
        });

        child.stdin.once("error", (cause: NodeJS.ErrnoException) => {
            if (!settled && cause.code !== "EPIPE") failure = new Error("command stdin failed");
        });

        child.stdout.on("data", (chunk: Buffer) => {
            outputBytes += chunk.byteLength;
            if (outputBytes > maxOutputBytes) {
                failure = new Error("command output exceeded maxOutputBytes");
                killProcessTree(child);
                return;
            }

            stdout.push(chunk);
        });

        child.stderr.on("data", (chunk: Buffer) => {
            outputBytes += chunk.byteLength;
            if (outputBytes > maxOutputBytes) {
                failure = new Error("command output exceeded maxOutputBytes");
                killProcessTree(child);
            }
        });

        child.once("close", (code, closeSignal) => {
            if (settled) return;

            settled = true;
            clearTimeout(timeout);
            signal.removeEventListener("abort", abortListener);

            if (failure !== undefined) {
                reject(failure);
                return;
            }

            if (code !== 0 || closeSignal !== null) {
                reject(new Error("command failed"));
                return;
            }

            let value: unknown;
            try {
                value = JSON.parse(Buffer.concat(stdout).toString("utf8"));
            } catch {
                reject(new Error("command stdout must contain one JSON value"));
                return;
            }

            try {
                resolve(Value.Parse(response.schema, value));
            } catch {
                reject(new Error(response.invalidMessage));
            }
        });

        if (input === undefined) child.stdin.end();
        else child.stdin.end(`${input}\n`);
    });
}

export function createCommandProvider(options: CommandProviderOptions): Provider {
    validateProcessOptions(options);

    return {
        filtering: options.filtering ?? "provider",
        async discover(request) {
            let commandRequest: CommandDiscoveryRequestV1;
            if (request.cursor === undefined) {
                commandRequest = {
                    version: COMMAND_PROVIDER_PROTOCOL_VERSION,
                    method: "discover",
                    sourceId: request.sourceId,
                    cwd: request.cwd,
                    trusted: request.trusted,
                    query: request.query,
                    path: request.path,
                    limit: request.limit,
                };
            } else {
                commandRequest = {
                    version: COMMAND_PROVIDER_PROTOCOL_VERSION,
                    method: "discover",
                    sourceId: request.sourceId,
                    cwd: request.cwd,
                    trusted: request.trusted,
                    query: request.query,
                    path: request.path,
                    limit: request.limit,
                    cursor: request.cursor,
                };
            }

            const response = await executeJsonCommand(
                options,
                commandRequest,
                {
                    schema: commandDiscoveryResponseSchema,
                    invalidMessage: INVALID_PROTOCOL_RESPONSE,
                },
                request.signal,
            );

            try {
                return parseOwnedDiscoveryResponse(response.result);
            } catch {
                throw new Error(INVALID_PROTOCOL_RESPONSE);
            }
        },
        async resolve(request) {
            const commandRequest: CommandResolveRequestV1 = {
                version: COMMAND_PROVIDER_PROTOCOL_VERSION,
                method: "resolve",
                sourceId: request.sourceId,
                cwd: request.cwd,
                trusted: request.trusted,
                segments: request.segments,
            };
            const response = await executeJsonCommand(
                options,
                commandRequest,
                { schema: commandResolveResponseSchema, invalidMessage: INVALID_PROTOCOL_RESPONSE },
                request.signal,
            );

            try {
                return parseOwnedResolution(response.result);
            } catch {
                throw new Error(INVALID_PROTOCOL_RESPONSE);
            }
        },
    };
}
