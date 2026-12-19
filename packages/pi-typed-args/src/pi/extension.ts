import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { TypedCommandUxOptions } from "../types.ts";
import type { TypedCommandUxSession } from "./ux-session.ts";
import { getPiTypedCommandRegistry } from "./registry.ts";

const PI_UX_INSTALLATIONS_KEY = Symbol.for("pi-typed-args.ux-installations.v1");

type SharedTypedCommandUxInstallation = {
    mergeOptions(options: TypedCommandUxOptions): void;
};

type GlobalWithTypedCommandUxInstallations = typeof globalThis & {
    [PI_UX_INSTALLATIONS_KEY]?: WeakMap<object, SharedTypedCommandUxInstallation>;
};

function getTypedCommandUxInstallations(): WeakMap<object, SharedTypedCommandUxInstallation> {
    const globalObject: GlobalWithTypedCommandUxInstallations = globalThis;
    let installations = globalObject[PI_UX_INSTALLATIONS_KEY];
    if (installations === undefined) {
        installations = new WeakMap();
        globalObject[PI_UX_INSTALLATIONS_KEY] = installations;
    }

    return installations;
}

function installationKey(pi: ExtensionAPI): object {
    if (typeof pi.events === "object" && pi.events !== null) {
        return pi.events;
    }

    return pi;
}

/**
 * Install the live editor helper, typed autocomplete bridge, and Tab-to-form shortcut.
 *
 * This is installed automatically by the default extension export. Extension authors usually only
 * call it directly when composing pi-typed-args into a custom extension entrypoint.
 */
export function installTypedCommandUx(pi: ExtensionAPI, options: TypedCommandUxOptions = {}): void {
    const installations = getTypedCommandUxInstallations();
    const key = installationKey(pi);
    const existing = installations.get(key);
    if (existing !== undefined) {
        existing.mergeOptions(options);
        return;
    }

    const registry = getPiTypedCommandRegistry();
    const pendingOptions: TypedCommandUxOptions[] = [options];
    let session: TypedCommandUxSession | undefined;
    let sessionPromise: Promise<TypedCommandUxSession> | undefined;

    const ensureSession = async (): Promise<TypedCommandUxSession> => {
        if (session !== undefined) return session;

        sessionPromise ??= (async () => {
            const { TypedCommandUxSession: SessionCtor } = await import("./ux-session.ts");
            const created = new SessionCtor(pi, pendingOptions[0] ?? {}, registry);
            for (let index = 1; index < pendingOptions.length; index += 1) {
                const next = pendingOptions[index];
                if (next !== undefined) created.mergeConfiguredOptions(next);
            }

            pendingOptions.length = 0;
            session = created;
            return created;
        })();

        return sessionPromise;
    };

    const installation: SharedTypedCommandUxInstallation = {
        mergeOptions(nextOptions) {
            if (session !== undefined) {
                session.mergeConfiguredOptions(nextOptions);
            } else {
                pendingOptions.push(nextOptions);
            }
        },
    };

    installations.set(key, installation);

    pi.on("session_start", async (event, ctx) => {
        const [{ refreshTypedSkills }, activeSession] = await Promise.all([
            import("./skill-resources.ts"),
            ensureSession(),
        ]);

        refreshTypedSkills(pi, registry, event);
        await activeSession.start(ctx);
    });

    pi.on("input", async (event, ctx) => {
        const activeSession = await ensureSession();
        activeSession.clearWidget(ctx);

        const { notifySkillDiagnosticsForText, transformTypedSkillInput } =
            await import("./skill-input.ts");

        if (notifySkillDiagnosticsForText(event.text, ctx, registry)) {
            return { action: "handled" } as const;
        }

        const typedSkillResult = await transformTypedSkillInput(
            event.text,
            ctx,
            registry,
            activeSession.resolvedOptions.appearance,
            "missing",
            ctx.signal,
        );
        if (typedSkillResult?.action === "handled") {
            return { action: "handled" } as const;
        }

        if (typedSkillResult?.action === "transform") {
            if (event.images !== undefined) {
                return {
                    action: "transform",
                    text: typedSkillResult.text,
                    images: event.images,
                } as const;
            }

            return { action: "transform", text: typedSkillResult.text } as const;
        }

        return { action: "continue" } as const;
    });

    pi.on("session_shutdown", async (event, ctx) => {
        if (session !== undefined) {
            await session.stop();
            session.clearWidget(ctx);
        }

        if (event.reason === "reload" && installations.get(key) === installation) {
            installations.delete(key);
        }
    });
}

export function createTypedCommandUxExtension(
    options: TypedCommandUxOptions = {},
): ExtensionFactory {
    return (pi) => {
        installTypedCommandUx(pi, options);
    };
}

export default function piTypedCommandsExtension(pi: ExtensionAPI): void {
    installTypedCommandUx(pi);
}
