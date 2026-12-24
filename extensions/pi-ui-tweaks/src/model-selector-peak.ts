import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
    PHYSICAL_MODEL_ID,
    installLinkedMethodPatch,
    reportExtensionDiagnostic,
} from "@zigai/pi-extension-internals";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { openRouterRoute, openRouterSchedule } from "./openrouter-peak.ts";
import { eligiblePeakRule } from "./peak-rule-eligibility.ts";
import { peakCountdown } from "./model-peak-schedule.ts";
import type { PeakHoliday, PeakRule } from "./settings-input.ts";

const PATCH = Symbol.for("zigai.pi-ui-tweaks.model-selector-peak");

type Config = {
    readonly offPeakRules: readonly PeakRule[];
    readonly deepseekHolidayCalendar: readonly PeakHoliday[];
};

type Handle = { update(config: Config): void; dispose(): void };

type Target = {
    filteredModels?: unknown;
    selectedIndex?: unknown;
    listContainer?: { children?: unknown };
    tui?: { requestRender(): void };
    closed?: boolean;
    updateList(): void;
    dispose(): void;
    [PATCH]?: Handle;
};

const targetMethodsSchema = Type.Object({
    updateList: Type.Function([], Type.Unknown()),
    dispose: Type.Function([], Type.Unknown()),
});

const renderableSchema = Type.Object({
    render: Type.Function([Type.Number()], Type.Unknown()),
});

type ModelIdentity = { readonly provider: string; readonly id: string };
type SelectedModel = ModelIdentity & { readonly raw: ModelIdentity };

function hasMethods(value: unknown): value is Target {
    return Value.Check(targetMethodsSchema, value);
}

function isString(value: unknown): value is string {
    return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(isString);
}

function isPlainObject(value: unknown): value is object {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModelIdentity(value: unknown): value is ModelIdentity {
    return (
        isPlainObject(value) &&
        "provider" in value &&
        isString(value.provider) &&
        "id" in value &&
        isString(value.id)
    );
}

function selectedModel(target: Target): SelectedModel | undefined {
    const models = target.filteredModels;
    const index = target.selectedIndex;
    if (!Array.isArray(models) || !isFiniteNumber(index)) return undefined;

    const item: unknown = models[index];
    if (!isPlainObject(item) || !("model" in item)) return undefined;

    const model = item.model;
    if (!isModelIdentity(model)) return undefined;

    let id = model.id;
    if (PHYSICAL_MODEL_ID in model) {
        const physicalId = model[PHYSICAL_MODEL_ID];
        if (isString(physicalId)) id = physicalId;
    }

    return { provider: model.provider, id, raw: model };
}

function selectedRule(model: SelectedModel | undefined, config: Config): PeakRule | undefined {
    if (model === undefined) return undefined;

    const rules = config.offPeakRules.filter(
        (rule) => rule.provider === model.provider && rule.model === model.id,
    );
    if (rules.length !== 1 || !eligiblePeakRule(rules[0])) return undefined;
    return rules[0];
}

function indexHolidayCalendar(
    calendar: readonly PeakHoliday[],
): ReadonlyMap<string, boolean | undefined> {
    const holidays = new Map<string, boolean | undefined>();
    for (const entry of calendar) {
        // Duplicate dates are ambiguous, so they make the date unknown.
        if (holidays.has(entry.date)) holidays.set(entry.date, undefined);
        else holidays.set(entry.date, entry.holiday);
    }

    return holidays;
}

function label(
    holidays: ReadonlyMap<string, boolean | undefined>,
    schedule: Exclude<PeakRule["schedule"], "or">,
): string | undefined {
    return peakCountdown(schedule, new Date(), (date) => holidays.get(date));
}

// oxlint-disable-next-line antislop/no-unknown-returns -- The fetch result is parsed by the OpenRouter boundary adapter.
async function fetchOpenRouterMetadata(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok) return undefined;
    return response.json();
}

