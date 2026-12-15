import { describe, expect, it } from "vitest";
import { compatibilityDigest } from "./compatibility-integrity.js";
import {
  compatibilitySceneCommandIds,
  sceneCapabilities,
  sceneCommandCount,
  scenePrompts,
  sceneSegmentCommandIds,
  sceneSegmentForPrompt,
  sceneSegmentPrompts,
  sceneSegments,
  sceneVersionForSegments,
  SCENE_REGISTRY,
  COMPATIBILITY_SCENE_APPROVAL_PROMPT,
  COMPATIBILITY_SCENE_APPROVAL_PROMPT_2,
  COMPATIBILITY_SCENE_BASIC_PROMPT,
  COMPATIBILITY_SCENE_INTERRUPT_PROMPT,
  COMPATIBILITY_SCENE_RESUME_PROMPT,
  COMPATIBILITY_STEER_SCENE_VERSION,
} from "./compatibility-scenes.js";

const runId = "scenes-test-run";

describe("compatibility scene registry", () => {
  it("registers the authorized scene sets", () => {
    expect([...SCENE_REGISTRY.keys()].sort()).toEqual([
      "flyx-c10-steer-v1",
      "flyx-c3-basic-v1", "flyx-c4-approval-v1", "flyx-c5-interrupt-v1", "flyx-c6-reconnect-v1", "flyx-c7-interactive-v1", "flyx-c8-resume-v1", "flyx-c9-recovery-v1",
      "flyx-c9-recovery-v2",
    ]);
    for (const [sceneVersion, segments] of SCENE_REGISTRY) {
      expect(sceneVersionForSegments(segments.map((segment) => segment.id))).toBe(sceneVersion);
      expect(sceneCapabilities(sceneVersion)?.[0]).toBe("turn");
    }
  });

  it("keeps the legacy c3 basic command family byte-for-byte", () => {
    const legacyPrefix = compatibilityDigest({ sceneVersion: "flyx-c3-basic-v1", runId }).slice(0, 32);
    const legacy = Array.from({ length: 10 }, (_, index) => `compat-${legacyPrefix}-${index + 1}`);
    expect([...compatibilitySceneCommandIds("flyx-c3-basic-v1", runId)]).toEqual(legacy);
    expect(sceneSegmentCommandIds("flyx-c3-basic-v1", runId, "basic")).toEqual(legacy);
    expect(sceneCommandCount("flyx-c3-basic-v1")).toBe(10);
  });

  it("orders the combined interactive scene flat command list: basic, approval, interrupt, reconnect", () => {
    const ids = compatibilitySceneCommandIds("flyx-c7-interactive-v1", runId);
    expect(ids).toHaveLength(14);
    expect(new Set(ids).size).toBe(14);
    const prefix = compatibilityDigest({ sceneVersion: "flyx-c7-interactive-v1", runId }).slice(0, 32);
    expect(ids[0]).toBe(`compat-${prefix}-basic-1`);
    expect(ids[9]).toBe(`compat-${prefix}-basic-10`);
    expect(ids[10]).toBe(`compat-${prefix}-approval-1`);
    expect(ids[11]).toBe(`compat-${prefix}-approval-2`);
    expect(ids[12]).toBe(`compat-${prefix}-interrupt-1`);
    expect(ids[13]).toBe(`compat-${prefix}-reconnect-1`);
    expect(sceneCommandCount("flyx-c7-interactive-v1")).toBe(14);
  });

  it("registers the resume scene as basic plus one adoption turn under the reconnect capability", () => {
    const ids = compatibilitySceneCommandIds("flyx-c8-resume-v1", runId);
    expect(ids).toHaveLength(11);
    const prefix = compatibilityDigest({ sceneVersion: "flyx-c8-resume-v1", runId }).slice(0, 32);
    expect(ids[10]).toBe(`compat-${prefix}-resume-1`);
    expect(sceneCommandCount("flyx-c8-resume-v1")).toBe(11);
    expect(sceneCapabilities("flyx-c8-resume-v1")).toEqual(["turn", "reconnect"]);
    expect(scenePrompts("flyx-c8-resume-v1")).toEqual([COMPATIBILITY_SCENE_BASIC_PROMPT, COMPATIBILITY_SCENE_RESUME_PROMPT]);
    expect(sceneSegmentForPrompt("flyx-c8-resume-v1", COMPATIBILITY_SCENE_RESUME_PROMPT)?.id).toBe("resume");
  });

  it("runs the existing approvals and steer under the same Codex scene", () => {
    const segments = sceneSegments(COMPATIBILITY_STEER_SCENE_VERSION)!;
    expect(segments.map((segment) => segment.id)).toEqual(["basic", "approval", "steer"]);
    expect(segments[1]).toBe(sceneSegments("flyx-c4-approval-v1")![1]);
    expect(sceneCommandCount(COMPATIBILITY_STEER_SCENE_VERSION)).toBe(13);
    expect(sceneCapabilities(COMPATIBILITY_STEER_SCENE_VERSION)).toEqual(["turn", "approval", "steer"]);
  });

  it("emits distinct families per scene version and prompt per segment", () => {
    const c3 = compatibilitySceneCommandIds("flyx-c3-basic-v1", runId);
    const c4 = compatibilitySceneCommandIds("flyx-c4-approval-v1", runId);
    expect(c3.some((id) => c4.includes(id))).toBe(false);
    expect(scenePrompts("flyx-c4-approval-v1")).toEqual([COMPATIBILITY_SCENE_BASIC_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT_2]);
    expect(scenePrompts("flyx-c5-interrupt-v1")).toEqual([COMPATIBILITY_SCENE_BASIC_PROMPT, COMPATIBILITY_SCENE_INTERRUPT_PROMPT]);
    // reconnect reuses the basic prompt, so its scene has one prompt
    expect(scenePrompts("flyx-c6-reconnect-v1")).toEqual([COMPATIBILITY_SCENE_BASIC_PROMPT]);
    expect(scenePrompts("flyx-c7-interactive-v1")).toEqual([
      COMPATIBILITY_SCENE_BASIC_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT_2, COMPATIBILITY_SCENE_INTERRUPT_PROMPT,
    ]);
  });

  it("pins a distinct approval prompt per repetition slot so repetition 2 forces its own tool call", () => {
    // Regression (r5): with one shared prompt, repetition 2's request was
    // already answered in conversation history and the model replied DONE
    // text-only, so no second approval card was ever raised.
    const segments = sceneSegments("flyx-c7-interactive-v1")!;
    const approval = segments.find((segment) => segment.id === "approval")!;
    expect(sceneSegmentPrompts(approval)).toEqual([COMPATIBILITY_SCENE_APPROVAL_PROMPT, COMPATIBILITY_SCENE_APPROVAL_PROMPT_2]);
    expect(COMPATIBILITY_SCENE_APPROVAL_PROMPT).not.toBe(COMPATIBILITY_SCENE_APPROVAL_PROMPT_2);
    // Segments without per-slot prompts keep one fixed prompt for all slots.
    const basic = segments.find((segment) => segment.id === "basic")!;
    expect(sceneSegmentPrompts(basic)).toHaveLength(10);
    expect(new Set(sceneSegmentPrompts(basic))).toEqual(new Set([COMPATIBILITY_SCENE_BASIC_PROMPT]));
    // A slot prompt resolves back to its own segment.
    expect(sceneSegmentForPrompt("flyx-c7-interactive-v1", COMPATIBILITY_SCENE_APPROVAL_PROMPT_2)?.id).toBe("approval");
  });

  it("refuses unknown scene versions", () => {
    expect(sceneSegments("flyx-c99-unknown-v1")).toBeUndefined();
    expect(sceneVersionForSegments(["basic", "reconnect", "approval"])).toBeUndefined();
    expect(() => scenePrompts("flyx-c99-unknown-v1")).toThrow("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED");
    expect(() => compatibilitySceneCommandIds("flyx-c99-unknown-v1", runId)).toThrow("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED");
    expect(() => sceneSegmentCommandIds("flyx-c99-unknown-v1", runId, "basic")).toThrow("COMPATIBILITY_SCENE_VERSION_UNSUPPORTED");
  });
});
