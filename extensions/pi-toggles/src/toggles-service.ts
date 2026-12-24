import type {
    ExtensionAPI,
    ExtensionContext,
    Skill,
    ToolInfo,
} from "@earendil-works/pi-coding-agent";
import {
    registerCompactionSelector,
    type CompactionSelectionHandle,
} from "@zigai/pi-extension-internals/compaction-handlers";
import { selectCompactionHandler, selectPreset } from "./preset-selection.ts";
import { PresetSelectionController } from "./preset-selection-controller.ts";
import { ToolReconciler } from "./tool-reconciler.ts";
import type { ExtensionActivationProposal } from "./activation-coordination.ts";
import { buildCapabilityCatalog, LAZY_SEARCH_TOOL_NAME } from "./capability-catalog.ts";
import {
    createCapabilityId,
    isDesiredStateAllowed,
    selectorForCapability,
    selectorKey,
    selectorMatches,
    type Capability,
} from "./capability.ts";
import {
    createPolicyConfiguration,
    mergeProfiles,
    mergePromptFragments,
    type PolicyConfiguration,
    type PolicyScope,
    type SessionPolicy,
} from "./capability-policy.ts";
import {
    ContextFacts,
    type ClearContextInput,
    type RegisterContextKeyInput,
    type SetContextInput,
} from "./context-facts.ts";
import { getReferencedFacts } from "./condition.ts";
import {
    GOAL_POLICY_ACCEPTED_EVENT,
    GOAL_POLICY_RELEASED_EVENT,
    type GoalPolicy,
} from "./goal-policy.ts";
import { decideToolEntryInvocation, rankLazyTools } from "./lazy-tool-search.ts";
import { appendActivePromptFragments, selectPromptReplacement } from "./prompt-fragments.ts";
import { applySkillPolicyToPrompt, decideSkillInvocation } from "./skill-policy.ts";
import {
    resolveCapabilityPolicy,
    type DecisionTrace,
    type EffectiveCapability,
    type PolicyPlan,
} from "./resolve-capability-policy.ts";
import {
    persistSessionPolicy,
    restoreSessionPolicy,
    updateSessionActiveProfile,
    updateSessionOverrides,
} from "./session-policy.ts";
import { SettingsStore, type SettingsWriteResult } from "./settings-store.ts";
import type { DesiredState, PolicyDecision } from "./settings.ts";

export type MutationResult =
    | { readonly status: "applied" }
    | { readonly status: "blocked" | "invalid" | "failed"; readonly message: string };

export type LazyActivationResult = {
    readonly matches: readonly string[];
    readonly added: readonly string[];
};

function sameGoalPolicy(left: GoalPolicy | undefined, right: GoalPolicy): boolean {
    return (
        left?.sessionId === right.sessionId &&
        left.status === right.status &&
        left.disabledTools.length === right.disabledTools.length &&
        left.disabledTools.every((name, index) => name === right.disabledTools[index])
    );
}

function sameProposal(
    left: ExtensionActivationProposal | undefined,
    right: ExtensionActivationProposal,
): boolean {
    return (
        left?.sessionId === right.sessionId &&
        left.decisions.length === right.decisions.length &&
        left.decisions.every((decision, index) => {
            const other = right.decisions[index];
            return (
                other !== undefined &&
                decision.state === other.state &&
                decision.target.kind === other.target.kind &&
                decision.target.name === other.target.name &&
                decision.target.source === other.target.source &&
                decision.target.path === other.target.path
            );
        })
    );
}

// This comparison runs only after discovery or an observed tool transition,
// never on each context/policy event. No catalog/config serialization is used.
function sameCatalog(left: readonly Capability[], right: readonly Capability[]): boolean {
    return (
        left.length === right.length &&
        left.every((entry, index) => {
            const other = right[index];
            return (
                other !== undefined &&
                entry.id === other.id &&
                entry.kind === other.kind &&
                entry.name === other.name &&
                entry.description === other.description &&
                entry.searchText === other.searchText &&
                entry.observedState === other.observedState &&
                entry.exposure === other.exposure &&
                entry.declared === other.declared &&
                entry.supported === other.supported &&
                entry.protected === other.protected &&
                entry.source.source === other.source.source &&
                entry.source.scope === other.source.scope &&
                entry.source.origin === other.source.origin &&
                entry.source.path === other.source.path &&
                entry.source.baseDir === other.source.baseDir
            );
        })
    );
}

function writeResultToMutation(result: SettingsWriteResult): MutationResult {
    return result.status === "saved"
        ? { status: "applied" }
        : { status: result.status, message: result.message };
}

function indexPlanTools(plan: PolicyPlan): ReadonlyMap<string, EffectiveCapability> {
    const tools = new Map<string, EffectiveCapability>();
    for (const entry of plan.capabilities) {
        if (entry.capability.kind === "tool" && !tools.has(entry.capability.name)) {
            tools.set(entry.capability.name, entry);
        }
    }
    return tools;
}

function formatDecisionTraceSource(trace: DecisionTrace): string {
    if (trace.origin === "restriction") return `restriction ${trace.source}`;
    if (trace.origin === "extension-proposal") return `extension proposal ${trace.source}`;
    if (trace.origin === "override") return `${trace.scope} override`;
    if (trace.origin === "profile") return `${trace.scope} profile ${trace.source}`;
    if (trace.origin === "rule-profile") return `${trace.scope} rule profile ${trace.source}`;
    return `${trace.scope} rule ${trace.source}`;
}

