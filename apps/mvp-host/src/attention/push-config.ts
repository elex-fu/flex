import { AttentionRegisterPushRequestSchema } from "@flyx/mvp-protocol";
import { readPrivateFile } from "../operations/operation-files.js";
import type { HostAttentionOptions } from "./host-attention.js";

export async function readAttentionPushConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<NonNullable<HostAttentionOptions["push"]> | undefined> {
  const enabled = env.FLYX_ATTENTION_PUSH_ENABLED;
  if (!enabled || enabled === "0") return undefined;
  if (enabled !== "1") throw new Error("FLYX_ATTENTION_PUSH_ENABLED must be 0 or 1");

  const projectId = AttentionRegisterPushRequestSchema.shape.projectId.safeParse(env.FLYX_ATTENTION_EXPO_PROJECT_ID);
  if (!projectId.success) throw new Error("FLYX_ATTENTION_EXPO_PROJECT_ID must be the Expo project UUID");

  const config = { enabled: true, projectId: projectId.data };
  const tokenPath = env.FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE;
  if (!tokenPath) return config;

  const bytes = await readPrivateFile(tokenPath, 4096).catch(() => undefined);
  const accessToken = bytes?.toString("utf8").trim();
  if (!accessToken || /[^!-~]/.test(accessToken)) {
    throw new Error("FLYX_ATTENTION_EXPO_ACCESS_TOKEN_FILE must be an owner-only 0600 file containing an Expo access token");
  }
  return { ...config, accessToken };
}
