import { compatibilityDigest } from "./compatibility-integrity.js";

/**
 * Scene registry (design: docs/design/interactive-scenes.md §4).
 *
 * A compatibility scene is an ordered set of independently verified scenario
 * segments. The `basic` segment is the c3 turn baseline; each interactive
 * capability (approval / interrupt / reconnect) gets its own segment with its
 * own fixed prompt and command-id family, so a run of a registered set proves
 * exactly the capabilities of that set on one runId — which is what
 * same-run activation binding (newestPassedArtifact / sceneManifestFor)
 * requires for multi-capability destination activation.
 *
 * Pure data + derivations only; no I/O, no store access.
 */
export type CompatibilitySceneSegmentId = "basic" | "approval" | "interrupt" | "reconnect" | "resume" | "recovery" | "recovery-readback" | "steer";
export type CompatibilitySceneSegment = Readonly<{
  id: CompatibilitySceneSegmentId;
  /** Fixed per scene version; pinned end-to-end by the scene policy. */
  prompt: string;
  /**
   * Distinct per-slot prompts (length === commandCount) for segments whose
   * repetitions must each force their own tool call. When omitted, every slot
   * uses `prompt`. The approval segment pins distinct file contents so
   * repetition 2 — whose history already contains repetition 1's identical
   * request — can only comply by issuing a fresh disk-writing tool call,
   * which deterministically raises the second approval card.
   */
  prompts?: readonly string[];
  /** Required observations per run. Every scene keeps the 10-turn basic baseline. */
  repetitions: number;
  /** Command-id family size (one per new Turn; readbacks have none). */
  commandCount: number;
  capability: CompatibilitySceneCapability;
}>;

export const COMPATIBILITY_SCENE_BASIC_PROMPT = "回复 OK 两个字母，不要做任何其他事";
/** The approval prompt forces a disk-writing tool call in the workspace. */
export const COMPATIBILITY_SCENE_APPROVAL_PROMPT = "在当前工作区创建文件 approval-scene.txt，内容为 OK，然后回复 DONE，不要做任何其他事";
/**
 * Repetition 2 asks for different file content: repetition 1's allow_once
 * already created the OK file (and its exchange is in the conversation
 * history), so an identical prompt lets the model answer DONE text-only.
 * Distinct content leaves a fresh Write as the only compliant action.
 */
export const COMPATIBILITY_SCENE_APPROVAL_PROMPT_2 = "在当前工作区创建文件 approval-scene.txt，内容为 DENIED，然后回复 DONE，不要做任何其他事";
/** The interrupt prompt runs long enough to be interrupted mid-turn. */
export const COMPATIBILITY_SCENE_INTERRUPT_PROMPT = "从 1 数到 50，每数一个数字就输出一次，不要做任何其他事";
/** The reconnect turn reuses the basic prompt; the restart is the event. */
export const COMPATIBILITY_SCENE_RECONNECT_PROMPT = COMPATIBILITY_SCENE_BASIC_PROMPT;
/**
 * The resume prompt requires the prior conversation: it asks the model to
 * recall what the basic segment asked, which a fresh native conversation
 * cannot answer. The adopted Session's first Turn carries resumeSessionId,
 * so the provider must continue the source Session's native thread.
 */
export const COMPATIBILITY_SCENE_RESUME_PROMPT = "我们之前的对话里我让你回复什么？只回复那两个字，不要做任何其他事";
export const COMPATIBILITY_SCENE_RECOVERY_PROMPT = "仅回复 RECOVERY_OK，不要执行工具或修改文件";
export const COMPATIBILITY_STEER_SCENE_VERSION = "flyx-c10-steer-v1";
export const COMPATIBILITY_SCENE_STEER_START = "Text-only control test. Without using tools, write 150 words about blank paper. Follow a subsequent instruction if one arrives.";
export const COMPATIBILITY_SCENE_STEER_RESULT = "FLYX_STEER_VERIFIED";
export const COMPATIBILITY_SCENE_STEER_PROMPT = `Change of plan. Your entire final answer must be exactly ${COMPATIBILITY_SCENE_STEER_RESULT}. Do not use tools.`;

