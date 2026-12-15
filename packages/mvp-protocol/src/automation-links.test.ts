import { describe, expect, it } from "vitest";
import { automationSessionLink, parseAutomationSessionLink } from "./automation-links.js";

describe("automation session navigation", () => {
  it("round trips only Host and Session identifiers", () => {
    const link = automationSessionLink("https://flyx.example/", "host-1", "session-2");
    expect(parseAutomationSessionLink(link)).toEqual({ hostId: "host-1", sessionId: "session-2" });
    expect(new URL(link).search).toBe("");
    expect(parseAutomationSessionLink(link + "&offer=credential")).toBeUndefined();
    expect(parseAutomationSessionLink(link + "&flyxHost=another")).toBeUndefined();
    expect(parseAutomationSessionLink("https://flyx.example/#flyxHost=h&flyxSession=%3Cscript%3E")).toBeUndefined();
  });
});
