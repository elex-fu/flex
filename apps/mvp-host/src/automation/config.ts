import { readFileSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { z } from "zod";
import { CatalogError } from "../storage/catalog-store.js";

export const RouterConfigSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  url: z.url(),
  publicWebUrl: z.url().max(200).optional(),
  capacity: z.number().int().min(1).max(8).optional(),
  workerKeyFile: z.string().min(1), ownerKeyFile: z.string().min(1),
  ownerDeviceIds: z.array(z.string().min(1).max(128)).min(1).max(32),
  bindings: z.array(z.strictObject({
    rule: z.string().min(1).max(128), agent: z.string().min(1).max(128),
    workspaceId: z.string().min(1).max(128), providerInstanceId: z.string().min(1).max(128),
  })).min(1).max(64),
});
export type RouterConfig = z.infer<typeof RouterConfigSchema>;
export type RouterBinding = RouterConfig["bindings"][number];
export function parseRouterConfig(value: unknown): RouterConfig {
  const config = RouterConfigSchema.parse(value), url = new URL(config.url);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new CatalogError("ROUTER_URL_INVALID");
  if (new Set(config.bindings.map((b) => b.rule)).size !== config.bindings.length) throw new CatalogError("ROUTER_BINDING_DUPLICATE");
  if (config.publicWebUrl) {
    const web = new URL(config.publicWebUrl);
    if (web.username || web.password || web.search || web.hash || web.pathname !== "/" ||
      !(web.protocol === "https:" || web.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(web.hostname))) throw new CatalogError("ROUTER_WEB_URL_INVALID");
  }
  return { ...config, url: url.origin };
}
export function readRouterConfig(path: string | undefined): RouterConfig | undefined {
  if (!path) return undefined;
  if (!statSync(path).isFile() || statSync(path).size > 64 * 1024) throw new CatalogError("ROUTER_CONFIG_INVALID");
  const config = parseRouterConfig(JSON.parse(readFileSync(path, "utf8")));
  return { ...config, workerKeyFile: resolve(dirname(path), config.workerKeyFile), ownerKeyFile: resolve(dirname(path), config.ownerKeyFile) };
}
export function readRouterKey(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077) !== 0) throw new CatalogError("ROUTER_KEY_FILE_PERMISSIONS");
  const key = readFileSync(path, "utf8").trim();
  if (!key || /\s/.test(key)) throw new CatalogError("ROUTER_KEY_INVALID");
  return key;
}
