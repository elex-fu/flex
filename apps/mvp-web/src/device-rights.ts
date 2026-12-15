import { ClientError } from "@flyx/client-core";
import { isRecord } from "./timeline.js";
function deviceDirectoryScopes(value: unknown, hostId: string): string[] {
  if (!isRecord(value) || typeof value.currentDeviceId !== "string" || !Array.isArray(value.devices)) return [];
  const self = value.devices.find((device) => isRecord(device) && device.id === value.currentDeviceId);
  return readScopes(self, hostId);
}
function readScopes(value: unknown, hostId: string): string[] {
  if (!isRecord(value) || value.hostId !== hostId || value.revokedAt || !Array.isArray(value.scopes) || !value.scopes.every((scope: unknown) => typeof scope === "string")) return [];
  return value.scopes;
}
export async function loadWebDeviceScopes(request: (method: string, payload: unknown) => Promise<unknown>, hostId: string): Promise<string[]> {
  try {
    const self = await request("access.getSelf", {});
    if (!isRecord(self) || typeof self.deviceId !== "string" || !self.deviceId) return [];
    return readScopes(self, hostId);
  } catch (cause) {
    if (!(cause instanceof ClientError) || cause.code !== "METHOD_NOT_FOUND") throw cause;
    return deviceDirectoryScopes(await request("access.listDevices", {}), hostId);
  }
}
