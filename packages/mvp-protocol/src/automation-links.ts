import { z } from "zod";

const target = z.object({ hostId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
/** Navigation only. These identifiers grant no pairing, read or write permission. */
export function automationSessionLink(base: string, hostId: string, sessionId: string): string {
  target.parse({ hostId, sessionId });
  const url = new URL(base);
  url.hash = new URLSearchParams({ flyxHost: hostId, flyxSession: sessionId }).toString();
  return url.href;
}
export function parseAutomationSessionLink(value: string): { hostId: string; sessionId: string } | undefined {
  try {
    const params = new URLSearchParams(new URL(value).hash.slice(1));
    if ([...params.keys()].some((key) => !["flyxHost", "flyxSession"].includes(key)) || params.getAll("flyxHost").length !== 1 || params.getAll("flyxSession").length !== 1) return undefined;
    return target.safeParse({ hostId: params.get("flyxHost"), sessionId: params.get("flyxSession") }).data;
  } catch { return undefined; }
}
