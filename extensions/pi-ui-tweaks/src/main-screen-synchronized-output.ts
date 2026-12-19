import { TuiMainScreen } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
    installKeyedLinkedMethodPatch,
    installLinkedMethodPatch,
    warnPiInternalPatchUnavailable,
} from "@zigai/pi-extension-internals";

const MAIN_SCREEN_SYNCHRONIZED_OUTPUT_PATCH = Symbol.for(
    "zigai.pi-ui-tweaks.main-screen-synchronized-output-patched",
);
const BEGIN_SYNCHRONIZED_OUTPUT = "\u001b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\u001b[?2026l";

type PatchableTerminal = {
    write(data: string): void;
    hideCursor?(): void;
    showCursor?(): void;
};

type PatchableMainScreen = {
    terminal?: PatchableTerminal;
};

type MainScreenPrototype = {
    doRender(this: PatchableMainScreen): void;
};

export type MainScreenSynchronizedOutputConfig = {
    readonly mainScreenSynchronizedOutput: boolean;
};

export type MainScreenSynchronizedOutputHandle = {
    update(config: MainScreenSynchronizedOutputConfig): void;
    dispose(): void;
};

const mainScreenSchema = Type.Object({ doRender: Type.Function([], Type.Void()) });
const mainScreenRuntime = {
    parse(value: unknown): MainScreenPrototype | undefined {
        if (!Value.Check(mainScreenSchema, value)) return undefined;

        return value;
    },
};

function withoutSynchronizedOutputControls(data: string): string {
    return data.replaceAll(BEGIN_SYNCHRONIZED_OUTPUT, "").replaceAll(END_SYNCHRONIZED_OUTPUT, "");
}

type ActiveFrame = {
    started: boolean;
    pendingControl: string;
    readonly originalWrite: (data: string) => void;
    emit(data: string): void;
    startFrame(): void;
};

function createActiveFrame(originalWrite: (data: string) => void): ActiveFrame {
    const frame: ActiveFrame = {
        started: false,
        pendingControl: "",
        originalWrite,
        startFrame(): void {
            if (frame.started) return;

            originalWrite(BEGIN_SYNCHRONIZED_OUTPUT);
            frame.started = true;
        },
        emit(data: string): void {
            if (data.length === 0) return;

            frame.startFrame();
            originalWrite(data);
        },
    };

    return frame;
}

function handleSynchronizedWrite(frame: ActiveFrame, data: string): void {
    const content = withoutSynchronizedOutputControls(frame.pendingControl + data);
    frame.pendingControl = "";
    for (
        let length = Math.min(BEGIN_SYNCHRONIZED_OUTPUT.length - 1, content.length);
        length > 0;
        length -= 1
    ) {
        const suffix = content.slice(-length);
        if (BEGIN_SYNCHRONIZED_OUTPUT.startsWith(suffix)) {
            frame.pendingControl = suffix;
            break;
        }
    }

    frame.emit(content.slice(0, content.length - frame.pendingControl.length));
}

function isObjectPrototype(value: unknown): value is PatchableTerminal {
    return typeof value === "object" && value !== null;
}

const synchronizedHandles = new WeakMap<MainScreenPrototype, MainScreenSynchronizedOutputHandle>();

