import { GoalRecoveryMachine } from "./recovery-machine.ts";
import {
  createStaleQueuedWorkGuard,
  type StaleQueuedWorkGuard,
} from "./stale-queued-work-guard.ts";

export interface GoalRuntimeState {
  recoveryState: GoalRecoveryMachine;
  agentRunSequence: number;
  currentTurnIndex: number | null;
  staleQueuedWorkGuard: StaleQueuedWorkGuard;
}

export function createGoalRuntimeState(): GoalRuntimeState {
  return {
    recoveryState: new GoalRecoveryMachine(),
    agentRunSequence: 0,
    currentTurnIndex: null,
    staleQueuedWorkGuard: createStaleQueuedWorkGuard(),
  };
}
