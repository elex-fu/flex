import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionOverviewState } from "@flyx/client-core";
import { WebSessionOverview } from "../src/components/session-overview.js";
import type { useHost } from "../src/use-host.js";

const current: SessionOverviewState = {
  hostId: "host",
  status: "ready",
  rows: [{
    sessionId: "original",
    title: "Review change",
    workspaceId: "checkout",
    workspaceLabel: "Review checkout",
    activityState: "waiting_approval",
    residency: "loaded",
    attention: ["approval"],
  }],
};

function render(state: SessionOverviewState, online: boolean) {
  const host = {
    connection: { profile: { hostId: "host" }, transportGeneration: 2 },
    selectedSessionId: "original",
    sessionOverviewState: state,
    online,
  } as ReturnType<typeof useHost>;
  return renderToStaticMarkup(createElement(WebSessionOverview, { host }));
}

test("shows the workspace and pending approval beside the selected Session", () => {
  const html = render(current, true);
  assert.match(html, /aria-current="true">Review change/);
  assert.match(html, /Review checkout/);
  assert.match(html, /等待响应<strong>待审批/);
});

test("retains offline status with selection disabled and hides another Host's rows", () => {
  const html = render({ ...current, status: "stale" }, false);
  assert.match(html, /离线 · 上次同步的会话状态/);
  assert.match(html, /aria-current="true" disabled="">Review change/);
  assert.doesNotMatch(render({ ...current, hostId: "other" }, true), /Review change|Review checkout|待审批/);
});
