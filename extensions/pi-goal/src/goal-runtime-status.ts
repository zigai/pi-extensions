import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { formatFooterStatus } from "./format.ts";
import type { GoalRecoveryMachineState } from "./recovery-machine.ts";
import type { ThreadGoal } from "./types.ts";

export interface StatusContext {
  ui: Pick<ExtensionContext["ui"], "setStatus">;
}

interface GoalRuntimeStatusDeps {
  getGoalForDisplay: () => ThreadGoal | null;
  getGoalStatus: () => ThreadGoal["status"] | null;
  getRecoveryAttention: () => GoalRecoveryMachineState["attention"];
  isProviderLimitAutoResumeScheduled: (goalId: string) => boolean;
}

function formatFooterStatusForRuntime(deps: GoalRuntimeStatusDeps): string | undefined {
  const goal = deps.getGoalForDisplay();
  return formatFooterStatus(
    goal,
    deps.getRecoveryAttention(),
    goal ? deps.isProviderLimitAutoResumeScheduled(goal.goalId) : false,
  );
}

export function createGoalRuntimeStatus(deps: GoalRuntimeStatusDeps) {
  let statusContext: StatusContext | null = null;
  let statusRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let lastStatusContext: StatusContext | null = null;
  let lastStatusText: string | undefined;

  const setStatus = (ctx: StatusContext, text: string | undefined): void => {
    lastStatusContext = ctx;
    lastStatusText = text;
    ctx.ui.setStatus("codex-goal", text);
  };

  const stopStatusRefresh = (): void => {
    if (statusRefreshTimer) {
      clearInterval(statusRefreshTimer);
      statusRefreshTimer = null;
    }

    lastStatusContext = null;
    lastStatusText = undefined;
  };

  const syncStatusRefresh = (): void => {
    if (deps.getGoalStatus() === "active" && statusContext && !statusRefreshTimer) {
      // 1 Hz footer refresh is the intentional steady-state cost of live
      // elapsed-time display for active goals; stopped when the goal leaves active.
      statusRefreshTimer = setInterval(() => {
        if (!statusContext || deps.getGoalStatus() !== "active") {
          stopStatusRefresh();
          return;
        }

        const text = formatFooterStatusForRuntime(deps);
        if (statusContext === lastStatusContext && text === lastStatusText) {
          return;
        }

        setStatus(statusContext, text);
      }, 1_000);
      statusRefreshTimer.unref?.();

      return;
    }

    if (deps.getGoalStatus() !== "active") {
      stopStatusRefresh();
    }
  };

  const refreshUi = (ctx: StatusContext): void => {
    statusContext = ctx;
    setStatus(ctx, formatFooterStatusForRuntime(deps));
    syncStatusRefresh();
  };

  return {
    refreshUi,
    stopStatusRefresh,
  };
}
