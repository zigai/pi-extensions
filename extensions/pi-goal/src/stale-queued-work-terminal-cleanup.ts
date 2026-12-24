import {
  agentEndMessagesIncludeQueuedGoalWork,
  pendingStaleQueuedGoalWorkIdsFromMessages,
} from "./queued-goal-work.ts";
import type {
  AgentEndMessage,
  AgentEndObligation,
  ObservingTurnState,
  StaleQueuedWorkState,
  TerminalObligationPhase,
} from "./stale-queued-work-types.ts";

export type AbortingAgentEndConsumption = {
  consumedActive: boolean;
  consumedOlder: boolean;
  activePending: boolean;
};

type ConsumptionResult = {
  consumed: boolean;
  consumedOlder: boolean;
  consumedActive: boolean;
};

function isStaleTerminalAssistantMessage(message: { role: string; stopReason?: string }): boolean {
  return (
    message.role === "assistant" &&
    (message.stopReason === "aborted" ||
      message.stopReason === "stop" ||
      message.stopReason === "error")
  );
}

function matchesAnonymousStaleAgentEnd(messages: AgentEndMessage[]): boolean {
  if (agentEndMessagesIncludeQueuedGoalWork(messages)) {
    return false;
  }

  return messages.some(isStaleTerminalAssistantMessage);
}

function pendingGoalIdsFromObligations(obligations: readonly AgentEndObligation[]): Set<string> {
  const goalIds = new Set<string>();
  for (const obligation of obligations) {
    for (const goalId of obligation.goalIds) {
      goalIds.add(goalId);
    }
  }

  return goalIds;
}

function isSubsetOfSet(values: readonly string[], superset: ReadonlySet<string>): boolean {
  for (const value of values) {
    if (!superset.has(value)) {
      return false;
    }
  }

  return true;
}

function obligationMatchesAnyGoal(
  obligation: AgentEndObligation,
  matchedGoalIds: ReadonlySet<string>,
): boolean {
  for (const goalId of obligation.goalIds) {
    if (matchedGoalIds.has(goalId)) {
      return true;
    }
  }

  return false;
}

function emptyConsumptionResult(): ConsumptionResult {
  return { consumed: false, consumedOlder: false, consumedActive: false };
}

function recordConsumedObligation(result: ConsumptionResult, obligation: AgentEndObligation): void {
  result.consumed = true;
  result.consumedOlder ||= obligation.phase === "older";
  result.consumedActive ||= obligation.phase === "active";
}

function consumeObligationAt(
  obligations: AgentEndObligation[],
  index: number,
): AgentEndObligation | null {
  const [obligation] = obligations.splice(index, 1);
  return obligation ?? null;
}

function consumeGoalBearingTerminal(
  obligations: AgentEndObligation[],
  matchedGoalIds: readonly string[],
  phaseOrder: readonly TerminalObligationPhase[],
): ConsumptionResult {
  const result = emptyConsumptionResult();
  const remainingGoalIds = new Set(matchedGoalIds);

  for (const phase of phaseOrder) {
    for (let index = 0; index < obligations.length;) {
      const obligation = obligations[index]!;
      if (
        obligation.phase !== phase ||
        remainingGoalIds.size === 0 ||
        !obligationMatchesAnyGoal(obligation, remainingGoalIds)
      ) {
        index += 1;
        continue;
      }

      const consumed = consumeObligationAt(obligations, index);
      if (consumed) {
        recordConsumedObligation(result, consumed);

        for (const goalId of consumed.goalIds) {
          remainingGoalIds.delete(goalId);
        }
      }

      if (remainingGoalIds.size === 0) {
        return result;
      }
    }
  }

  return result;
}

function consumeAnonymousTerminal(
  obligations: AgentEndObligation[],
  phaseOrder: readonly TerminalObligationPhase[],
  options: { consumeFallbackPhase?: boolean } = {},
): ConsumptionResult {
  const result = emptyConsumptionResult();
  const fallbackPhase = options.consumeFallbackPhase ? phaseOrder.at(-1) : undefined;

  for (const phase of phaseOrder) {
    for (let index = 0; index < obligations.length; index += 1) {
      const obligation = obligations[index]!;
      const matchesAnonymous = obligation.acceptsAnonymous || phase === fallbackPhase;
      if (obligation.phase !== phase || !matchesAnonymous) {
        continue;
      }

      const consumed = consumeObligationAt(obligations, index);
      if (consumed) {
        recordConsumedObligation(result, consumed);
      }

      return result;
    }
  }

  return result;
}

export class TerminalCleanup {
  private readonly pendingTurnEndIndexes: Set<number>;
  private pendingAgentEndObligations: AgentEndObligation[];

  constructor(
    pendingTurnEndIndexes: Set<number> = new Set(),
    pendingAgentEndObligations: AgentEndObligation[] = [],
  ) {
    this.pendingTurnEndIndexes = pendingTurnEndIndexes;
    this.pendingAgentEndObligations = pendingAgentEndObligations;
  }

  hasPending(): boolean {
    return this.pendingTurnEndIndexes.size > 0 || this.pendingAgentEndObligations.length > 0;
  }

