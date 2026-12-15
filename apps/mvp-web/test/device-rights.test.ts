import assert from "node:assert/strict";
import test from "node:test";
import { ClientError } from "@flyx/client-core";
import { loadWebDeviceScopes } from "../src/device-rights.js";

const scopes = ["session:read", "approval:write"];
const directory = { currentDeviceId: "device", devices: [{ id: "device", hostId: "host-a", scopes }] };
const legacy = (value: unknown, hostId = "host-a") => loadWebDeviceScopes(async (method) => {
  if (method === "access.getSelf") throw new ClientError("METHOD_NOT_FOUND", "Unknown method");
  return value;
}, hostId);

test("legacy response rights are limited to the authenticated Host and its current device", async () => {
  assert.deepEqual(await legacy(directory), scopes);
  assert.deepEqual(await legacy(directory, "host-b"), []);
  assert.deepEqual(await legacy({ ...directory, devices: [{ ...directory.devices[0], revokedAt: "2026-10-15" }] }), []);
  assert.deepEqual(await legacy({ payloadRef: {} }), []);
  assert.deepEqual(await legacy({ ...directory, devices: [{ id: "device", hostId: "host-a", scopes: ["session:read"] }] }), ["session:read"]);
});

test("the authenticated self view works without admin and rejects foreign or forbidden authority", async () => {
  const self = { deviceId: "device", hostId: "host-a", scopes };
  const methods: string[] = [];
  const request = async (method: string) => { methods.push(method); return self; };
  assert.deepEqual(await loadWebDeviceScopes(request, "host-a"), scopes);
  assert.deepEqual(await loadWebDeviceScopes(request, "host-b"), []);
  assert.deepEqual(methods, ["access.getSelf", "access.getSelf"]);
  await assert.rejects(loadWebDeviceScopes(async (method) => {
    assert.equal(method, "access.getSelf");
    throw new ClientError("FORBIDDEN", "Device is read restricted");
  }, "host-a"), { code: "FORBIDDEN" });
});