export class TogglesService {
    readonly #settingsStore: SettingsStore;
    readonly #facts: ContextFacts;
    readonly #extensionActivationProposals = new Map<string, ExtensionActivationProposal>();
    readonly #runtimeDiagnostics: string[] = [];
    #diagnosticsTruncated = false;
    #sessionPolicy: SessionPolicy;
    #sessionDiagnostics: readonly string[];
    #configuration: PolicyConfiguration;
    #discoveredCatalog: readonly Capability[] = [];
    #catalog: readonly Capability[] = [];
    #catalogRevision = 0;
    #policyRevision = 0;
    #freshnessRevision = 0;
    #planRevision = 0;
    #plannedCatalogRevision = -1;
    #plannedPolicyRevision = -1;
    #plannedFactRevision = -1;
    #plannedFreshnessRevision = -1;
    #skills: readonly Skill[] | undefined;
    #plan: PolicyPlan = {
        capabilities: [],
        activeProfiles: new Set(),
        activePromptFragments: [],
        diagnostics: [],
    };
    #planTools: ReadonlyMap<string, EffectiveCapability> = new Map();
    #planReadDynamicFacts = true;
    #statusPublished = false;
    #lastStatusText: string | undefined;
    #disposed = false;
    readonly #lifetime = new AbortController();
    #goalPolicy: GoalPolicy | undefined;
    readonly #promptBases = new WeakMap<
        object,
        { basePrompt: string; composedBase?: string; output?: string; skills?: readonly Skill[] }
    >();
    readonly #promptPreparation = new WeakMap<object, Promise<void>>();
    #compactionSelection: CompactionSelectionHandle | undefined;
    readonly #presetSelection: PresetSelectionController;
    readonly #toolReconciler: ToolReconciler;

    private readonly pi: ExtensionAPI;
    private readonly ctx: ExtensionContext;

    constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
        this.pi = pi;
        this.ctx = ctx;
        this.#presetSelection = new PresetSelectionController(pi, ctx, {
            isDisposed: () => this.#disposed,
            recordDiagnostics: (...messages) => this.recordDiagnostics(...messages),
        });
        this.#toolReconciler = new ToolReconciler(pi, {
            getPlan: () => this.#plan,
            onTransition: () => this.refreshObservedCatalogAndPlan(),
            isDisposed: () => this.#disposed,
            recordDiagnostics: (...messages) => this.recordDiagnostics(...messages),
        });
        this.#settingsStore = new SettingsStore(ctx);
        const restored = restoreSessionPolicy(ctx);
        this.#sessionPolicy = restored.policy;
        this.#sessionDiagnostics = restored.diagnostics;
        this.#facts = new ContextFacts(ctx.cwd, ctx.isProjectTrusted());
        this.#configuration = this.createConfiguration();
        this.#policyRevision += 1;
        this.updateStaticFacts();
        this.refreshCatalogAndPlan();
    }

    /** Revisions of meaningful inputs; freshness explicitly rechecks dynamic facts. */
    get revisions() {
        return {
            catalog: this.#catalogRevision,
            policy: this.#policyRevision,
            facts: this.#facts.revision,
            freshness: this.#freshnessRevision,
            plan: this.#planRevision,
        };
    }

    get catalog(): readonly Capability[] {
        return this.#catalog;
    }

    get plan(): PolicyPlan {
        return this.#plan;
    }

    get configuration(): PolicyConfiguration {
        return this.#configuration;
    }

    get lazyToolLimit(): number {
        return this.#configuration.defaults.lazyToolLimit;
    }

    get activationCoordinationEnabled(): boolean {
        return this.#configuration.enabled;
    }

    getProfileNames(scope: PolicyScope): readonly string[] {
        const profiles =
            scope === "global"
                ? this.#configuration.global.profiles
                : mergeProfiles(this.#configuration);
        return Object.keys(profiles).sort();
    }

    getActiveProfile(scope: PolicyScope): string | undefined {
        return scope === "session"
            ? this.#configuration.session.activeProfile
            : scope === "project"
              ? this.#configuration.project.activeProfile
              : this.#configuration.global.activeProfile;
    }

    get diagnostics(): readonly string[] {
        const diagnostics = [
            ...new Set([
                ...this.#settingsStore.snapshot.diagnostics,
                ...this.#sessionDiagnostics,
                ...this.#facts.diagnostics,
                ...this.#plan.diagnostics,
                ...this.#runtimeDiagnostics,
            ]),
        ];
        return this.#diagnosticsTruncated
            ? [
                  ...diagnostics,
                  "Additional runtime diagnostics were omitted after the 100-item limit.",
              ]
            : diagnostics;
    }

    async initialize(): Promise<void> {
        await this.refreshGitFacts();
        if (this.#disposed) return;
        // Registrations may arrive while initial asynchronous facts are settling.
        // Initialization is a discovery boundary, not just a fact-plan refresh.
        this.refreshCatalogAndPlan();
        await this.reconcile();
    }

    acceptExtensionActivationProposal(proposal: ExtensionActivationProposal): boolean {
        if (
            this.#disposed ||
            proposal.sessionId !== this.ctx.sessionManager.getSessionId() ||
            !this.activationCoordinationEnabled
        ) {
            return false;
        }
        if (sameProposal(this.#extensionActivationProposals.get(proposal.owner), proposal)) {
            return true;
        }
        this.#extensionActivationProposals.set(proposal.owner, {
            ...proposal,
            decisions: proposal.decisions.map((decision) => ({
                ...decision,
                target: { ...decision.target },
            })),
        });
        this.#policyRevision += 1;
        this.refreshPlan(true);
        // Reconciliation owns its rejection path and is retained by #reconcileTail.
        void this.reconcile();
        return true;
    }

    clearExtensionActivationProposal(owner: string, sessionId: string): boolean {
        if (
            this.#disposed ||
            sessionId !== this.ctx.sessionManager.getSessionId() ||
            !this.#extensionActivationProposals.delete(owner)
        ) {
            return false;
        }
        this.#policyRevision += 1;
        this.refreshPlan(true);
        // Reconciliation owns its rejection path and is retained by #reconcileTail.
        void this.reconcile();
        return true;
    }

    acceptGoalPolicy(policy: GoalPolicy): void {
        if (
            this.#disposed ||
            !this.#configuration.enabled ||
            policy.sessionId !== this.ctx.sessionManager.getSessionId()
        )
            return;
        this.pi.events.emit(GOAL_POLICY_ACCEPTED_EVENT, {
            version: 1,
            sessionId: policy.sessionId,
        });
        if (sameGoalPolicy(this.#goalPolicy, policy)) return;
        this.#goalPolicy = { ...policy, disabledTools: [...policy.disabledTools] };
        this.#policyRevision += 1;
        this.refreshPlan();
        void this.reconcile();
    }

    async settleActivation(): Promise<void> {
        await this.#toolReconciler.settle();
    }

    dispose(): void {
        if (this.#disposed) {
            return;
        }
        this.#disposed = true;
        this.#lifetime.abort();
        this.#compactionSelection?.dispose();
        this.#toolReconciler.restoreAndClear();
        this.#extensionActivationProposals.clear();
        if (this.#goalPolicy !== undefined) {
            this.pi.events.emit(GOAL_POLICY_RELEASED_EVENT, {
                version: 1,
                sessionId: this.#goalPolicy.sessionId,
            });
            this.#goalPolicy = undefined;
        }
        if (this.ctx.mode === "tui") {
            this.ctx.ui.setStatus("pi-toggles", undefined);
        }
    }

    async refresh(prompt?: string): Promise<void> {
        if (this.#disposed) return;
        if (prompt !== undefined) {
            this.#facts.set("prompt.text", prompt);
        }
        this.updateStaticFacts();
        await this.refreshGitFacts();
        if (this.#disposed) return;
        this.refreshCatalogAndPlan();
        await this.reconcile();
    }

    async refreshAfterTurn(): Promise<void> {
        if (this.#disposed) return;
        await this.refreshGitFacts();
        if (this.#disposed) return;
        this.refreshCatalogAndPlan();
        await this.reconcile();
    }

    registerContextKey(input: RegisterContextKeyInput): void {
        if (this.#disposed) return;
        const before = this.#facts.revision;
        this.#facts.registerContextKey(input);
        if (this.#facts.revision === before) {
            this.updateStatus();
            return;
        }
        this.refreshPlan();
    }

    addDiagnostic(message: string): void {
        this.recordDiagnostics(message);
        this.updateStatus();
    }

    setContext(input: SetContextInput): void {
        if (this.#disposed) return;
        if (input.owner === "pi-model-modes" && input.key === "mode.active") {
            this.#presetSelection.noteModeActiveContext();
        }
        const before = this.#facts.revision;
        this.#facts.setContext(input);
        if (this.#facts.revision === before) {
            this.updateStatus();
            return;
        }
        this.refreshPlan();
        void this.reconcile();
    }

    clearContext(input: ClearContextInput): void {
        if (this.#disposed) return;
        const before = this.#facts.revision;
        this.#facts.clearContext(input);
        if (this.#facts.revision === before) return;
        this.refreshPlan();
        void this.reconcile();
    }

    resolveCapability(
        reference: string,
    ):
        | { readonly status: "found"; readonly capability: Capability }
        | { readonly status: "missing"; readonly message: string }
        | { readonly status: "ambiguous"; readonly message: string } {
        const exact = this.#catalog.find((capability) => capability.id === reference);
        if (exact !== undefined) {
            return { status: "found", capability: exact };
        }
        const normalized = reference.replace(/^\//, "");
        const matches = this.#catalog.filter(
            (capability) =>
                capability.name === normalized ||
                `${capability.kind}:${capability.name}` === normalized,
        );
        if (matches.length === 0) {
            return { status: "missing", message: `No capability matches ${reference}.` };
        }
        if (matches.length > 1) {
            return {
                status: "ambiguous",
                message: `Capability ${reference} is ambiguous: ${matches.map((match) => match.id).join(", ")}.`,
            };
        }
        const capability = matches[0];
        return capability === undefined
            ? { status: "missing", message: `No capability matches ${reference}.` }
            : { status: "found", capability };
    }

    getScopedState(capability: Capability, scope: PolicyScope): DesiredState {
        const decisions =
            scope === "session"
                ? this.#sessionPolicy.overrides
                : scope === "project"
                  ? this.#configuration.project.overrides
                  : this.#configuration.global.overrides;
        const matching = decisions.filter((decision) =>
            selectorMatches(decision.target, capability),
        );
        for (let index = matching.length - 1; index >= 0; index -= 1) {
            const decision = matching[index];
            if (decision !== undefined && decision.state !== "inherit") {
                return decision.state;
            }
        }
        return "inherit";
    }

    async setDecisions(
        scope: PolicyScope,
        decisions: readonly PolicyDecision[],
    ): Promise<MutationResult> {
        if (
            decisions.some(
                (decision) =>
                    decision.target.kind === "command" &&
                    decision.target.name === "toggles" &&
                    decision.state !== "inherit",
            )
        ) {
            return { status: "blocked", message: "The /toggles recovery command is protected." };
        }
        const normalizedDecisions = this.normalizeDecisionUpdates(scope, decisions);
        if (scope === "session") {
            this.#sessionPolicy = updateSessionOverrides(this.#sessionPolicy, normalizedDecisions);
            persistSessionPolicy(this.pi, this.#sessionPolicy);
            this.#configuration = this.createConfiguration();
            this.#policyRevision += 1;
            this.refreshCatalogAndPlan();
            await this.reconcile();
            return { status: "applied" };
        }

        const result = await this.#settingsStore.saveOverrides(scope, normalizedDecisions);
        if (result.status !== "saved") {
            return writeResultToMutation(result);
        }
        this.#configuration = this.createConfiguration();
        this.#policyRevision += 1;
        this.refreshCatalogAndPlan();
        await this.reconcile();
        return { status: "applied" };
    }

    private normalizeDecisionUpdates(
        scope: PolicyScope,
        decisions: readonly PolicyDecision[],
    ): readonly PolicyDecision[] {
        const current =
            scope === "session"
                ? this.#sessionPolicy.overrides
                : scope === "project"
                  ? this.#configuration.project.overrides
                  : this.#configuration.global.overrides;
        const updates = new Map<string, PolicyDecision>();
        for (const decision of decisions) {
            const capabilities = this.#catalog.filter((capability) =>
                selectorMatches(decision.target, capability),
            );
            for (const capability of capabilities) {
                for (const existing of current) {
                    if (selectorMatches(existing.target, capability)) {
                        updates.set(selectorKey(existing.target), {
                            target: existing.target,
                            state: "inherit",
                        });
                    }
                }
            }
            if (decision.state !== "inherit") {
                updates.set(selectorKey(decision.target), decision);
            }
        }
        return [...updates.values()];
    }

    async setCapabilityState(
        scope: PolicyScope,
        capability: Capability,
        state: DesiredState,
    ): Promise<MutationResult> {
        if (!isDesiredStateAllowed(capability.kind, state)) {
            return { status: "invalid", message: `${state} is not valid for ${capability.kind}.` };
        }
        if (!capability.supported && state !== "inherit") {
            return {
                status: "blocked",
                message: `Pi does not expose runtime ${capability.kind} control for ${capability.id}.`,
            };
        }
        if (capability.protected && state === "off") {
            return {
                status: "blocked",
                message: `${capability.id} is a protected recovery capability.`,
            };
        }
        return this.setDecisions(scope, [{ target: selectorForCapability(capability), state }]);
    }

    wouldLeaveNoActiveModelTools(
        scope: PolicyScope,
        decisions: readonly PolicyDecision[],
        activeProfile: string | undefined,
    ): boolean {
        const normalized = this.normalizeDecisionUpdates(scope, decisions);
        const current =
            scope === "session"
                ? this.#configuration.session.overrides
                : scope === "project"
                  ? this.#configuration.project.overrides
                  : this.#configuration.global.overrides;
        const overrides = new Map(
            current.map((decision) => [selectorKey(decision.target), decision]),
        );
        for (const decision of normalized) {
            const key = selectorKey(decision.target);
            if (decision.state === "inherit") {
                overrides.delete(key);
            } else {
                overrides.set(key, decision);
            }
        }
        const nextOverrides = [...overrides.values()];
        const session = {
            overrides: scope === "session" ? nextOverrides : this.#configuration.session.overrides,
            ...(scope === "session"
                ? activeProfile === undefined
                    ? {}
                    : { activeProfile }
                : this.#configuration.session.activeProfile === undefined
                  ? {}
                  : { activeProfile: this.#configuration.session.activeProfile }),
        };
        const project = {
            ...this.#configuration.project,
            ...(scope === "project"
                ? { overrides: nextOverrides }
                : { overrides: this.#configuration.project.overrides }),
        };
        if (scope === "project") {
            if (activeProfile === undefined) {
                delete project.activeProfile;
            } else {
                project.activeProfile = activeProfile;
            }
        }
        const global = {
            ...this.#configuration.global,
            ...(scope === "global"
                ? { overrides: nextOverrides }
                : { overrides: this.#configuration.global.overrides }),
        };
        if (scope === "global") {
            if (activeProfile === undefined) {
                delete global.activeProfile;
            } else {
                global.activeProfile = activeProfile;
            }
        }
        const configuration: PolicyConfiguration =
            scope === "session"
                ? {
                      ...this.#configuration,
                      session,
                  }
                : scope === "project"
                  ? {
                        ...this.#configuration,
                        project,
                    }
                  : {
                        ...this.#configuration,
                        global,
                    };
        const plan = resolveCapabilityPolicy(
            this.#catalog,
            configuration,
            this.#facts.resolve,
            this.extensionActivationProposals(),
        );
        const active = new Set(this.pi.getActiveTools());
        for (const entry of plan.capabilities) {
            if (entry.capability.kind !== "tool" || entry.desiredState === "inherit") {
                continue;
            }
            if (entry.effectiveState === "active") {
                active.add(entry.capability.name);
            } else if (entry.effectiveState === "inactive") {
                active.delete(entry.capability.name);
            } else if (entry.effectiveState === "lazy") {
                if (this.#toolReconciler.hasLazyActivated(entry.capability.name)) {
                    active.add(entry.capability.name);
                } else {
                    active.delete(entry.capability.name);
                }
            }
        }
        active.delete(LAZY_SEARCH_TOOL_NAME);
        return active.size === 0;
    }

    async clearScope(scope: PolicyScope): Promise<MutationResult> {
        if (scope === "session") {
            this.#sessionPolicy = { overrides: [] };
            persistSessionPolicy(this.pi, this.#sessionPolicy);
        } else {
            const result = await this.#settingsStore.clearPolicy(scope);
            if (result.status !== "saved") {
                return writeResultToMutation(result);
            }
        }
        this.#presetSelection.resetSelection();
        this.#configuration = this.createConfiguration();
        this.#policyRevision += 1;
        this.updateProfileFact();
        this.refreshCatalogAndPlan();
        await this.reconcile();
        return { status: "applied" };
    }

    getEffectiveCapability(capability: Capability): EffectiveCapability | undefined {
        return this.#plan.capabilities.find((entry) => entry.capability.id === capability.id);
    }

    async setActiveProfile(
        scope: PolicyScope,
        profile: string | undefined,
    ): Promise<MutationResult> {
        const profiles =
            scope === "global"
                ? this.#configuration.global.profiles
                : mergeProfiles(this.#configuration);
        if (profile !== undefined && profiles[profile] === undefined) {
            return { status: "invalid", message: `Profile ${profile} is not defined.` };
        }
        if (scope === "session") {
            this.#sessionPolicy = updateSessionActiveProfile(this.#sessionPolicy, profile);
            persistSessionPolicy(this.pi, this.#sessionPolicy);
        } else {
            const result = await this.#settingsStore.saveActiveProfile(scope, profile);
            if (result.status !== "saved") {
                return writeResultToMutation(result);
            }
        }
        this.#presetSelection.resetSelection();
        this.#configuration = this.createConfiguration();
        this.#policyRevision += 1;
        this.updateProfileFact();
        this.refreshCatalogAndPlan();
        await this.reconcile();
        return { status: "applied" };
    }

    async applyPanelPolicy(
        scope: PolicyScope,
        decisions: readonly PolicyDecision[],
        activeProfile: string | undefined,
    ): Promise<MutationResult> {
        const profileChanged = activeProfile !== this.getActiveProfile(scope);
        const profiles =
            scope === "global"
                ? this.#configuration.global.profiles
                : mergeProfiles(this.#configuration);
        if (
            activeProfile !== undefined &&
            profiles[activeProfile] === undefined &&
            activeProfile !== this.getActiveProfile(scope)
        ) {
            return { status: "invalid", message: `Profile ${activeProfile} is not defined.` };
        }
        const normalized = this.normalizeDecisionUpdates(scope, decisions);
        if (scope === "session") {
            this.#sessionPolicy = updateSessionActiveProfile(
                updateSessionOverrides(this.#sessionPolicy, normalized),
                activeProfile,
            );
            persistSessionPolicy(this.pi, this.#sessionPolicy);
        } else {
            const result = await this.#settingsStore.savePolicy(scope, normalized, activeProfile);
            if (result.status !== "saved") {
                return writeResultToMutation(result);
            }
        }
        if (profileChanged) {
            this.#presetSelection.resetSelection();
        }
        this.#configuration = this.createConfiguration();
        this.#policyRevision += 1;
        this.updateProfileFact();
        this.refreshCatalogAndPlan();
        await this.reconcile();
        return { status: "applied" };
    }

    async activateLazy(query: string, limit: number): Promise<LazyActivationResult> {
        const matches = rankLazyTools(this.#plan, query, limit);
        const added = this.#toolReconciler.activateLazy(matches);
        await this.reconcile();
        return { matches, added };
    }

    getDiscoverableTools(): ToolInfo[] {
        this.refreshCatalogAndPlan();
        return this.pi.getAllTools().filter((tool) => this.canDiscoverTool(tool.name));
    }

    private canDiscoverTool(name: string): boolean {
        const entry = this.#planTools.get(name);
        return (
            entry !== undefined &&
            entry.capability.exposure !== "hidden" &&
            (entry.desiredState === "inherit" ||
                entry.effectiveState === "active" ||
                entry.effectiveState === "lazy")
        );
    }

    activateDiscoveredTools(names: readonly string[]): void {
        const allowed = names.filter((name) => this.canDiscoverTool(name));
        const lazyNames = this.#plan.capabilities
            .filter(
                (entry) =>
                    entry.capability.kind === "tool" &&
                    entry.effectiveState === "lazy" &&
                    allowed.includes(entry.capability.name),
            )
            .map((entry) => entry.capability.name);
        this.#toolReconciler.activateLazy(lazyNames);
        this.pi.setActiveTools(allowed);
        this.refreshCatalogAndPlan();
    }

    checkToolInvocation(
        name: string,
    ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
        this.ensureCurrentPlan();
        return decideToolEntryInvocation(
            this.#planTools.get(name),
            name,
            this.#toolReconciler.lazyActivated,
        );
    }

    checkSkillInvocation(text: string): ReturnType<typeof decideSkillInvocation> {
        return decideSkillInvocation(this.#plan, text);
    }

    explain(capability: Capability): string {
        const entry = this.#plan.capabilities.find(
            (candidate) => candidate.capability.id === capability.id,
        );
        if (entry === undefined) {
            return `Capability ${capability.id} is not in the current policy plan.`;
        }
        let modelSelection = "preset at next agent start";
        if (this.#presetSelection.isManualModel) modelSelection = "manual";
        const preset = this.#presetSelection.preset;
        const lines = [
            `Preset: ${preset?.name ?? "none"} (${preset?.reason ?? "no matching selection"})`,
            `Model selection: ${modelSelection}`,
            `Compaction handler: ${selectCompactionHandler(this.#configuration, this.#facts.resolve) ?? "automatic"}`,
            `Capability: ${capability.id}`,
            `Observed: ${capability.observedState}`,
            ...(capability.exposure === undefined
                ? []
                : [
                      `Exposure: ${capability.exposure}`,
                      `Declared: ${capability.declared ? "yes" : "no"}`,
                  ]),
            `Desired: ${entry.desiredState}`,
            `Effective: ${entry.effectiveState}`,
            `Supported: ${capability.supported ? "yes" : "no"}`,
            "",
            "Decision trace:",
        ];
        if (capability.kind === "system-fragment") {
            const fragment = mergePromptFragments(this.#configuration).find(
                (candidate) => candidate.fragment.id === capability.name,
            );
            const replacement = selectPromptReplacement(this.#plan.activePromptFragments);
            lines.push(
                `  prompt operation: ${fragment?.fragment.operation ?? "append"}; selected replacement: ${replacement?.fragment.id ?? "none"}`,
            );
            const active = this.#plan.activePromptFragments.find(
                (candidate) => candidate.fragment.id === capability.name,
            );
            lines.push(`  activated by: ${active?.activatedBy.join(", ") ?? "inactive"}`);
        }
        if (entry.trace.length === 0) {
            lines.push("  inherited from Pi runtime");
        } else {
            for (const trace of entry.trace.slice(0, 100)) {
                lines.push(
                    `  ${formatDecisionTraceSource(trace)}: ${trace.state}${trace.selected ? " <- winner" : ` (${trace.reason ?? "shadowed"})`}`,
                );
            }
            if (entry.trace.length > 100) {
                lines.push(`  … ${entry.trace.length - 100} additional decisions omitted.`);
            }
        }
        return lines.join("\n");
    }

    preparePrompt(prompt: string | undefined, options: object): Promise<void> {
        this.#presetSelection.notePromptStarted();
        const prepared = this.#promptPreparation.get(options);
        if (prepared !== undefined) return prepared;
        const operation = (async () => {
            this.#facts.set("prompt.text", prompt);
            await this.refresh();
            await this.applyPreset();
            await this.settleActivation();
            if (!this.#disposed) {
                const active = this.pi.getActiveTools();
                const tools = this.pi.getAllTools().filter((tool) => active.includes(tool.name));
                // Keep the host's promptSnippet map intact, including inactive tools that
                // may be activated later. Tools without snippets must remain omitted.
                Object.assign(options, {
                    selectedTools: active,
                    toolGuidelines: Object.fromEntries(
                        tools.map((tool) => [tool.name, tool.promptGuidelines ?? []]),
                    ),
                });
            }
        })();
        this.#promptPreparation.set(options, operation);
        void operation.catch(() => {
            if (this.#promptPreparation.get(options) === operation) {
                this.#promptPreparation.delete(options);
            }
        });
        return operation;
    }

    promptComposer(
        basePrompt: string,
        options: object,
        skills?: readonly Skill[],
    ): { basePrompt: string; compose: (prompt: string) => Promise<string> } {
        const turn = this.#promptBases.get(options) ?? { basePrompt };
        this.#promptBases.set(options, turn);
        if (skills !== undefined) turn.skills = skills;
        let unownedPrefix = "";
        let unownedSuffix = "";
        if (turn.output !== undefined) {
            const previousOutputIndex = basePrompt.indexOf(turn.output);
            if (previousOutputIndex >= 0) {
                unownedPrefix = basePrompt.slice(0, previousOutputIndex);
                unownedSuffix = basePrompt.slice(previousOutputIndex + turn.output.length);
            }
        }
        const withoutOwnedComposition = (prompt: string): string => {
            const { output, composedBase } = turn;
            if (output === undefined || composedBase === undefined) return prompt;
            if (prompt.includes(output)) {
                return prompt.replace(output, () => composedBase);
            }
            if (output.startsWith(composedBase)) {
                const appended = output.slice(composedBase.length);
                if (appended.length > 0) return prompt.replace(appended, "");
            }
            return prompt;
        };
        return {
            basePrompt: withoutOwnedComposition(basePrompt),
            compose: async (prompt) => {
                let composedBase = withoutOwnedComposition(prompt);
                const replacing =
                    selectPromptReplacement(this.#plan.activePromptFragments) !== undefined;
                if (replacing) {
                    if (unownedPrefix.length > 0 && composedBase.startsWith(unownedPrefix)) {
                        composedBase = composedBase.slice(unownedPrefix.length);
                    }
                    if (unownedSuffix.length > 0 && composedBase.endsWith(unownedSuffix)) {
                        composedBase = composedBase.slice(0, -unownedSuffix.length);
                    }
                }
                let output: string;
                try {
                    output = await this.buildSystemPrompt(
                        composedBase,
                        turn.skills ?? this.#skills ?? [],
                    );
                } catch (cause: unknown) {
                    if (!this.#disposed) this.ctx.abort();
                    throw cause;
                }
                turn.composedBase = composedBase;
                turn.output = output;
                if (replacing) return `${unownedPrefix}${output}${unownedSuffix}`;
                return output;
            },
        };
    }

    getModelRole(role: string): ReturnType<PresetSelectionController["getModelRole"]> {
        return this.#presetSelection.getModelRole(role);
    }

    noteModelSelection(): void {
        this.#presetSelection.noteModelSelection();
    }

    applyPreset(): Promise<void> {
        return this.#presetSelection.applyPreset();
    }

    async buildSystemPrompt(basePrompt: string, skills: readonly Skill[]): Promise<string> {
        this.#skills = [...skills];
        this.ensureCurrentPlan();
        const skillFilteredPrompt = applySkillPolicyToPrompt(basePrompt, skills, this.#plan);
        if (this.#plan.activePromptFragments.length === 0) {
            return skillFilteredPrompt;
        }
        const snapshot = this.#settingsStore.snapshot;
        const result = await appendActivePromptFragments(
            skillFilteredPrompt,
            this.#plan.activePromptFragments,
            {
                cwd: this.ctx.cwd,
                projectTrusted: this.ctx.isProjectTrusted(),
                globalConfigPath: snapshot.loaded.globalConfigPath,
                ...(snapshot.loaded.projectConfigPath === undefined
                    ? {}
                    : { projectConfigPath: snapshot.loaded.projectConfigPath }),
            },
        );
        this.recordDiagnostics(...result.diagnostics);
        return result.prompt;
    }

    statusText(): string | undefined {
        const changed = this.#plan.capabilities.filter(
            (entry) => entry.desiredState !== "inherit" && entry.effectiveState !== "unsupported",
        );
        const lazyCount = changed.filter((entry) => entry.effectiveState === "lazy").length;
        const offCount = changed.filter((entry) => entry.effectiveState === "inactive").length;
        const tailoredSkillCount = changed.filter(
            (entry) => entry.effectiveState === "name-only" || entry.effectiveState === "user-only",
        ).length;
        if (this.diagnostics.length > 0) {
            return `toggles: ${this.diagnostics.length} diagnostic${this.diagnostics.length === 1 ? "" : "s"}`;
        }
        if (changed.length === 0) {
            return undefined;
        }
        return `toggles: ${offCount} off, ${lazyCount} lazy, ${tailoredSkillCount} tailored`;
    }

    updateStatus(): void {
        if (this.#disposed || this.ctx.mode !== "tui") {
            return;
        }
        let text: string | undefined;
        if (this.#configuration.defaults.showStatus) text = this.statusText();
        if (this.#statusPublished && this.#lastStatusText === text) return;
        this.#statusPublished = true;
        this.#lastStatusText = text;
        this.ctx.ui.setStatus("pi-toggles", text);
    }

    private createConfiguration(): PolicyConfiguration {
        const snapshot = this.#settingsStore.snapshot;
        return createPolicyConfiguration({
            resolved: snapshot.resolved,
            globalDocument: snapshot.globalDocument,
            projectDocument: snapshot.projectDocument,
            session: this.#sessionPolicy,
        });
    }

    private updateStaticFacts(): void {
        this.#facts.updateProject(this.ctx.cwd, this.ctx.isProjectTrusted());
        this.#facts.set("session.mode", this.ctx.mode);
        this.#facts.set("session.name", this.pi.getSessionName());
        this.#facts.set(
            "session.persisted",
            this.ctx.sessionManager.getSessionFile() !== undefined,
        );
        this.#facts.set("os.platform", process.platform);
        this.#facts.set("model.provider", this.ctx.model?.provider);
        this.#facts.set("model.id", this.ctx.model?.id);
        this.#facts.set("model.reasoning", this.ctx.model?.reasoning);
        this.#facts.set("thinking.level", this.pi.getThinkingLevel());
        this.updateProfileFact();
    }

    private updateProfileFact(): void {
        const activeProfile =
            this.#sessionPolicy.activeProfile ??
            this.#configuration.project.activeProfile ??
            this.#configuration.global.activeProfile;
        this.#facts.set("profile.active", activeProfile);
    }

    private async refreshGitFacts(): Promise<void> {
        const referencedFacts = this.getReferencedFacts();
        if (![...referencedFacts].some((fact) => fact.startsWith("project.git"))) {
            this.#facts.set("project.gitRepository", undefined);
            this.#facts.set("project.gitBranch", undefined);
            this.#facts.set("project.gitDirty", undefined);
            return;
        }
        if (!this.ctx.isProjectTrusted()) {
            this.#facts.set("project.gitRepository", undefined);
            this.#facts.set("project.gitBranch", undefined);
            this.#facts.set("project.gitDirty", undefined);
            return;
        }
        const repository = await this.pi.exec("git", ["rev-parse", "--is-inside-work-tree"], {
            cwd: this.ctx.cwd,
            timeout: 2_000,
            signal: this.#lifetime.signal,
        });
        if (this.#disposed) return;
        const isRepository = repository.code === 0 && repository.stdout.trim() === "true";
        this.#facts.set("project.gitRepository", isRepository);
        if (!isRepository) {
            this.#facts.set("project.gitBranch", undefined);
            this.#facts.set("project.gitDirty", undefined);
            return;
        }
        const [branch, status] = await Promise.all([
            this.pi.exec("git", ["branch", "--show-current"], {
                cwd: this.ctx.cwd,
                timeout: 2_000,
                signal: this.#lifetime.signal,
            }),
            this.pi.exec("git", ["status", "--porcelain"], {
                cwd: this.ctx.cwd,
                timeout: 2_000,
                signal: this.#lifetime.signal,
            }),
        ]);
        if (this.#disposed) return;
        this.#facts.set("project.gitBranch", branch.code === 0 ? branch.stdout.trim() : undefined);
        this.#facts.set(
            "project.gitDirty",
            status.code === 0 ? status.stdout.trim().length > 0 : undefined,
        );
    }

    private getReferencedFacts(): ReadonlySet<string> {
        const facts = new Set<string>();
        for (const layer of [this.#configuration.global, this.#configuration.project]) {
            for (const rule of layer.rules) {
                for (const fact of getReferencedFacts(rule.when)) {
                    facts.add(fact);
                }
            }
            for (const fragment of layer.promptFragments) {
                if (fragment.when === undefined) {
                    continue;
                }
                for (const fact of getReferencedFacts(fragment.when)) {
                    facts.add(fact);
                }
            }
        }
        return facts;
    }

    private updateCatalog(catalog: readonly Capability[]): void {
        if (sameCatalog(this.#catalog, catalog)) return;
        this.#catalog = catalog;
        this.#catalogRevision += 1;
    }

    /** Explicit freshness boundary: discover external registrations/metadata and
     * re-evaluate dynamic file/env facts even when declarations are identical. */
    private refreshCatalogAndPlan(): void {
        this.#freshnessRevision += 1;
        this.discoverCatalog();
        this.refreshPlan(true);
    }

    // Rescans registrations but re-evaluates only when a tracked input changed.
    // A plan that read environment or file-system facts is always re-evaluated,
    // because those facts change without a revision.
    private ensureCurrentPlan(): void {
        if (this.#planReadDynamicFacts) {
            this.refreshCatalogAndPlan();
            return;
        }
        this.discoverCatalog();
        this.refreshPlan(true);
        this.updateStatus();
    }

    private discoverCatalog(): void {
        this.#discoveredCatalog = buildCapabilityCatalog({
            tools: this.pi.getAllTools(),
            activeToolNames: new Set(this.pi.getActiveTools()),
            commands: this.pi.getCommands(),
            ...(this.#skills === undefined ? {} : { skills: this.#skills }),
            promptFragments: mergePromptFragments(this.#configuration),
        });
    }

    /** Reconciliation changes declarations, not tool descriptions/schemas. */
    private refreshObservedCatalogAndPlan(): void {
        const active = new Set(this.pi.getActiveTools());
        this.#discoveredCatalog = this.#discoveredCatalog.map((capability) => {
            if (capability.kind !== "tool") return capability;
            const declared = active.has(capability.name);
            let observedState: Capability["observedState"] = "inactive";
            if (capability.exposure === "hidden") observedState = "unavailable";
            else if (
                declared ||
                capability.exposure === "codemode" ||
                capability.exposure === "deferred"
            )
                observedState = "active";
            if (declared === capability.declared && observedState === capability.observedState)
                return capability;
            return { ...capability, declared, observedState };
        });
        this.refreshPlan(true);
    }

    private refreshPlan(updateUnavailable = false): void {
        if (updateUnavailable)
            this.updateCatalog(this.addUnavailableOverrides(this.#discoveredCatalog));
        if (
            this.#plannedCatalogRevision === this.#catalogRevision &&
            this.#plannedPolicyRevision === this.#policyRevision &&
            this.#plannedFactRevision === this.#facts.revision &&
            this.#plannedFreshnessRevision === this.#freshnessRevision
        )
            return;
        this.#plannedCatalogRevision = this.#catalogRevision;
        this.#plannedPolicyRevision = this.#policyRevision;
        this.#plannedFreshnessRevision = this.#freshnessRevision;
        this.#planRevision += 1;
        if (this.#configuration.enabled && !this.#disposed) {
            this.#compactionSelection ??= registerCompactionSelector(this.pi, "pi-toggles", () =>
                selectCompactionHandler(this.#configuration, this.#facts.resolve),
            );
        } else {
            this.#compactionSelection?.dispose();
            this.#compactionSelection = undefined;
        }
        const facts = this.#facts.planResolver();
        const preset = selectPreset(this.#configuration, facts.resolve);
        this.#presetSelection.setPreset(preset);
        this.#facts.set("preset.active", preset?.name ?? null);
        this.#plannedFactRevision = this.#facts.revision;
        const plan = resolveCapabilityPolicy(
            this.#catalog,
            this.#configuration,
            facts.resolve,
            this.extensionActivationProposals(),
        );
        this.#planReadDynamicFacts = facts.readDynamicFacts();
        let restrictions: readonly string[] = [];
        if (this.#goalPolicy?.status === "active") restrictions = this.#goalPolicy.disabledTools;
        this.#plan = {
            ...plan,
            capabilities: plan.capabilities.map((entry) => {
                if (
                    entry.capability.kind !== "tool" ||
                    entry.capability.protected ||
                    !entry.capability.supported ||
                    entry.capability.observedState === "unavailable" ||
                    !restrictions.includes(entry.capability.name)
                )
                    return entry;
                const winner: DecisionTrace = {
                    scope: "extension",
                    origin: "restriction",
                    source: "pi-goal active",
                    state: "off",
                    selected: true,
                };
                return {
                    ...entry,
                    desiredState: "off",
                    effectiveState: "inactive",
                    winner,
                    trace: [
                        winner,
                        ...entry.trace.map((trace) => ({
                            ...trace,
                            selected: false,
                            reason: "Goal restriction",
                        })),
                    ],
                };
            }),
        };
        this.#planTools = indexPlanTools(this.#plan);
        this.updateStatus();
    }

    private addUnavailableOverrides(discovered: readonly Capability[]): readonly Capability[] {
        const scopedDecisions = [
            ...this.extensionActivationProposals().flatMap((proposal) =>
                proposal.decisions.map((decision) => ({
                    decision,
                    scope: "temporary" as const,
                })),
            ),
            ...this.#configuration.session.overrides.map((decision) => ({
                decision,
                scope: "temporary" as const,
            })),
            ...this.#configuration.project.overrides.map((decision) => ({
                decision,
                scope: "project" as const,
            })),
            ...this.#configuration.global.overrides.map((decision) => ({
                decision,
                scope: "user" as const,
            })),
        ];
        const unavailable: Capability[] = [];
        for (const { decision, scope } of scopedDecisions) {
            if (discovered.some((capability) => selectorMatches(decision.target, capability))) {
                continue;
            }
            const name = decision.target.name;
            if (name === undefined) {
                continue;
            }
            const source = {
                source: decision.target.source ?? "unresolved",
                scope,
                origin: "top-level" as const,
                path: decision.target.path ?? `<unresolved:${name}>`,
            };
            const id = createCapabilityId(decision.target.kind, name, source);
            if (unavailable.some((capability) => capability.id === id)) {
                continue;
            }
            unavailable.push({
                id,
                kind: decision.target.kind,
                name,
                description: "Policy target is unavailable in the current Pi runtime",
                source,
                observedState: "unavailable",
                supported: false,
                protected: false,
            });
        }
        // Discovered catalogs are already sorted by the same key.
        if (unavailable.length === 0) return discovered;
        return [...discovered, ...unavailable].sort((left, right) =>
            `${left.kind}:${left.name}:${left.source.source}`.localeCompare(
                `${right.kind}:${right.name}:${right.source.source}`,
            ),
        );
    }

    private extensionActivationProposals(): readonly ExtensionActivationProposal[] {
        return [...this.#extensionActivationProposals.values()].sort((left, right) =>
            left.owner.localeCompare(right.owner),
        );
    }

    private reconcile(): Promise<void> {
        return this.#toolReconciler.reconcile();
    }

    private recordDiagnostics(...messages: readonly string[]): void {
        for (const message of messages) {
            if (this.#runtimeDiagnostics.includes(message)) {
                continue;
            }
            if (this.#runtimeDiagnostics.length >= 100) {
                this.#diagnosticsTruncated = true;
                return;
            }
            this.#runtimeDiagnostics.push(message);
        }
    }
}