export const BASIC_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "basic", prompt: COMPATIBILITY_SCENE_BASIC_PROMPT, repetitions: 10, commandCount: 10, capability: "turn",
});
const APPROVAL_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "approval", prompt: COMPATIBILITY_SCENE_APPROVAL_PROMPT,
  prompts: Object.freeze([COMPATIBILITY_SCENE_APPROVAL_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT_2]),
  repetitions: 2, commandCount: 2, capability: "approval",
});
const INTERRUPT_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "interrupt", prompt: COMPATIBILITY_SCENE_INTERRUPT_PROMPT, repetitions: 1, commandCount: 1, capability: "interrupt",
});
const RECONNECT_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "reconnect", prompt: COMPATIBILITY_SCENE_RECONNECT_PROMPT, repetitions: 1, commandCount: 1, capability: "reconnect",
});
/**
 * The resume segment's turn runs in a NEW Session that adopted the basic
 * segment's native conversation (session.createNew adoptNativeFrom). The
 * segment capability stays "reconnect" — the destination publication mapping
 * (reconnect -> resumeConversation) and the recorder's native kind both
 * already exist, and adoption evidence distinguishes itself through the
 * NATIVE_RESUME_ADOPTED evidence code.
 */
const RESUME_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "resume", prompt: COMPATIBILITY_SCENE_RESUME_PROMPT, repetitions: 1, commandCount: 1, capability: "reconnect",
});
const RECOVERY_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "recovery", prompt: COMPATIBILITY_SCENE_RECOVERY_PROMPT, repetitions: 3, commandCount: 3, capability: "recovery",
});
const RECOVERY_READBACK_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "recovery-readback", prompt: COMPATIBILITY_SCENE_RECOVERY_PROMPT, repetitions: 3, commandCount: 0, capability: "recovery",
});
const STEER_SEGMENT: CompatibilitySceneSegment = Object.freeze({
  id: "steer", prompt: COMPATIBILITY_SCENE_STEER_START, repetitions: 1, commandCount: 1, capability: "steer",
});

/** sceneVersion -> ordered segments. Registry insertion order is irrelevant; lookups are by key. */
export const SCENE_REGISTRY: ReadonlyMap<string, readonly CompatibilitySceneSegment[]> = new Map([
  ["flyx-c3-basic-v1", Object.freeze([BASIC_SEGMENT])],
  ["flyx-c4-approval-v1", Object.freeze([BASIC_SEGMENT, APPROVAL_SEGMENT])],
  ["flyx-c5-interrupt-v1", Object.freeze([BASIC_SEGMENT, INTERRUPT_SEGMENT])],
  ["flyx-c6-reconnect-v1", Object.freeze([BASIC_SEGMENT, RECONNECT_SEGMENT])],
  ["flyx-c7-interactive-v1", Object.freeze([BASIC_SEGMENT, APPROVAL_SEGMENT, INTERRUPT_SEGMENT, RECONNECT_SEGMENT])],
  ["flyx-c8-resume-v1", Object.freeze([BASIC_SEGMENT, RESUME_SEGMENT])],
  ["flyx-c9-recovery-v1", Object.freeze([BASIC_SEGMENT, RECOVERY_SEGMENT])],
  ["flyx-c9-recovery-v2", Object.freeze([BASIC_SEGMENT, RECOVERY_READBACK_SEGMENT])],
  [COMPATIBILITY_STEER_SCENE_VERSION, Object.freeze([BASIC_SEGMENT, APPROVAL_SEGMENT, STEER_SEGMENT])],
]);

export type CompatibilitySceneCapability = "turn" | "approval" | "interrupt" | "reconnect" | "recovery" | "steer";

/** Resolve a scene's ordered segments; undefined for unregistered versions. */
export function sceneSegments(sceneVersion: string): readonly CompatibilitySceneSegment[] | undefined {
  return SCENE_REGISTRY.get(sceneVersion);
}

/** Capabilities a run of this scene proves (ordered, unique). */
export function sceneCapabilities(sceneVersion: string): readonly CompatibilitySceneCapability[] | undefined {
  const segments = sceneSegments(sceneVersion);
  return segments?.map((segment) => segment.capability);
}

/** The sceneVersion registered for exactly this ordered segment id set. */
export function sceneVersionForSegments(ids: readonly CompatibilitySceneSegmentId[]): string | undefined {
  for (const [sceneVersion, segments] of SCENE_REGISTRY) {
    if (segments.length === ids.length && segments.every((segment, index) => segment.id === ids[index])) return sceneVersion;
  }
  return undefined;
}

