import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { timeLimitPrompt } from "./prompts.ts";
import { applyUsage, goalWithLiveUsage } from "./state.ts";
import { CUSTOM_ENTRY_TYPE, type ThreadGoal } from "./types.ts";

export interface AssistantUsage {
  input: number;
  output: number;
}

export interface AssistantTurnMessage {
  role: string;
  stopReason?: string;
  usage?: AssistantUsage;
}

function usageChannelTokens(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.trunc(value));
}

export function assistantTurnTokens(message: AssistantTurnMessage): number {
  if (message.role !== "assistant" || !message.usage) {
    return 0;
  }

  return usageChannelTokens(message.usage.input) + usageChannelTokens(message.usage.output);
}

export function isAbortedAssistantMessage(message: AssistantTurnMessage): boolean {
  return message.role === "assistant" && message.stopReason === "aborted";
}

export function isToolUseAssistantMessage(message: AssistantTurnMessage): boolean {
  return message.role === "assistant" && message.stopReason === "toolUse";
}

interface GoalAccountingDeps {
  getGoal: () => ThreadGoal | null;
  applyRuntimeAccountingTransition: (ctx: ExtensionContext, nextGoal: ThreadGoal) => void;
  sendMessage: ExtensionAPI["sendMessage"];
}

export function createGoalAccounting(deps: GoalAccountingDeps) {
  let activeGoalId: string | null = null;
  let lastAccountedAt: number | null = null;
  let timeLimitWarningSentFor: string | null = null;

  const clearActiveAccounting = (): void => {
    activeGoalId = null;
    lastAccountedAt = null;
  };

  const clearTimeLimitWarning = (): void => {
    timeLimitWarningSentFor = null;
  };

  const currentGoalWithLiveUsage = (): ThreadGoal | null => {
    return goalWithLiveUsage(deps.getGoal(), activeGoalId, lastAccountedAt);
  };

  const beginAccounting = (): void => {
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active") {
      clearActiveAccounting();
      return;
    }

    activeGoalId = goal.goalId;
    lastAccountedAt = Date.now();
  };

  const accountProgress = (
    ctx: ExtensionContext,
    allowTimeLimitSteering: boolean,
    completedTurnTokens = 0,
    accountTimeLimited = false,
  ): void => {
    const goal = deps.getGoal();
    const canAccount =
      goal?.status === "active" || (accountTimeLimited && goal?.status === "timeLimited");
    if (!goal || activeGoalId !== goal.goalId || !canAccount) {
      beginAccounting();
      return;
    }

    const now = Date.now();
    const elapsed =
      lastAccountedAt === null ? 0 : Math.max(0, Math.floor((now - lastAccountedAt) / 1000));
    lastAccountedAt =
      lastAccountedAt === null ? now : Math.min(now, lastAccountedAt + elapsed * 1000);

    const result = applyUsage(goal, completedTurnTokens, elapsed, {
      expectedGoalId: activeGoalId,
      accountTimeLimited,
    });
    if (!result.changed || !result.goal) {
      return;
    }

    deps.applyRuntimeAccountingTransition(ctx, result.goal);

    if (
      allowTimeLimitSteering &&
      result.crossedTimeLimit &&
      timeLimitWarningSentFor !== result.goal.goalId
    ) {
      timeLimitWarningSentFor = result.goal.goalId;
      deps.sendMessage(
        {
          customType: CUSTOM_ENTRY_TYPE,
          content: timeLimitPrompt(result.goal),
          display: false,
          details: { kind: "time_limit", goalId: result.goal.goalId },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  };

  return {
    clearActiveAccounting,
    clearTimeLimitWarning,
    goalWithLiveUsage: currentGoalWithLiveUsage,
    beginAccounting,
    accountProgress,
  };
}
