import { hasContinuationMarkerPrefix } from "./prompts.ts";
import { CUSTOM_ENTRY_TYPE } from "./types.ts";

type GoalQueuedWorkKind = "continuation" | "command_start" | "command_resume";

export interface ActiveGoalQueuedDetails {
  kind: GoalQueuedWorkKind;
  goalId: string;
}

export interface QueuedGoalTextPart {
  readonly type: "text";
  readonly text: string;
}

export type QueuedGoalUserContent = QueuedGoalTextPart[];

export interface QueuedGoalContextInput {
  role: string;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  timestamp?: unknown;
}

export interface QueuedGoalContextCarrier {
  role: string;
  timestamp: number;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
}

export interface QueuedGoalCustomMessage extends QueuedGoalContextCarrier {
  role: "custom";
  customType: typeof CUSTOM_ENTRY_TYPE;
  content: string | QueuedGoalUserContent;
  display: boolean;
}

export interface QueuedGoalUserMessage extends QueuedGoalContextCarrier {
  role: "user";
  content: QueuedGoalUserContent;
}

export type QueuedGoalWorkSourceMessage = QueuedGoalCustomMessage | QueuedGoalUserMessage;

/** Role/customType only — does not prove normalized content or display. */
interface QueuedGoalCustomRoleCarrier {
  role: "custom";
  customType: typeof CUSTOM_ENTRY_TYPE;
}

function isQueuedGoalCustomRole(
  message: QueuedGoalContextCarrier,
): message is QueuedGoalContextCarrier & QueuedGoalCustomRoleCarrier {
  return message.role === "custom" && message.customType === CUSTOM_ENTRY_TYPE;
}

type QueuedGoalContentCandidate = string | unknown[] | null;

function isQueuedGoalTextPart(candidate: unknown): candidate is QueuedGoalTextPart {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    "type" in candidate &&
    candidate.type === "text" &&
    "text" in candidate &&
    typeof candidate.text === "string"
  );
}

function isQueuedGoalStringContent(content: unknown): content is string {
  return typeof content === "string";
}

function isQueuedGoalTimestamp(timestamp: unknown): timestamp is number {
  return typeof timestamp === "number" && Number.isFinite(timestamp);
}

const QueuedGoalContentCandidateParser = {
  parse(content: unknown): QueuedGoalContentCandidate {
    if (isQueuedGoalStringContent(content) || Array.isArray(content)) {
      return content;
    }

    return null;
  },
};

function queuedGoalTextParts(candidates: readonly unknown[]): QueuedGoalUserContent {
  const parts: QueuedGoalTextPart[] = [];
  for (const candidate of candidates) {
    if (isQueuedGoalTextPart(candidate)) {
      parts.push(candidate);
    }
  }

  return parts;
}

export function userContentFromUnknown(content: unknown): QueuedGoalUserContent {
  const candidate = QueuedGoalContentCandidateParser.parse(content);
  if (!Array.isArray(candidate)) {
    return [];
  }

  return queuedGoalTextParts(candidate);
}

function customContentFromUnknown(content: unknown): string | QueuedGoalUserContent {
  const candidate = QueuedGoalContentCandidateParser.parse(content);
  if (candidate === null) {
    return "";
  }

  if (!Array.isArray(candidate)) {
    return candidate;
  }

  const normalized = queuedGoalTextParts(candidate);
  if (normalized.length === 0) {
    return "";
  }

  return normalized;
}

export function continuationPromptTextFromUnknown(content: unknown): string | null {
  const candidate = QueuedGoalContentCandidateParser.parse(content);
  if (candidate === null) {
    return null;
  }

  if (!Array.isArray(candidate)) {
    if (!hasContinuationMarkerPrefix(candidate)) {
      return null;
    }

    return candidate;
  }

  const firstIndex = candidate.findIndex(isQueuedGoalTextPart);
  const first = candidate[firstIndex];
  if (!isQueuedGoalTextPart(first) || !hasContinuationMarkerPrefix(first.text)) {
    return null;
  }

  const texts = [first.text];
  for (let index = firstIndex + 1; index < candidate.length; index += 1) {
    const part = candidate[index];
    if (isQueuedGoalTextPart(part)) {
      texts.push(part.text);
    }
  }

  return texts.join("\n");
}

export function toQueuedGoalContextCarrier(
  message: QueuedGoalContextInput,
): QueuedGoalContextCarrier | null {
  const timestamp = message.timestamp;
  if (!isQueuedGoalTimestamp(timestamp)) {
    return null;
  }

  const carrier: QueuedGoalContextCarrier = {
    role: message.role,
    timestamp,
  };
  if (message.customType !== undefined) {
    carrier.customType = message.customType;
  }

  if (message.content !== undefined) {
    carrier.content = message.content;
  }

  if (message.display !== undefined) {
    carrier.display = message.display;
  }

  if (message.details !== undefined) {
    carrier.details = message.details;
  }

  return carrier;
}

export function toQueuedGoalWorkSource(
  message: QueuedGoalContextCarrier,
): QueuedGoalWorkSourceMessage | null {
  switch (message.role) {
    case "user":
      return {
        ...message,
        role: "user",
        content: userContentFromUnknown(message.content),
      };
    case "custom": {
      if (!isQueuedGoalCustomRole(message)) {
        return null;
      }

      const normalized: QueuedGoalCustomMessage = {
        role: "custom",
        customType: message.customType,
        timestamp: message.timestamp,
        content: customContentFromUnknown(message.content),
        display: message.display ?? false,
      };
      if (message.details !== undefined) {
        normalized.details = message.details;
      }

      return normalized;
    }
    default:
      return null;
  }
}

export function isActiveGoalQueuedDetails(details: unknown): details is ActiveGoalQueuedDetails {
  if (details === null || typeof details !== "object") {
    return false;
  }

  if (!("kind" in details) || !("goalId" in details)) {
    return false;
  }

  const kind = details.kind;
  return (
    (kind === "continuation" || kind === "command_start" || kind === "command_resume") &&
    typeof details.goalId === "string"
  );
}

export function isCommandResumeQueuedGoalMessage(message: QueuedGoalContextCarrier): boolean {
  return (
    isQueuedGoalCustomRole(message) &&
    isActiveGoalQueuedDetails(message.details) &&
    message.details.kind === "command_resume"
  );
}
