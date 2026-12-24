import {
  applyPersistedHostOverflowUserReset,
  clearHostOverflowRecoveryActive,
  hostOverflowRecoveringNeedsUserStartPhase,
  idleRecoveryPhase,
  recoveryPhaseNeedsUserStartTurn,
  type RecoveryPhase,
} from "./recovery-phase.ts";
import {
  CONTEXT_OVERFLOW_SIGNATURE,
  countersForFailureSignature,
  createErrorRecoveryCounters,
  failureSignature,
  HOST_OVERFLOW_RECOVERY_REASON,
  isContextOverflowError,
  isRetryableTransientError,
  isSuccessfulAssistantTurn,
  MAX_CONTEXT_COMPACTION_RETRIES,
  createRecoveryPausedAttention,
  createRecoveryPendingAttention,
  isRecoveryPendingAttention,
  type AssistantErrorMessage,
  type ErrorRecoveryCounters,
  type RecoveryAttention,
} from "./recovery.ts";

export type { GoalStartTurnStrategy, RecoveryPhase } from "./recovery-phase.ts";
export {
  goalStartTurnStrategy,
  recoveryPhaseBlocksContinuation,
  recoveryPhaseNeedsUserStartTurn,
} from "./recovery-phase.ts";

export type RecoveryAction =
  | { type: "noop" }
  | { type: "pending"; reason: string }
  | { type: "pause"; reason: string };

export interface HostOverflowRecoveryStart {
  attention: RecoveryAttention;
  persistHostOverflowCapReset: boolean;
}

export class GoalRecoveryMachine {
  counters: ErrorRecoveryCounters;
  attention: RecoveryAttention | null;
  phase: RecoveryPhase;

  constructor() {
    this.counters = createErrorRecoveryCounters();
    this.attention = null;
    this.phase = idleRecoveryPhase;
  }

  clearActiveHostOverflowRecovery(): void {
    this.phase = clearHostOverflowRecoveryActive(this.phase);
  }

  reset(): void {
    this.counters = createErrorRecoveryCounters();
    this.attention = null;
    this.clearActiveHostOverflowRecovery();
  }

  resetCounters(): void {
    this.counters = createErrorRecoveryCounters();
    this.attention = null;
  }

  onUserInput(): void {
    this.reset();
  }

  onSuccessfulTurn(message: AssistantErrorMessage): boolean {
    if (!isSuccessfulAssistantTurn(message)) {
      return false;
    }

    this.resetCounters();

    return true;
  }

  onSessionCompact(): void {
    const attention = this.attention;
    if (
      isRecoveryPendingAttention(attention) &&
      attention.reason === HOST_OVERFLOW_RECOVERY_REASON
    ) {
      this.attention = null;
    }

    if (this.counters.compactionAttempts > 0) {
      this.counters = {
        ...this.counters,
        transientAttempts: 0,
      };
    }
  }

  setPendingAttention(reason: string): RecoveryAttention {
    const attention = createRecoveryPendingAttention(reason);
    this.attention = attention;
    return attention;
  }

  setPausedAttention(reason: string): RecoveryAttention {
    const attention = createRecoveryPausedAttention(reason);
    this.attention = attention;
    return attention;
  }

  applyHostOverflowUserResetPersistence(needsUserReset: boolean): boolean {
    if (recoveryPhaseNeedsUserStartTurn(this.phase) === needsUserReset) {
      return false;
    }

    this.phase = applyPersistedHostOverflowUserReset(this.phase, needsUserReset);
    return true;
  }

  syncHostOverflowUserResetFromSession(needsUserReset: boolean): void {
    this.phase = applyPersistedHostOverflowUserReset(this.phase, needsUserReset);
  }

  /** Session-level overflow: require a user-started goal turn even without an active goal. */
  requireHostOverflowUserReset(): boolean {
    const persistHostOverflowCapReset = !recoveryPhaseNeedsUserStartTurn(this.phase);
    this.phase = applyPersistedHostOverflowUserReset(this.phase, true);
    return persistHostOverflowCapReset;
  }

  beginHostOverflowRecovery(): HostOverflowRecoveryStart {
    const persistHostOverflowCapReset = !recoveryPhaseNeedsUserStartTurn(this.phase);
    this.phase = hostOverflowRecoveringNeedsUserStartPhase();
    const attention = this.setPendingAttention(HOST_OVERFLOW_RECOVERY_REASON);
    return { attention, persistHostOverflowCapReset };
  }

  private incrementOverflowCompactionAttempts(): RecoveryAction {
    this.counters = {
      ...this.counters,
      signature: CONTEXT_OVERFLOW_SIGNATURE,
      compactionAttempts: this.counters.compactionAttempts + 1,
    };
    if (this.counters.compactionAttempts > MAX_CONTEXT_COMPACTION_RETRIES) {
      return {
        type: "pause",
        reason: "context window recovery failed after repeated compaction attempts",
      };
    }

    return { type: "noop" };
  }

  /**
   * Plans extension recovery only after pi host post-run retry/compaction has finished.
   * Host AgentSession._handlePostAgentRun() owns retry and overflow compaction; this
   * extension tracks persistent failures and pauses with attention when caps are exceeded.
   */
  planForAssistantError(message: AssistantErrorMessage): RecoveryAction {
    if (isContextOverflowError(message.errorMessage)) {
      return this.incrementOverflowCompactionAttempts();
    }

    const signature = failureSignature(message.errorMessage);
    this.counters = countersForFailureSignature(this.counters, signature);

    if (!isRetryableTransientError(message)) {
      return {
        type: "pause",
        reason: `non-retryable provider error (${signature})`,
      };
    }

    this.counters = {
      ...this.counters,
      transientAttempts: this.counters.transientAttempts + 1,
    };

    return {
      type: "pending",
      reason: `provider error (${signature})`,
    };
  }

  planForSilentContextOverflow(): RecoveryAction {
    return this.incrementOverflowCompactionAttempts();
  }

  isRepeatOverflowCompactionDue(): boolean {
    return this.counters.compactionAttempts >= MAX_CONTEXT_COMPACTION_RETRIES;
  }
}