  clone(): TerminalCleanup {
    return new TerminalCleanup(
      new Set(this.pendingTurnEndIndexes),
      this.pendingAgentEndObligations.map((obligation) => ({
        goalIds: new Set(obligation.goalIds),
        acceptsAnonymous: obligation.acceptsAnonymous,
        phase: obligation.phase,
      })),
    );
  }

  noteTurnEnd(currentTurnIndex: number | null): void {
    if (currentTurnIndex !== null) {
      this.pendingTurnEndIndexes.add(currentTurnIndex);
    }
  }

  consumeTurnEnd(turnIndex: number | null): boolean {
    if (turnIndex === null || !this.pendingTurnEndIndexes.has(turnIndex)) {
      return false;
    }

    this.pendingTurnEndIndexes.delete(turnIndex);
    return true;
  }

  setAnonymousMatching(acceptsAnonymous: boolean): void {
    for (const obligation of this.pendingAgentEndObligations) {
      obligation.acceptsAnonymous = acceptsAnonymous;
    }
  }

  markAllOlder(): void {
    for (const obligation of this.pendingAgentEndObligations) {
      obligation.phase = "older";
    }
  }

  addStaleAbortObligations(
    staleGoalIds: ReadonlySet<string>,
    phase: TerminalObligationPhase,
  ): void {
    if (staleGoalIds.size === 0) {
      return;
    }

    this.pendingAgentEndObligations.push({
      goalIds: new Set(staleGoalIds),
      acceptsAnonymous: true,
      phase,
    });
  }

  dropActiveObligations(): void {
    this.pendingAgentEndObligations = this.pendingAgentEndObligations.filter(
      (obligation) => obligation.phase !== "active",
    );
  }

  resolveLifecycle(observing: ObservingTurnState | null): StaleQueuedWorkState {
    const hasPending = this.hasPending();

    if (observing) {
      if (hasPending) {
        return { ...observing, terminalCleanup: this };
      }

      const { terminalCleanup: _removed, ...withoutCleanup } = observing;
      return withoutCleanup;
    }

    if (hasPending) {
      return {
        kind: "awaitingTerminalCleanup",
        terminalCleanup: this,
      };
    }

    return { kind: "idle" };
  }

  awaitingState(): StaleQueuedWorkState {
    this.markAllOlder();

    if (!this.hasPending()) {
      return { kind: "idle" };
    }

    return {
      kind: "awaitingTerminalCleanup",
      terminalCleanup: this,
    };
  }

  consumeAgentEnd(messages: AgentEndMessage[]): boolean {
    const pendingGoalIds = pendingGoalIdsFromObligations(this.pendingAgentEndObligations);
    const matchedGoalIds = pendingStaleQueuedGoalWorkIdsFromMessages(messages, pendingGoalIds);
    const goalMatch = consumeGoalBearingTerminal(this.pendingAgentEndObligations, matchedGoalIds, [
      "older",
      "active",
    ]);
    if (goalMatch.consumed) {
      return true;
    }

    if (!matchesAnonymousStaleAgentEnd(messages)) {
      return false;
    }

    return consumeAnonymousTerminal(this.pendingAgentEndObligations, ["older", "active"]).consumed;
  }

  consumeAbortingAgentEnd(
    activeTurnIndex: number | null,
    messages: AgentEndMessage[],
  ): AbortingAgentEndConsumption {
    const activeTurnEndConsumed =
      activeTurnIndex !== null && !this.pendingTurnEndIndexes.has(activeTurnIndex);
    const matchedGoalIds = pendingStaleQueuedGoalWorkIdsFromMessages(
      messages,
      pendingGoalIdsFromObligations(this.pendingAgentEndObligations),
    );
    const activeGoalIds = pendingGoalIdsFromObligations(
      this.pendingAgentEndObligations.filter((obligation) => obligation.phase === "active"),
    );
    const preferActiveFirst =
      activeTurnEndConsumed &&
      matchedGoalIds.length > 0 &&
      isSubsetOfSet(matchedGoalIds, activeGoalIds);

    const goalMatch = consumeGoalBearingTerminal(
      this.pendingAgentEndObligations,
      matchedGoalIds,
      preferActiveFirst ? ["active", "older"] : ["older", "active"],
    );

    let consumedActive = goalMatch.consumedActive;
    let consumedOlder = goalMatch.consumedOlder;
    if (matchesAnonymousStaleAgentEnd(messages)) {
      const preferActiveAnonymous =
        activeTurnEndConsumed &&
        this.pendingAgentEndObligations.some(
          (obligation) => obligation.phase === "active" && obligation.acceptsAnonymous,
        );
      const anonymousMatch = consumeAnonymousTerminal(
        this.pendingAgentEndObligations,
        preferActiveAnonymous ? ["active", "older"] : ["older", "active"],
        { consumeFallbackPhase: true },
      );
      consumedActive ||= anonymousMatch.consumedActive;
      consumedOlder ||= anonymousMatch.consumedOlder;
    }

    return {
      consumedActive,
      consumedOlder,
      activePending: this.pendingAgentEndObligations.some(
        (obligation) => obligation.phase === "active",
      ),
    };
  }
}
