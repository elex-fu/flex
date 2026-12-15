import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writePrivateFile } from "../operations/operation-files.js";
import { readAttentionPushConfig } from "./push-config.js";

const projectId = "b5b3b486-c5df-4352-a31c-1c6cfcc5b897";
const enabled = { FLYX_ATTENTION_PUSH_ENABLED: "1", FLYX_ATTENTION_EXPO_PROJECT_ID: projectId };

describe("Host push launch configuration", () => {
  it("requires an explicit flag and a valid project UUID", async () => {
    await expect(readAttentionPushConfig({})).resolves.toBeUndefined();
    await expect(readAttentionPushConfig({ ...enabled, FLYX_ATTENTION_PUSH_ENABLED: "0",
      FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE: "/missing-token-file" })).resolves.toBeUndefined();
    await expect(readAttentionPushConfig({ ...enabled, FLYX_ATTENTION_PUSH_ENABLED: "true" })).rejects.toThrow("FLYX_ATTENTION_PUSH_ENABLED");
    await expect(readAttentionPushConfig({ FLYX_ATTENTION_PUSH_ENABLED: "1" })).rejects.toThrow("FLYX_ATTENTION_EXPO_PROJECT_ID");
    await expect(readAttentionPushConfig({ ...enabled, FLYX_ATTENTION_EXPO_PROJECT_ID: "invalid" })).rejects.toThrow("FLYX_ATTENTION_EXPO_PROJECT_ID");
    await expect(readAttentionPushConfig(enabled)).resolves.toEqual({ enabled: true, projectId });
  });

  it("loads the optional credential from a private file and redacts file errors", async () => {
    const directory = await mkdtemp(join(tmpdir(), "flyx-push-config-"));
    try {
      const tokenPath = join(directory, "expo-token");
      const env = { ...enabled, FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE: tokenPath };
      await expect(readAttentionPushConfig(env)).rejects.toThrow(/^FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE must be an owner-only 0600 file containing an Expo access token$/);
      const accessToken = "test-access-token";
      await writePrivateFile(tokenPath, `${accessToken}\n`);
      await expect(readAttentionPushConfig(env)).resolves.toEqual({ enabled: true, projectId, accessToken });
      await chmod(tokenPath, 0o644);
      await expect(readAttentionPushConfig(env)).rejects.toThrow("FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
