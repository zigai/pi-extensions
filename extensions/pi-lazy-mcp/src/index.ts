import { reportExtensionDiagnostic } from "@zigai/pi-extension-internals";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
    CONFIG_DIR_NAME,
    getAgentDir,
    type ExtensionAPI,
    type ExtensionContext,
    type ToolCallEvent,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { McpAbortError, type McpRequestOptions } from "@earendil-works/pi-mcp";

import { catalogKey, catalogsPath, readCatalogs, saveCatalog, type Catalog } from "./catalog.ts";
import {
    configuredExposures,
    exposureOf,
    isEnabled,
    loadMcpConfig,
    toolExposureOf,
    usesAuthentication,
    type McpServerEntry,
} from "./config.ts";
import { isParsedJsonObject } from "./json.ts";
import { toolResult } from "./result.ts";
import { LazyServer } from "./server.ts";
import { MCP_SERVERS_SECTION, renderServersSection } from "./servers-section.ts";
import { loadLazyMcpSettings } from "./settings.ts";
import { assignToolNames, createToolDefinition, reachesServer, toolNamespace } from "./tools.ts";

const CODEMODE_TOOL = "codemode";
const TOOL_SEARCH_TOOL = "tool_search";
const DIRECT_DISCOVERY_WAIT_MS = 10_000;

type ManagedServer = {
    entry: McpServerEntry;
    key: string;
    server: LazyServer | undefined;
    problem: string | undefined;
};

function errorMessage(cause: unknown): string {
    if (cause instanceof Error) return cause.message;

    return String(cause);
}

function firstLine(text: string): string {
    return text.split("\n", 1)[0] ?? "";
}

class LazyMcpSession {
    private readonly pi: ExtensionAPI;
    private servers = new Map<string, ManagedServer>();
    private discoveries = new Map<string, Promise<void>>();
    private configErrors: string[] = [];
    private autoEnableCodemode = true;
    private warnedUnreachable = false;
    private waitedForDirect = false;
    private readonly ignoredRegistrations = new Set<string>();
    private readonly definitions = new Map<string, ToolDefinition>();
    private readonly registered = new Set<string>();
    private readonly withdrawnActive = new Map<string, boolean>();
    private readonly toolOwners = new Map<string, string>();
    private readonly serverTools = new Map<string, Set<string>>();
    private readonly realpathCache = new Map<string, string>();
    private identity: string | undefined;
    private generation = 0;
    private failure: string | undefined;

    constructor(pi: ExtensionAPI) {
        this.pi = pi;
    }

    async start(ctx: ExtensionContext): Promise<void> {
        const resetting = this.reset();
        const current = this.generation;
        await resetting;

        if (current !== this.generation) return;

        this.failure = undefined;

        try {
            const nextIdentity = await this.sessionIdentity(ctx);

            if (current !== this.generation) return;

            this.identity = nextIdentity;
            this.startServers(ctx, current);
        } catch (cause) {
            if (current !== this.generation) return;

            this.failure = `Pi Lazy MCP failed to start: ${errorMessage(cause)}`;

            const closing = this.reset();
            const failed = this.generation;
            await closing;

            if (failed === this.generation) reportExtensionDiagnostic(this.failure, "error", ctx);
        }
    }

    async reset(hideTools = true): Promise<void> {
        this.generation += 1;

        const previous = this.servers;
        this.servers = new Map();
        this.discoveries = new Map();
        this.configErrors = [];
        this.identity = undefined;
        this.warnedUnreachable = false;
        this.waitedForDirect = false;
        this.ignoredRegistrations.clear();
        this.registered.clear();
        this.withdrawnActive.clear();
        this.serverTools.clear();
        this.realpathCache.clear();

        if (hideTools) {
            for (const definition of this.definitions.values()) {
                this.pi.registerTool({ ...definition, exposure: "hidden" });
            }
        }

        this.definitions.clear();
        this.toolOwners.clear();

        await Promise.all([...previous.values()].map(async ({ server }) => server?.dispose()));
    }