/** Includes final hardware-cursor updates in the regular-mode frame transaction. */
export function installMainScreenSynchronizedOutputPatch(
    config: MainScreenSynchronizedOutputConfig,
    target: MainScreenPrototype | null = mainScreenRuntime.parse(TuiMainScreen.prototype) ?? null,
): MainScreenSynchronizedOutputHandle {
    if (target === null) {
        warnPiInternalPatchUnavailable("pi-ui-tweaks", "main-screen synchronized output");

        return { update(): void {}, dispose(): void {} };
    }

    const existing = synchronizedHandles.get(target);
    if (existing !== undefined) {
        existing.update(config);
        return existing;
    }

    const activeFrames = new WeakMap<PatchableTerminal, ActiveFrame>();
    const rawPrototypeWrites = new WeakMap<
        PatchableTerminal,
        (this: PatchableTerminal, data: string) => void
    >();
    const patchedPrototypes = new Set<PatchableTerminal>();
    const prototypePatches: Array<{ dispose(): void }> = [];

    const ensurePrototypePatched = (
        prototype: PatchableTerminal,
    ): ((this: PatchableTerminal, data: string) => void) | undefined => {
        if (patchedPrototypes.has(prototype)) return rawPrototypeWrites.get(prototype);
        if (typeof prototype.write !== "function") return undefined;

        patchedPrototypes.add(prototype);

        const writePatch = installLinkedMethodPatch(prototype, "write", (previous) => {
            rawPrototypeWrites.set(prototype, previous);

            return function (this: PatchableTerminal, data: string): void {
                const frame = activeFrames.get(this);
                if (frame === undefined) {
                    previous.call(this, data);
                    return;
                }

                handleSynchronizedWrite(frame, data);
            };
        });

        prototypePatches.push(writePatch);

        for (const method of ["showCursor", "hideCursor"] as const) {
            if (typeof prototype[method] !== "function") continue;
            prototypePatches.push(
                installLinkedMethodPatch(
                    prototype,
                    method,
                    (previous) =>
                        function (this: PatchableTerminal): void {
                            const frame = activeFrames.get(this);
                            if (frame === undefined) {
                                previous.call(this);
                                return;
                            }

                            frame.emit(frame.pendingControl);
                            frame.pendingControl = "";
                            frame.startFrame();
                            previous.call(this);
                        },
                ),
            );
        }

        return rawPrototypeWrites.get(prototype);
    };

    const handle = installKeyedLinkedMethodPatch(
        target,
        "doRender",
        MAIN_SCREEN_SYNCHRONIZED_OUTPUT_PATCH,
        config,
        (predecessor, current) =>
            function synchronizedMainScreenRender(this: PatchableMainScreen): void {
                const terminal = this.terminal;
                if (!current().mainScreenSynchronizedOutput || terminal === undefined) {
                    predecessor.call(this);
                    return;
                }

                const prototype: unknown = Object.getPrototypeOf(terminal);
                const hasOwnWrite = Object.hasOwn(terminal, "write");
                const hasOwnShow = Object.hasOwn(terminal, "showCursor");
                const hasOwnHide = Object.hasOwn(terminal, "hideCursor");

                if (!hasOwnWrite && !hasOwnShow && !hasOwnHide && isObjectPrototype(prototype)) {
                    const rawWrite = ensurePrototypePatched(prototype);
                    if (rawWrite !== undefined) {
                        const originalWrite = (data: string): void => {
                            rawWrite.call(terminal, data);
                        };

                        const frame = createActiveFrame(originalWrite);
                        activeFrames.set(terminal, frame);

                        try {
                            predecessor.call(this);
                        } finally {
                            activeFrames.delete(terminal);

                            try {
                                frame.emit(frame.pendingControl);
                            } finally {
                                if (frame.started) originalWrite(END_SYNCHRONIZED_OUTPUT);
                            }
                        }

                        return;
                    }
                }

                const originalWrite = terminal.write.bind(terminal);
                const frame = createActiveFrame(originalWrite);
                const patches: Array<{ dispose(): void }> = [];

                try {
                    patches.push(
                        installLinkedMethodPatch(terminal, "write", () => (data) => {
                            handleSynchronizedWrite(frame, data);
                        }),
                    );

                    for (const method of ["showCursor", "hideCursor"] as const) {
                        if (terminal[method] === undefined) continue;
                        patches.push(
                            installLinkedMethodPatch(
                                terminal,
                                method,
                                (previous) =>
                                    function () {
                                        frame.emit(frame.pendingControl);
                                        frame.pendingControl = "";
                                        frame.startFrame();
                                        previous.call(this);
                                    },
                            ),
                        );
                    }

                    predecessor.call(this);
                } finally {
                    try {
                        frame.emit(frame.pendingControl);
                    } finally {
                        for (const patch of patches.reverse()) patch.dispose();

                        if (frame.started) originalWrite(END_SYNCHRONIZED_OUTPUT);
                    }
                }
            },
    );

    let disposed = false;
    const wrapped: MainScreenSynchronizedOutputHandle = {
        update(next): void {
            if (!disposed) handle.update(next);
        },
        dispose(): void {
            if (disposed) return;

            disposed = true;

            if (synchronizedHandles.get(target) === wrapped) synchronizedHandles.delete(target);
            handle.dispose();

            for (const patch of prototypePatches.reverse()) patch.dispose();
            prototypePatches.length = 0;
            patchedPrototypes.clear();
        },
    };

    synchronizedHandles.set(target, wrapped);

    return wrapped;
}