/** Decorate only the selected physical model and own one timer per open picker. */
export function installModelSelectorPeakPatch(
    config: Config,
    getTheme: () => { fg(color: string, text: string): string } | undefined,
    // oxlint-disable-next-line antislop/no-object-parameters -- Unstable private host prototype.
    providedTarget?: object | null,
    fetchMetadata = fetchOpenRouterMetadata,
): Handle {
    // oxlint-disable-next-line antislop/no-object-parameters -- Unstable private host prototype.
    let target: object | null = ModelSelectorComponent.prototype;
    if (providedTarget !== undefined) target = providedTarget;

    if (!hasMethods(target)) {
        reportExtensionDiagnostic(
            "[pi-ui-tweaks] model picker peak patch unavailable; Pi internals may have changed",
        );

        return { update() {}, dispose() {} };
    }

    if (target[PATCH]) {
        target[PATCH].update(config);
        return target[PATCH];
    }

    let current = config;
    let holidays = indexHolidayCalendar(config.deepseekHolidayCalendar);
    let disposed = false;
    const timers = new Map<Target, ReturnType<typeof setTimeout>>();
    const childLabels = new WeakMap<object, string | undefined>();
    const wrappedChildren = new WeakSet();
    const requests = new Map<
        Target,
        {
            key: string;
            controller: AbortController;
            expires: number;
            schedule?: "deepseek-reseller" | "ali-deepseek";
        }
    >();
    const clearRequest = (instance: Target): void => {
        requests.get(instance)?.controller.abort();
        requests.delete(instance);
    };

    const stop = (instance: Target): void => {
        const timer = timers.get(instance);
        if (timer !== undefined) clearTimeout(timer);
        timers.delete(instance);
    };

    const listPatch = installLinkedMethodPatch(
        target,
        "updateList",
        (predecessor) =>
            function (this: Target): void {
                predecessor.call(this);
                stop(this);

                if (
                    disposed ||
                    this.closed === true ||
                    this.listContainer === undefined ||
                    this.tui === undefined
                )
                    return;

                const model = selectedModel(this);
                const rule = selectedRule(model, current);
                if (rule === undefined) {
                    clearRequest(this);
                    return;
                }

                let schedule: Exclude<PeakRule["schedule"], "or"> | undefined;
                if (rule.schedule === "or") {
                    const route = openRouterRoute(model?.raw);
                    if (route !== undefined) {
                        const key = `${route.model}:${route.tag}`;
                        let request = requests.get(this);
                        if (request?.key !== key || request.expires <= Date.now()) {
                            clearRequest(this);

                            const controller = new AbortController();
                            request = { key, controller, expires: Date.now() + 60_000 };
                            requests.set(this, request);

                            const owned = request;
                            const url = `https://openrouter.ai/api/v1/models/${route.model}/endpoints`;

                            void fetchMetadata(url, controller.signal)
                                .then((body) => openRouterSchedule(body, route))
                                .catch(() => undefined)
                                .then((result) => {
                                    if (
                                        disposed ||
                                        this.closed === true ||
                                        requests.get(this) !== owned
                                    )
                                        return;

                                    owned.schedule = result;

                                    if (result !== undefined) {
                                        this.updateList();
                                        this.tui?.requestRender();
                                    }
                                });
                        }

                        schedule = request.schedule;
                    } else clearRequest(this);
                } else {
                    clearRequest(this);
                    schedule = rule.schedule;
                }

                let value: string | undefined;
                if (schedule !== undefined) value = label(holidays, schedule);

                const theme = getTheme();
                const models = this.filteredModels;
                const selected = this.selectedIndex;
                const children = this.listContainer.children;

                if (
                    value !== undefined &&
                    theme !== undefined &&
                    Array.isArray(models) &&
                    isFiniteNumber(selected) &&
                    selected >= 0 &&
                    selected < models.length &&
                    Array.isArray(children)
                ) {
                    const start = Math.max(0, Math.min(selected - 5, models.length - 10));
                    const child: unknown = children[selected - start];
                    if (Value.Check(renderableSchema, child)) {
                        childLabels.set(child, value);

                        if (!wrappedChildren.has(child)) {
                            wrappedChildren.add(child);
                            const render = child.render;

                            child.render = function (width: number): string[] {
                                const result: unknown = render.call(this, width);
                                if (!isStringArray(result)) return [];

                                const activeValue = childLabels.get(child);
                                if (disposed || activeValue === undefined) return result;

                                const lines: string[] = [...result];
                                const first = lines[0];
                                if (first === undefined || lines.length !== 1) return lines;

                                const row = first.trimEnd();
                                const suffix = `  ${activeValue}`;
                                if (visibleWidth(row) + visibleWidth(suffix) > width) return lines;

                                let color = "muted";
                                if (activeValue.startsWith("off-peak")) color = "success";
                                lines[0] = `${row}  ${theme.fg(color, activeValue)}`;
                                return lines;
                            };
                        }
                    }
                }

                const delayMs = 60_000 - (Date.now() % 60_000);
                const timer = setTimeout(() => {
                    timers.delete(this);

                    if (disposed || this.closed === true) return;

                    this.updateList();
                    this.tui?.requestRender();
                }, delayMs);

                timer.unref();
                timers.set(this, timer);
            },
    );
    const disposePatch = installLinkedMethodPatch(
        target,
        "dispose",
        (predecessor) =>
            function (this: Target): void {
                stop(this);
                clearRequest(this);
                predecessor.call(this);
            },
    );
    const handle: Handle = {
        update(next) {
            if (disposed) return;

            current = next;
            holidays = indexHolidayCalendar(next.deepseekHolidayCalendar);
        },
        dispose() {
            if (disposed) return;

            disposed = true;

            for (const instance of timers.keys()) stop(instance);

            for (const instance of requests.keys()) clearRequest(instance);
            disposePatch.dispose();
            listPatch.dispose();

            if (target[PATCH] === handle) delete target[PATCH];
        },
    };

    target[PATCH] = handle;
    return handle;
}
