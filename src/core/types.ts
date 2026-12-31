export type LearningModeId = "plain" | "socratic" | "guard-break";

export interface BackendCapabilities {
  streaming: boolean;
  reasoning: boolean;
  sessionResume: boolean;
  modelDiscovery: boolean;
  localProcess: boolean;
  addDir: boolean;
}

export interface TutorModel {
  id: string;
  label: string;
  backendId: string;
}

export interface TutorMessage {
  role: "user" | "assistant";
  content: string;
}

export interface TutorRequest {
  runId: string;
  notePath: string;
  noteBody: string;
  selection?: string;
  mode: LearningModeId;
  userPrompt: string;
  modelId: string;
  sessionId?: string;
  history?: TutorMessage[];
  extraDirs?: string[];
}

export type TutorStreamEvent =
  | { type: "status"; message: string }
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "error"; code: TutorErrorCode; message: string }
  | { type: "done"; sessionId?: string };

export type TutorErrorCode =
  | "auth" | "quota" | "rate-limit" | "timeout" | "offline"
  | "cli-missing" | "cancelled" | "protocol" | "unknown";

export interface TutorRunHandle {
  runId: string;
  events: AsyncIterable<TutorStreamEvent>;
  abort(): Promise<void>;
}

export interface TutorBackend {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: BackendCapabilities;
  listModels(): Promise<TutorModel[]>;
  start(request: TutorRequest): Promise<TutorRunHandle>;
}

export interface BackendRegistry {
  register(backend: TutorBackend): void;
  get(id: string): TutorBackend | undefined;
  list(): TutorBackend[];
  getDefault(): TutorBackend;
}

export interface SessionRecord {
  notePath: string;
  backendId: string;
  chatId: string;
  updatedAt: number;
}

export interface DistilledCard {
  title: string;
  body: string;
  sourcePath: string;
  mode: LearningModeId;
  createdAt: number;
}

export interface CardExportHook {
  readonly id: string;
  exportCard(card: DistilledCard): Promise<void>;
}

export interface LearningModeDefinition {
  readonly id: LearningModeId;
  readonly label: string;
  readonly shortDescription: string;
  readonly systemPrompt: string;
}