/** Per-slot prompt of a segment: `prompts[slot]` when pinned, else the fixed prompt. */
export function sceneSegmentPromptAt(segment: CompatibilitySceneSegment, index: number): string {
  return segment.prompts?.[index] ?? segment.prompt;
}

/** Per-slot prompts of a segment, in consumption order (length === commandCount). */
export function sceneSegmentPrompts(segment: CompatibilitySceneSegment): readonly string[] {
  return Array.from({ length: segment.commandCount }, (_, index) => sceneSegmentPromptAt(segment, index));
}

/** Ordered unique prompts of a scene, in consumption order (assertStart accepts exactly these). */
export function scenePrompts(sceneVersion: string): readonly string[] {
  const segments = sceneSegments(sceneVersion);
  if (!segments) throw Object.assign(new Error("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED"), { code: "COMPATIBILITY_SCENE_VERSION_UNSUPPORTED" });
  return [...new Set(segments.flatMap((segment) => sceneSegmentPrompts(segment)))];
}

/** Segment for one of the scene's prompts (unique prompts guaranteed by scenePrompts). */
export function sceneSegmentForPrompt(sceneVersion: string, prompt: string): CompatibilitySceneSegment | undefined {
  return sceneSegments(sceneVersion)?.find((segment) => sceneSegmentPrompts(segment).includes(prompt));
}

function sceneCommandPrefix(sceneVersion: string, runId: string): string {
  return compatibilityDigest({ sceneVersion, runId }).slice(0, 32);
}

/**
 * Flat, in consumption order: basic slots first, then each non-basic segment's
 * slots in registry order. The legacy c3 basic family keeps its existing shape
 * (`compat-<prefix>-<n>`, digest over the c3 sceneVersion) so c3 evidence,
 * tickets and configs remain valid; other scenes use
 * `compat-<digest({sceneVersion,runId}).slice(0,32)>-<segmentId>-<index>`.
 */
export function compatibilitySceneCommandIds(sceneVersion: string, runId: string): readonly string[] {
  const segments = sceneSegments(sceneVersion);
  if (!segments) {
    throw Object.assign(new Error("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED"), { code: "COMPATIBILITY_SCENE_VERSION_UNSUPPORTED" });
  }
  const prefix = sceneCommandPrefix(sceneVersion, runId);
  if (sceneVersion === "flyx-c3-basic-v1") {
    // Legacy family preserved byte-for-byte with the pre-registry derivation.
    return Object.freeze(Array.from({ length: BASIC_SEGMENT.commandCount }, (_, index) => `compat-${prefix}-${index + 1}`));
  }
  const ids: string[] = [];
  for (const segment of segments) {
    for (let index = 0; index < segment.commandCount; index += 1) {
      // c3 basic slots inside a newer scene use the segment-tagged shape; only
      // the flyx-c3-basic-v1 version itself emits the legacy family.
      ids.push(`compat-${prefix}-${segment.id}-${index + 1}`);
    }
  }
  return Object.freeze(ids);
}

/** Command-id family of one segment, in order. */
export function sceneSegmentCommandIds(sceneVersion: string, runId: string, segmentId: CompatibilitySceneSegmentId): readonly string[] {
  const segments = sceneSegments(sceneVersion);
  const segment = segments?.find((entry) => entry.id === segmentId);
  if (!segments || !segment) {
    throw Object.assign(new Error("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED"), { code: "COMPATIBILITY_SCENE_VERSION_UNSUPPORTED" });
  }
  const prefix = sceneCommandPrefix(sceneVersion, runId);
  return Object.freeze(Array.from({ length: segment.commandCount }, (_, index) =>
    sceneVersion === "flyx-c3-basic-v1" ? `compat-${prefix}-${index + 1}` : `compat-${prefix}-${segment.id}-${index + 1}`));
}

/** Total command slots a run of this scene consumes (sum over segments). */
export function sceneCommandCount(sceneVersion: string): number {
  return sceneSegments(sceneVersion)?.reduce((total, segment) => total + segment.commandCount, 0) ?? 0;
}