    async waitForDirectDiscoveries(ctx: ExtensionContext): Promise<void> {
        if (this.waitedForDirect) return;

        this.waitedForDirect = true;

        const waiting = [...this.discoveries]
            .filter(([name]) => {
                const managed = this.servers.get(name);
                return (
                    managed !== undefined && configuredExposures(managed.entry.config).has("direct")
                );
            })
            .map(async ([, discovery]) => discovery);
        if (waiting.length === 0) return;

        let timer: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
            Promise.all(waiting).then(() => true),
            new Promise<boolean>((resolve) => {
                timer = setTimeout(() => {
                    resolve(false);
                }, DIRECT_DISCOVERY_WAIT_MS);
            }),
        ]);

        clearTimeout(timer);

        if (!finished)
            reportExtensionDiagnostic(
                "MCP servers are still being discovered; their tools become available afterwards.",
                "info",
                ctx,
            );
    }

    renderServersSection(): string | undefined {
        return renderServersSection(
            this.reachableServers().map((managed) => ({
                entry: managed.entry,
                instructions: managed.server?.catalog?.instructions,
            })),
        );
    }

    async waitForToolCall(
        toolName: string,
        input: ToolCallEvent["input"],
        signal: AbortSignal | undefined,
    ): Promise<void> {
        if (this.discoveries.size === 0) return;

        const tool = this.pi.getAllTools().find((candidate) => candidate.name === toolName);
        const reach = tool?.reachesTools?.(input);
        if (reach === undefined) return;

        const waiting = [...this.discoveries]
            .filter(([name]) => reachesServer(reach, name))
            .map(async ([, discovery]) => discovery);
        if (waiting.length === 0) return;

        await new Promise<void>((resolve) => {
            if (signal?.aborted === true) {
                resolve();
                return;
            }

            signal?.addEventListener(
                "abort",
                () => {
                    resolve();
                },
                { once: true },
            );

            void Promise.all(waiting).then(() => {
                resolve();
            });
        });
    }

    reportIgnoredServerRegistrations(ctx: ExtensionContext): void {
        const lines = this.ignoreRegisteredServers();
        if (lines.length > 0)
            reportExtensionDiagnostic(
                `MCP servers need attention:\n${lines.map((line) => `  ${line}`).join("\n")}`,
                "warning",
                ctx,
            );
    }

    async handleCommand(args: string, ctx: ExtensionContext): Promise<void> {
        if (this.failure !== undefined) throw new Error(this.failure);

        const words = args.trim().split(/\s+/);
        if (words[0] === "discover" && words.length === 2) {
            const version = this.generation;
            await this.assertOwnership(ctx, version);

            const name = words[1] ?? "";
            const managed = this.servers.get(name);
            if (managed === undefined) throw new Error(`No MCP server named "${name}"`);

            if (managed.server === undefined)
                throw new Error(
                    `MCP server "${name}" ${managed.problem ?? "is disabled in mcp.json"}`,
                );

            const catalog = await managed.server.discover();

            await this.assertOwnership(ctx, version);
            managed.problem = undefined;
            this.saveServerCatalog(managed, catalog, ctx);
            this.ensureDiscoveryActive(ctx);
            this.showMessage(
                ctx,
                "lazy-mcp-catalog",
                `${name}: saved a catalog of ${catalog.tools.length} tools`,
            );

            return;
        }

        if (args.trim() !== "") throw new Error("Use /mcp or /mcp discover NAME");

        const lines = [...this.servers.values()].map((managed) => this.statusLine(managed));
        for (const error of this.configErrors) lines.push(`config error: ${error}`);

        for (const { name, extensionPath } of this.pi.getMcpServers())
            lines.push(`${name}: registered by ${extensionPath}; ignored`);

        let status = lines.join("\n");
        if (status === "")
            status = `No MCP servers configured. Add them to ${join(getAgentDir(), "mcp.json")} or ${join(CONFIG_DIR_NAME, "mcp.json")}.`;

        this.showMessage(ctx, "lazy-mcp-status", status);
    }

    private async resolveCwdRealpath(cwd: string): Promise<string> {
        const cached = this.realpathCache.get(cwd);
        if (cached !== undefined) return cached;

        const resolved = await realpath(cwd);
        this.realpathCache.set(cwd, resolved);

        return resolved;
    }

    private async sessionIdentity(ctx: ExtensionContext): Promise<string> {
        return JSON.stringify([
            await this.resolveCwdRealpath(ctx.cwd),
            ctx.isProjectTrusted(),
            ctx.sessionManager.getSessionId(),
        ]);
    }

    private async assertOwnership(ctx: ExtensionContext, version: number): Promise<void> {
        const contextIdentity = await this.sessionIdentity(ctx);
        if (
            version !== this.generation ||
            this.identity === undefined ||
            this.identity !== contextIdentity
        ) {
            throw new Error(
                "MCP catalog belongs to another root, trust decision, or session; reload required",
            );
        }
    }

    private register(managed: ManagedServer, server: LazyServer, catalog: Catalog): void {
        const { entry } = managed;
        const previous = this.serverTools.get(entry.name) ?? new Set<string>();
        const names = assignToolNames(
            entry.name,
            catalog.tools.map((tool) => tool.name),
            this.toolOwners,
        );
        const current = new Set(names.values());
        const namespace = toolNamespace(entry, catalog);
        const activeTools = new Set(this.pi.getActiveTools());

        for (const name of previous) {
            const definition = this.definitions.get(name);
            if (definition !== undefined && !current.has(name)) {
                if (!this.withdrawnActive.has(name))
                    this.withdrawnActive.set(name, activeTools.has(name));

                this.pi.registerTool({ ...definition, exposure: "hidden" });
            }
        }

        for (const tool of catalog.tools) {
            const name = names.get(tool.name) ?? tool.name;
            const definition = createToolDefinition({
                server: entry.name,
                tool,
                name,
                exposure: toolExposureOf(entry.config, tool.name),
                namespace,
                execute: async (_id, input, signal, onUpdate, ctx) => {
                    if (!isParsedJsonObject(input)) throw new Error("Expected a JSON object");

                    const version = this.generation;
                    await this.assertOwnership(ctx, version);

                    const options: McpRequestOptions = {
                        onProgress: (progress) => {
                            let total = "";
                            if (progress.total !== undefined) total = `/${progress.total}`;

                            onUpdate?.({
                                content: [
                                    {
                                        type: "text",
                                        text:
                                            progress.message ??
                                            `Progress ${progress.progress}${total}`,
                                    },
                                ],
                                details: { server: entry.name, tool: tool.name },
                            });
                        },
                    };
                    if (signal !== undefined) options.signal = signal;

                    const result = await server.call(catalog, tool.name, input, options);

                    await this.assertOwnership(ctx, version);

                    return toolResult(result, { server: entry.name, tool: tool.name });
                },
            });

            if (this.registered.has(name))
                definition.defaultActive = this.withdrawnActive.get(name) ?? activeTools.has(name);

            this.registered.add(name);
            this.definitions.set(name, definition);
            this.pi.registerTool(definition);
            this.withdrawnActive.delete(name);
        }

        this.serverTools.set(entry.name, current);
    }

    private saveServerCatalog(
        managed: ManagedServer,
        catalog: Catalog,
        ctx: ExtensionContext,
    ): void {
        try {
            saveCatalog(catalogsPath(getAgentDir()), managed.key, catalog);
        } catch (cause) {
            reportExtensionDiagnostic(
                `Could not save the MCP catalog of "${managed.entry.name}": ${errorMessage(cause)}`,
                "warning",
                ctx,
            );
        }
    }

    private reachableServers(): ManagedServer[] {
        return [...this.servers.values()].filter((managed) => managed.server !== undefined);
    }

    private ensureDiscoveryActive(ctx: ExtensionContext): void {
        const exposures = new Set(
            this.reachableServers().flatMap((managed) => [
                ...configuredExposures(managed.entry.config),
            ]),
        );
        const needsCodemode = exposures.has("codemode");
        const needsToolSearch = exposures.has("deferred");
        if (!needsCodemode && !needsToolSearch) return;

        const tools = this.pi.getAllTools();
        const canReach = (name: string): boolean =>
            tools.some((tool) => tool.name === name && tool.reachesTools !== undefined);
        const hasCodemode = canReach(CODEMODE_TOOL);
        const hasToolSearch = canReach(TOOL_SEARCH_TOOL);
        const active = this.pi.getActiveTools();
        const activate: string[] = [];
        if (
            needsCodemode &&
            hasCodemode &&
            this.autoEnableCodemode &&
            !active.includes(CODEMODE_TOOL)
        )
            activate.push(CODEMODE_TOOL);

        if (needsToolSearch && hasToolSearch && !active.includes(TOOL_SEARCH_TOOL))
            activate.push(TOOL_SEARCH_TOOL);

        if (activate.length > 0) this.pi.setActiveTools([...active, ...activate]);

        const reachable = [...active, ...activate];
        if (hasCodemode && reachable.includes(CODEMODE_TOOL)) return;
        if (hasToolSearch && reachable.includes(TOOL_SEARCH_TOOL)) return;
        if (this.warnedUnreachable) return;

        this.warnedUnreachable = true;

        let reason = "";
        if (needsCodemode && hasCodemode && !this.autoEnableCodemode)
            reason = " (autoEnableCodemode is false)";

        reportExtensionDiagnostic(
            `MCP tools are only reachable from the codemode or tool_search tool, but neither is active${reason}; they cannot be called.`,
            "warning",
            ctx,
        );
    }

    private ignoreRegisteredServers(): string[] {
        const lines: string[] = [];
        for (const { name, extensionPath } of this.pi.getMcpServers()) {
            if (this.ignoredRegistrations.has(name)) continue;

            this.ignoredRegistrations.add(name);
            lines.push(
                `${name}: registered by ${extensionPath}; ignored, because pi-lazy-mcp only reads mcp.json`,
            );
        }

        return lines;
    }

    private reportProblems(ctx: ExtensionContext): void {
        const lines = [
            ...this.configErrors.map((error) => `config: ${error}`),
            ...this.ignoreRegisteredServers(),
        ];
        for (const managed of this.servers.values()) {
            if (managed.problem !== undefined)
                lines.push(`${managed.entry.name}: ${firstLine(managed.problem)}`);
        }

        if (lines.length === 0) return;

        reportExtensionDiagnostic(
            `MCP servers need attention:\n${lines.map((line) => `  ${line}`).join("\n")}\nRun /mcp for details.`,
            "warning",
            ctx,
        );
    }

    private discoverInBackground(
        managed: ManagedServer,
        server: LazyServer,
        version: number,
    ): void {
        const tracked = this.discoveries;
        const name = managed.entry.name;
        const running = server.discover().then(
            () => {
                tracked.delete(name);
            },
            (cause: unknown) => {
                tracked.delete(name);

                if (version !== this.generation || cause instanceof McpAbortError) return;

                managed.problem = errorMessage(cause);
            },
        );
        tracked.set(name, running);
    }

    private startServers(ctx: ExtensionContext, version: number): void {
        const agentDir = getAgentDir();
        const config = loadMcpConfig({
            agentDir,
            cwd: ctx.cwd,
            projectTrusted: ctx.isProjectTrusted(),
        });
        this.configErrors = config.errors;
        this.autoEnableCodemode = config.autoEnableCodemode ?? true;

        const loaded = loadLazyMcpSettings(ctx);
        for (const diagnostic of loaded.diagnostics)
            reportExtensionDiagnostic(
                `pi-lazy-mcp: ${diagnostic.message}`,
                diagnostic.severity,
                ctx,
            );

        const wantedKeys = new Set<string>();
        for (const entry of config.servers) {
            if (isEnabled(entry.config) && !usesAuthentication(entry.config))
                wantedKeys.add(catalogKey(entry.name, entry.config));
        }

        const catalogs = readCatalogs(catalogsPath(agentDir), wantedKeys);

        for (const entry of config.servers) {
            const managed: ManagedServer = {
                entry,
                key: catalogKey(entry.name, entry.config),
                server: undefined,
                problem: undefined,
            };
            this.servers.set(entry.name, managed);

            if (!isEnabled(entry.config)) continue;

            if (usesAuthentication(entry.config)) {
                managed.problem = "uses auth or oauth, which pi-lazy-mcp does not support; skipped";
                continue;
            }

            const server: LazyServer = new LazyServer({
                entry,
                root: ctx.cwd,
                catalog: catalogs.get(managed.key),
                idleAfterMs: loaded.settings.idle[entry.name],
                eager: loaded.settings.eager.includes(entry.name),
                changed: (catalog) => {
                    if (version !== this.generation) return;

                    managed.problem = undefined;
                    this.register(managed, server, catalog);
                    this.saveServerCatalog(managed, catalog, ctx);
                },
                report: (message) => {
                    if (version === this.generation)
                        reportExtensionDiagnostic(message, "error", ctx);
                },
            });

            managed.server = server;
        }

        this.ensureDiscoveryActive(ctx);

        for (const managed of this.servers.values()) {
            if (managed.server === undefined) continue;

            const catalog = managed.server.catalog;
            if (catalog !== undefined) this.register(managed, managed.server, catalog);
            if (catalog === undefined || loaded.settings.eager.includes(managed.entry.name))
                this.discoverInBackground(managed, managed.server, version);
        }

        void Promise.all(this.discoveries.values()).then(() => {
            if (version === this.generation) this.reportProblems(ctx);
        });
    }

    private showMessage(ctx: ExtensionContext, customType: string, content: string): void {
        if (ctx.hasUI) ctx.ui.notify(content, "info");
        else this.pi.sendMessage({ customType, content, display: true });
    }

    private statusLine(managed: ManagedServer): string {
        const { entry, server, problem } = managed;
        const details = problem ?? server?.error;
        let state = "unsupported";
        if (!isEnabled(entry.config)) state = "disabled";
        else if (server !== undefined) state = server.state;

        if (state === "dormant" && details !== undefined) state = "failed";

        const tools = server?.catalog?.tools.length;
        let count = "";
        if (tools !== undefined) count = `, ${tools} tools`;

        let suffix = "";
        if (details !== undefined) suffix = `\n    ${details.split("\n").join("\n    ")}`;

        return `${entry.name}: ${state}${count} (${exposureOf(entry.config)})${suffix}`;
    }
}

export default function extension(pi: ExtensionAPI): void {
    const session = new LazyMcpSession(pi);

    pi.on("session_start", async (_event, ctx) => {
        await session.start(ctx);
    });

    pi.on("before_agent_start", async (event, ctx) => {
        await session.waitForDirectDiscoveries(ctx);

        const section = session.renderServersSection();
        const { sections } = event.systemPromptOptions;
        if (section === undefined) delete sections[MCP_SERVERS_SECTION];
        else sections[MCP_SERVERS_SECTION] = section;
    });

    // Scripts and searches enumerate registered tools, so a server still being discovered must finish first.
    pi.on("tool_call", async (event, ctx) => {
        await session.waitForToolCall(event.toolName, event.input, ctx.signal);
    });

    pi.on("mcp_servers_change", (_event, ctx) => {
        session.reportIgnoredServerRegistrations(ctx);
    });

    pi.on("session_shutdown", async (event) => {
        const hideTools = event.reason !== "quit" && event.reason !== "reload";
        await session.reset(hideTools);
    });

    pi.registerCommand("mcp", {
        description:
            "Lazy MCP status; /mcp discover NAME fetches and saves one server's tool catalog",
        async handler(args, ctx) {
            await session.handleCommand(args, ctx);
        },
    });
}
