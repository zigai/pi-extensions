import { continuationGoalIdFromPrompt, supersededContinuationMessage } from "./prompts.ts";
import {
  isActiveGoalQueuedDetails,
  type QueuedGoalContextCarrier,
  type QueuedGoalContextInput,
  type QueuedGoalCustomMessage,
  type QueuedGoalTextPart,
  type QueuedGoalUserMessage,
  type QueuedGoalWorkSourceMessage,
  continuationPromptTextFromUnknown,
  toQueuedGoalContextCarrier,
  toQueuedGoalWorkSource,
} from "./queued-goal-messages.ts";
import { CUSTOM_ENTRY_TYPE, type GoalStatus, type ThreadGoal } from "./types.ts";

interface SupersededContinuationDetails {
  kind: "superseded_continuation";
  goalId: string;
}

interface StaleContinuationDetails {
  kind: "stale_continuation";
  goalId: string;
  currentGoalId: string | null;
  currentStatus: GoalStatus | null;
}

interface SupersededQueuedGoalCustomMessage extends QueuedGoalCustomMessage {
  content: string;
  display: false;
  details: SupersededContinuationDetails;
}

interface SupersededQueuedGoalUserMessage extends QueuedGoalUserMessage {
  content: QueuedGoalTextPart[];
}

interface StaleQueuedGoalCustomMessage extends QueuedGoalCustomMessage {
  content: string;
  display: false;
  details: StaleContinuationDetails;
}

interface StaleQueuedGoalUserMessage extends QueuedGoalUserMessage {
  content: QueuedGoalTextPart[];
}

type RewrittenQueuedGoalWorkMessage =
  | SupersededQueuedGoalCustomMessage
  | SupersededQueuedGoalUserMessage
  | StaleQueuedGoalCustomMessage
  | StaleQueuedGoalUserMessage;

type ProviderContextRewrite<TMessage extends QueuedGoalContextInput> = TMessage &
  RewrittenQueuedGoalWorkMessage;

type QueuedGoalRewriteResult<TMessage extends QueuedGoalContextInput> =
  | { messages: readonly TMessage[]; changed: false }
  | { messages: TMessage[]; changed: true };

function mergeProviderContextMessage<TMessage extends QueuedGoalContextInput>(
  original: TMessage,
  rewritten: RewrittenQueuedGoalWorkMessage,
): ProviderContextRewrite<TMessage> {
  return {
    ...original,
    ...rewritten,
  };
}

function isSupersededContinuationDetails(
  details: unknown,
): details is SupersededContinuationDetails {
  return (
    details !== null &&
    typeof details === "object" &&
    "kind" in details &&
    details.kind === "superseded_continuation"
  );
}

function staleGoalContinuationMessage(
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
): string {
  const currentState = currentGoal
    ? `Current goal id: ${currentGoal.goalId}; current status: ${currentGoal.status}.`
    : "There is no current goal.";
  return [
    "A queued hidden goal continuation was stale and has been cancelled before running.",
    `Queued goal id: ${queuedGoalId}.`,
    currentState,
    "Ignore only this stale hidden bookkeeping message; do not perform work for the queued goal id above or mention this cancellation to the user.",
  ].join("\n");
}

export function extensionQueuedGoalWorkMessageId(message: QueuedGoalContextInput): string | null {
  if (message.role !== "custom" || message.customType !== CUSTOM_ENTRY_TYPE) {
    return null;
  }

  if (isSupersededContinuationDetails(message.details)) {
    return null;
  }

  if (isActiveGoalQueuedDetails(message.details)) {
    return message.details.goalId;
  }

  const text = continuationPromptTextFromUnknown(message.content);
  return text === null ? null : continuationGoalIdFromPrompt(text);
}

function queuedGoalWorkMessageId(message: QueuedGoalContextInput): string | null {
  if (message.role === "user") {
    const text = continuationPromptTextFromUnknown(message.content);
    return text === null ? null : continuationGoalIdFromPrompt(text);
  }

  return extensionQueuedGoalWorkMessageId(message);
}

function supersededContinuationContextMessage(
  message: QueuedGoalWorkSourceMessage,
  goalId: string,
): SupersededQueuedGoalCustomMessage | SupersededQueuedGoalUserMessage {
  const content = supersededContinuationMessage(goalId);

  if (message.role === "custom") {
    return {
      ...message,
      content,
      display: false,
      details: {
        kind: "superseded_continuation" as const,
        goalId,
      },
    };
  }

  const userContent: QueuedGoalTextPart[] = [{ type: "text", text: content }];
  return {
    ...message,
    content: userContent,
  };
}

