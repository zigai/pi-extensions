import type { GoalRecoveryMachine, RecoveryAction } from "./recovery-machine.ts";
import { isProviderLimitError, type AssistantErrorMessage } from "./recovery.ts";
import type { ThreadGoal } from "./types.ts";

interface RecoveryRuntimeDeps<Context> {
  getGoal: () => ThreadGoal | null;
  getRecoveryState: () => GoalRecoveryMachine;
  clearContinuationState: () => void;
  pauseGoalForRecovery: (ctx: Context, recoveryReason: string) => void;
  refreshUi: (ctx: Context) => void;
  maybeContinue: (ctx: Context) => void;
  scheduleProviderLimitAutoResume: (goalId: string, ctx: Context) => void;
}

export function createGoalRecoveryRuntime<Context>(deps: RecoveryRuntimeDeps<Context>) {
  const pauseForRecoveryAttention = (ctx: Context, reason: string): void => {
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active") {
      return;
    }

    deps.pauseGoalForRecovery(ctx, reason);
  };

  const applyRecoveryAction = (action: RecoveryAction, ctx: Context): void => {
    switch (action.type) {
      case "noop":
        return;
      case "pending": {
        const goal = deps.getGoal();
        if (!goal || goal.status !== "active") {
          return;
        }

        deps.clearContinuationState();
        deps.getRecoveryState().setPendingAttention(action.reason);
        deps.refreshUi(ctx);

        return;
      }
      case "pause":
        pauseForRecoveryAttention(ctx, action.reason);
        return;
    }
  };

  const handlePersistentAssistantError = (message: AssistantErrorMessage, ctx: Context): void => {
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active") {
      return;
    }

    const wasProviderLimit = isProviderLimitError(message.errorMessage);
    const action = deps.getRecoveryState().planForAssistantError(message);
    applyRecoveryAction(action, ctx);

    const currentGoal = deps.getGoal();
    if (
      wasProviderLimit &&
      action.type === "pause" &&
      currentGoal?.goalId === goal.goalId &&
      currentGoal.status === "paused"
    ) {
      deps.scheduleProviderLimitAutoResume(currentGoal.goalId, ctx);
    }
  };

  const handleSilentContextOverflow = (ctx: Context): void => {
    const goal = deps.getGoal();
    if (!goal || goal.status !== "active") {
      return;
    }

    applyRecoveryAction(deps.getRecoveryState().planForSilentContextOverflow(), ctx);
  };

  const finishSuccessfulAssistantTurn = (
    message: AssistantErrorMessage,
    ctx: Context,
    options?: { continueGoal?: boolean },
  ): void => {
    if (deps.getRecoveryState().onSuccessfulTurn(message)) {
      deps.refreshUi(ctx);

      if (options?.continueGoal !== false) {
        deps.maybeContinue(ctx);
      }
    }
  };

  return {
    onUserInput: () => {
      deps.getRecoveryState().onUserInput();
    },
    onSessionCompact: () => {
      deps.getRecoveryState().onSessionCompact();
    },
    handlePersistentAssistantError,
    handleSilentContextOverflow,
    finishSuccessfulAssistantTurn,
  };
}
