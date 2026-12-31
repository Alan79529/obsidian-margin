import { redactSecrets } from "./redaction";
import type { LearningModeDefinition, LearningModeId, TutorMessage, TutorRequest } from "./types";

export const LEARNING_MODES: readonly LearningModeDefinition[] = [
  {
    id: "plain",
    label: "白话讲透",
    shortDescription: "Explain the note or selection in plain language.",
    systemPrompt:
      "Explain the note and any selected excerpt clearly in plain language. Build concrete intuition, use examples, and stay faithful to the source material.",
  },
  {
    id: "socratic",
    label: "反问考我",
    shortDescription: "Quiz the reader with follow-up questions.",
    systemPrompt:
      "Guide the reader with Socratic questioning. Probe assumptions and understanding one focused step at a time, and do not dump the full answer immediately.",
  },
  {
    id: "guard-break",
    label: "删守卫会崩哪",
    shortDescription: "Show what fails if a guard or condition is removed.",
    systemPrompt:
      "Analyze failure modes by asking or showing what breaks when a guard, invariant, check, or boundary condition is removed. Stay grounded in the note and selection.",
  },
];

const LEARNING_MODE_BY_ID: ReadonlyMap<LearningModeId, LearningModeDefinition> = new Map(
  LEARNING_MODES.map((mode) => [mode.id, mode]),
);

export function getLearningMode(id: LearningModeId): LearningModeDefinition {
  const mode = LEARNING_MODE_BY_ID.get(id);
  if (!mode) {
    throw new Error(`Unknown learning mode: ${String(id)}`);
  }
  return mode;
}

function formatHistory(history: readonly TutorMessage[]): string {
  return history
    .map((message) => `### ${message.role}\n\n${message.content}`)
    .join("\n\n");
}

/**
 * Build the Markdown context document written to `.tmp/<runId>.md`.
 * Output is redacted so API keys and bearer tokens never leak into temp files.
 */
export function buildContextDocument(
  request: TutorRequest,
  extraSecrets?: readonly string[],
): string {
  const mode = getLearningMode(request.mode);
  const sections: string[] = [
    `# Learning mode: ${mode.id} — ${mode.label}`,
    "",
    "## System instructions",
    "",
    mode.systemPrompt,
    "",
    "## Note path",
    "",
    request.notePath,
  ];

  if (request.selection && request.selection.length > 0) {
    sections.push("", "## Selected excerpt", "", request.selection);
  }

  if (request.history && request.history.length > 0) {
    sections.push("", "## Recent conversation", "", formatHistory(request.history));
  }

  sections.push(
    "",
    "## Note body",
    "",
    request.noteBody,
    "",
    "## Reader prompt",
    "",
    request.userPrompt,
  );

  return redactSecrets(sections.join("\n"), extraSecrets);
}

/**
 * Build the user-turn message content for HTTP backends.
 */
export function buildUserPromptMessage(request: TutorRequest): string {
  const sections: string[] = ["## Note path", "", request.notePath];

  if (request.selection && request.selection.length > 0) {
    sections.push("", "## Selected excerpt", "", request.selection);
  }

  sections.push(
    "",
    "## Note body",
    "",
    request.noteBody,
    "",
    "## Reader prompt",
    "",
    request.userPrompt,
  );

  return sections.join("\n");
}