function dedupeActiveGoalContinuations<TMessage extends QueuedGoalContextInput>(
  messages: readonly TMessage[],
  goal: ThreadGoal,
  resolveQueuedGoalWorkMessageId: (message: QueuedGoalContextInput) => string | null,
): QueuedGoalRewriteResult<TMessage> {
  const activeGoalId = goal.goalId;
  const indices: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }

    const queuedGoalId = resolveQueuedGoalWorkMessageId(message);
    if (queuedGoalId === activeGoalId) {
      indices.push(index);
    }
  }

  if (indices.length < 2) {
    return { messages, changed: false };
  }

  let nextMessages: TMessage[] | null = null;
  for (const index of indices.slice(0, -1)) {
    const message = messages[index];
    if (!message) {
      continue;
    }

    const carrier = toQueuedGoalContextCarrier(message);
    if (!carrier) {
      continue;
    }

    const source = toQueuedGoalWorkSource(carrier);
    if (!source) {
      continue;
    }

    const rewritten = supersededContinuationContextMessage(source, activeGoalId);

    nextMessages ??= [...messages];
    nextMessages[index] = mergeProviderContextMessage(message, rewritten);
  }

  if (nextMessages === null) {
    return { messages, changed: false };
  }

  return { messages: nextMessages, changed: true };
}

function staleGoalContinuationContextMessage(
  message: QueuedGoalWorkSourceMessage,
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
): StaleQueuedGoalCustomMessage | StaleQueuedGoalUserMessage {
  const content = staleGoalContinuationMessage(queuedGoalId, currentGoal);
  const staleDetails = {
    kind: "stale_continuation" as const,
    goalId: queuedGoalId,
    currentGoalId: currentGoal?.goalId ?? null,
    currentStatus: currentGoal?.status ?? null,
  };

  if (message.role === "custom") {
    return {
      ...message,
      content,
      display: false,
      details: staleDetails,
    };
  }

  return {
    ...message,
    content: [{ type: "text", text: content }],
  };
}

function rewriteStaleQueuedGoalContextMessage(
  message: QueuedGoalContextCarrier,
  queuedGoalId: string,
  currentGoal: ThreadGoal | null,
): StaleQueuedGoalCustomMessage | StaleQueuedGoalUserMessage | null {
  const source = toQueuedGoalWorkSource(message);
  if (!source) {
    return null;
  }

  return staleGoalContinuationContextMessage(source, queuedGoalId, currentGoal);
}

export function applyQueuedGoalProviderContextRewrites<TMessage extends QueuedGoalContextInput>(
  messages: readonly TMessage[],
  options: {
    goal: ThreadGoal | null;
    resolveStaleQueuedGoalWorkMessageId: (message: QueuedGoalContextInput) => string | null;

    resolveActiveContinuationQueuedGoalWorkMessageId: (
      message: QueuedGoalContextInput,
    ) => string | null;
  },
): QueuedGoalRewriteResult<TMessage> {
  let rewrittenMessages: TMessage[] | null = null;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }

    const queuedGoalId = options.resolveStaleQueuedGoalWorkMessageId(message);
    if (queuedGoalId === null) {
      continue;
    }

    if (options.goal?.goalId === queuedGoalId && options.goal.status === "active") {
      continue;
    }

    const carrier = toQueuedGoalContextCarrier(message);
    if (!carrier) {
      continue;
    }

    const rewritten = rewriteStaleQueuedGoalContextMessage(carrier, queuedGoalId, options.goal);
    if (!rewritten) {
      continue;
    }

    rewrittenMessages ??= [...messages];
    rewrittenMessages[index] = mergeProviderContextMessage(message, rewritten);
  }

  const current = rewrittenMessages ?? messages;
  if (options.goal?.status === "active") {
    const deduped = dedupeActiveGoalContinuations(
      current,
      options.goal,
      options.resolveActiveContinuationQueuedGoalWorkMessageId,
    );
    if (deduped.changed) {
      return deduped;
    }
  }

  if (rewrittenMessages === null) {
    return { messages, changed: false };
  }

  return { messages: rewrittenMessages, changed: true };
}

export function extensionQueuedGoalWorkMessageIdForRuntime(
  message: QueuedGoalContextInput,
  resolveContinuationGoalIdFromPrompt: (prompt: string) => string | null,
): string | null {
  if (message.role === "user") {
    const text = continuationPromptTextFromUnknown(message.content);
    return text === null ? null : resolveContinuationGoalIdFromPrompt(text);
  }

  return queuedGoalWorkMessageId(message);
}

export function agentEndMessagesIncludeQueuedGoalWork(
  messages: readonly QueuedGoalContextInput[],
): boolean {
  return messages.some((message) => queuedGoalWorkMessageId(message) !== null);
}

export function pendingStaleQueuedGoalWorkIdsFromMessages(
  messages: readonly QueuedGoalContextInput[],
  staleQueuedGoalWorkAgentEndGoalIds: ReadonlySet<string>,
): string[] {
  const goalIds: string[] = [];
  for (const message of messages) {
    const queuedGoalId = queuedGoalWorkMessageId(message);
    if (queuedGoalId !== null && staleQueuedGoalWorkAgentEndGoalIds.has(queuedGoalId)) {
      goalIds.push(queuedGoalId);
    }
  }

  return goalIds;
}
