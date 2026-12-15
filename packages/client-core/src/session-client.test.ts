import {describe,expect,it,vi} from "vitest";
import {HOST_CHILD_TASK_CAPABILITY, HOST_TURN_QUEUE_CAPABILITY, HOST_TURN_QUEUE_CONTROL_CAPABILITY, SESSION_CATALOG_CAPABILITY, SESSION_DIRECTORY_WATCH_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY, TURN_STEER_CAPABILITY, type SessionSummaryV2, type TurnQueueItem} from "@flyx/mvp-protocol";
import {SessionClient,type SessionClientPort} from "./session-client.js";

const summary=(sessionId="session-one"):SessionSummaryV2=>({sessionId,workspaceId:"workspace-one",providerInstanceId:"instance-claude",provider:"claude",title:"One",status:"active",activityState:"idle",headSequence:1,revision:1,residency:"unloaded",nativeSessionAvailable:false,createdAt:"2026-10-15T00:00:00Z",updatedAt:"2026-10-15T00:00:00Z"});
function fixture(response:unknown,enabled=true){
  const request=vi.fn(async(_method:string,_payload:unknown)=>response);
  const command=vi.fn(async(_method:string,_payload:unknown,_id?:string)=>response);
  const supportsCapability=vi.fn((name:string)=>enabled&&name===SESSION_CATALOG_CAPABILITY);
  const port:SessionClientPort={supportsCapability,request:<T>(method:string,payload?:unknown)=>request(method,payload) as Promise<T>,command:<T>(method:string,payload?:unknown,id?:string)=>command(method,payload,id) as Promise<T>};
  return {client:new SessionClient(port,{commandId:()=>"generated-command"}),request,command,supportsCapability};
}
const mutation=(session=summary(),commandId="command-one",state="completed")=>({session,receipt:{commandId,targetSessionId:session.sessionId,state}});

describe("typed Session client",()=>{
  it("watches the directory through the read port and validates the Host acknowledgement", async () => {
    const f = fixture({ watching: true });
    await expect(f.client.watchDirectory(true)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.request).not.toHaveBeenCalled();
    f.supportsCapability.mockImplementation((value) => value === SESSION_DIRECTORY_WATCH_CAPABILITY);
    await expect(f.client.watchDirectory(true)).resolves.toBeUndefined();
    expect(f.request).toHaveBeenCalledWith("session.watchDirectory", { enabled: true });
    await expect(f.client.watchDirectory(false)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    expect(f.command).not.toHaveBeenCalled();
  });

  it("keeps the ended status tied to the original steer command and Turn", async () => {
    const input = { sessionId: "session-one", turnId: "turn-one", prompt: "append" };
    const ended = { sessionId: input.sessionId, turnId: input.turnId, status: "not_dispatched", reasonCode: "STEER_TARGET_NOT_ACTIVE",
      receipt: { commandId: "generated-command", targetSessionId: input.sessionId, state: "failed" } };
    const f = fixture(ended);
    await expect(f.client.steerTurn(input)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.command).not.toHaveBeenCalled();
    f.supportsCapability.mockImplementation((capability) => capability === TURN_STEER_CAPABILITY);
    await expect(f.client.steerTurn(input)).resolves.toEqual(ended);
    expect(f.command).toHaveBeenLastCalledWith("session.steerTurn", input, "generated-command");
    f.command.mockResolvedValue({ ...ended, status: "delivered" });
    await expect(f.client.steerTurn(input)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
  });

  it("requires the authenticated capability before invoking a public read or durable write",async()=>{
    const f=fixture({},false);
    await expect(f.client.list()).rejects.toMatchObject({code:"CAPABILITY_UNSUPPORTED"});
    await expect(f.client.createNew({workspaceId:"workspace-one",providerInstanceId:"instance-claude"})).rejects.toMatchObject({code:"CAPABILITY_UNSUPPORTED"});
    expect(f.request).not.toHaveBeenCalled();expect(f.command).not.toHaveBeenCalled();
  });
  it("creates a Host-scoped command through the durable public port without current Session inference",async()=>{
    const f=fixture(mutation(summary("new-session"),"generated-command"));
    const response=await f.client.createNew({workspaceId:"workspace-one",providerInstanceId:"instance-claude",title:"Fresh"});
    expect(response.session.sessionId).toBe("new-session");
    expect(f.command).toHaveBeenCalledWith("session.createNew",{workspaceId:"workspace-one",providerInstanceId:"instance-claude",title:"Fresh"},"generated-command");
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each(["accepted","completed","failed","cancelled","outcome_unknown"])("preserves the persisted %s receipt independently of Session status",async(state)=>{
    const f=fixture(mutation(summary(),"command-one",state));
    const result=await f.client.closeRuntime({sessionId:"session-one",expectedRevision:1},"command-one");
    expect(result.receipt.state).toBe(state);expect(result.session.status).toBe("active");
  });
  it.each([
    {receipt:{commandId:"foreign-command",targetSessionId:"session-one",state:"completed"}},
    {receipt:{commandId:"command-one",targetSessionId:"foreign-session",state:"completed"}},
    {receipt:{commandId:"command-one",targetSessionId:"session-one",state:"active"}},
    {receipt:undefined},
  ])("rejects missing, changed and invalid command receipt identity",async(change)=>{
    const f=fixture({...mutation(),...change});
    await expect(f.client.rename({sessionId:"session-one",expectedRevision:1,title:"New"},"command-one")).rejects.toMatchObject({code:"INVALID_RPC_RESPONSE"});
  });
  it("validates the actual create binding and explicit target in every mutation",async()=>{
    const wrongCreate=fixture(mutation({...summary(),providerInstanceId:"instance-codex"}));
    await expect(wrongCreate.client.createNew({workspaceId:"workspace-one",providerInstanceId:"instance-claude"},"command-one")).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
    const foreign=fixture(mutation(summary("foreign-session")));
    await expect(foreign.client.archive({sessionId:"session-one",expectedRevision:1},"command-one")).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
  });
  it("rejects a snapshot or active Turn belonging to another Session",async()=>{
    const f=fixture({session:summary("foreign-session"),pendingApprovals:[]});
    await expect(f.client.getSnapshot({sessionId:"session-one"})).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
    f.request.mockResolvedValue({session:summary(),pendingApprovals:[],activeTurn:{id:"turn",sessionId:"foreign-session",commandId:"turn-command",status:"running",prompt:"hello"}});
    await expect(f.client.getSnapshot({sessionId:"session-one"})).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
  });
  it("enforces the bounded workspace/archive/cursor directory scope",async()=>{
    const f=fixture({sessions:[summary()]});
    expect((await f.client.list({workspaceId:"workspace-one",limit:1})).sessions).toHaveLength(1);
    f.request.mockResolvedValue({sessions:[summary(),summary()]});
    await expect(f.client.list()).rejects.toMatchObject({code:"INVALID_RPC_RESPONSE"});
    f.request.mockResolvedValue({sessions:[{...summary(),status:"archived"}]});
    await expect(f.client.list({includeArchived:false})).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
    f.request.mockResolvedValue({sessions:[summary()],nextSessionId:"unrelated"});
    await expect(f.client.list()).rejects.toMatchObject({code:"INVALID_RPC_RESPONSE"});
  });
  it("signals a truncated directory page so the reader can request a smaller page", async () => {
    const f = fixture({ boundedContent: { truncated: true } });
    await expect(f.client.list({ limit: 200 })).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    await expect(f.client.getSnapshot({ sessionId: "session-one" })).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
  });
  it("binds execution responses to the requested Session and generated command identity",async()=>{
    const f=fixture({sessionId:"session-one",turnId:"turn-one",status:"accepted",receipt:{commandId:"generated-command",targetSessionId:"session-one",state:"accepted"}});
    expect((await f.client.startTurn({sessionId:"session-one",prompt:"hello",clientMessageId:"message-one"})).receipt.state).toBe("accepted");
    expect(f.command).toHaveBeenCalledWith("session.startTurn",{sessionId:"session-one",prompt:"hello",clientMessageId:"message-one"},"generated-command");
    f.command.mockResolvedValue({sessionId:"foreign-session",status:"accepted",receipt:{commandId:"command-one",targetSessionId:"foreign-session",state:"accepted"}});
    await expect(f.client.interrupt({sessionId:"session-one"},"command-one")).rejects.toMatchObject({code:"SESSION_TARGET_MISMATCH"});
  });

  it("requires a matching Turn for a negotiated interrupt and keeps the old Host request shape", async () => {
    const target = { sessionId: "session-one", turnId: "turn-one", expectedRevision: 3 };
    const result = { sessionId: target.sessionId, turnId: target.turnId, status: "accepted",
      receipt: { commandId: "generated-command", targetSessionId: target.sessionId, state: "accepted" } };
    const f = fixture(result);
    await expect(f.client.interrupt(target)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.command).not.toHaveBeenCalled();
    await expect(f.client.interrupt({ sessionId: target.sessionId, expectedRevision: 3 })).resolves.toEqual(result);
    expect(f.command).toHaveBeenLastCalledWith("session.interrupt", { sessionId: target.sessionId, expectedRevision: 3 }, "generated-command");

    f.supportsCapability.mockImplementation((name) => name === SESSION_CATALOG_CAPABILITY || name === TURN_INTERRUPT_TARGET_CAPABILITY);
    f.command.mockClear();
    await expect(f.client.interrupt({ sessionId: target.sessionId })).rejects.toMatchObject({ code: "INTERRUPT_TARGET_REQUIRED" });
    expect(f.command).not.toHaveBeenCalled();
    await expect(f.client.interrupt(target)).resolves.toEqual(result);
    expect(f.command).toHaveBeenLastCalledWith("session.interrupt", target, "generated-command");
    f.command.mockResolvedValue({ ...result, turnId: "turn-two" });
    await expect(f.client.interrupt(target)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
  });
});

const queuedTurn: TurnQueueItem = {
  queueId: "queue-one", sessionId: "session-one", queuedAt: "2026-11-28T00:00:00Z", state: "queued",
};
const queueReceipt = { commandId: "generated-command", targetSessionId: "session-one", state: "completed" };

describe("Host Turn queue client", () => {
  it("keeps queue operations disabled until the dedicated capability is negotiated", async () => {
    const f = fixture({});
    await expect(f.client.listQueuedTurns({ sessionId: "session-one" })).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    await expect(f.client.queueTurn({ sessionId: "session-one", prompt: "later" })).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.command).not.toHaveBeenCalled();
  });

  it("reuses durable command IDs across the queue, cancel, and resume methods", async () => {
    const f = fixture({ sessionId: "session-one", item: queuedTurn, receipt: queueReceipt });
    f.supportsCapability.mockImplementation((name) => name === HOST_TURN_QUEUE_CAPABILITY);
    const input = { sessionId: "session-one", expectedRevision: 4, prompt: "later", clientMessageId: "message-one" };
    await expect(f.client.queueTurn(input)).resolves.toEqual({ sessionId: "session-one", item: queuedTurn, receipt: queueReceipt });
    expect(f.command).toHaveBeenLastCalledWith("session.queueTurn", input, "generated-command");

    f.command.mockResolvedValue({ sessionId: "session-one", item: { ...queuedTurn, state: "cancelled" }, receipt: { ...queueReceipt, commandId: "cancel" } });
    const target = { sessionId: "session-one", queueId: "queue-one" };
    await expect(f.client.cancelQueuedTurn(target, "cancel")).resolves.toMatchObject({ item: { state: "cancelled" } });
    expect(f.command).toHaveBeenLastCalledWith("session.cancelQueuedTurn", target, "cancel");

    f.command.mockResolvedValue({ sessionId: "session-one", paused: false, receipt: queueReceipt });
    await expect(f.client.resumeQueuedTurns({ sessionId: "session-one" })).resolves.toMatchObject({ paused: false });
    expect(f.command).toHaveBeenLastCalledWith("session.resumeQueuedTurns", { sessionId: "session-one" }, "generated-command");
  });

  it("rejects duplicate listings, cross-Session items and a cancel receipt for another queue item", async () => {
    const f = fixture({ sessionId: "session-one", paused: true, items: [queuedTurn] });
    f.supportsCapability.mockImplementation((name) => name === HOST_TURN_QUEUE_CAPABILITY);
    await expect(f.client.listQueuedTurns({ sessionId: "session-one" })).resolves.toMatchObject({ paused: true, items: [queuedTurn] });
    expect(f.request).toHaveBeenLastCalledWith("session.listQueuedTurns", { sessionId: "session-one" });
    f.request.mockResolvedValue({ sessionId: "session-one", paused: true, items: [queuedTurn, queuedTurn] });
    await expect(f.client.listQueuedTurns({ sessionId: "session-one" })).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    f.request.mockResolvedValue({ sessionId: "session-one", paused: true, items: [{ ...queuedTurn, sessionId: "foreign" }] });
    await expect(f.client.listQueuedTurns({ sessionId: "session-one" })).rejects.toMatchObject({ code: "SESSION_TARGET_MISMATCH" });
    f.command.mockResolvedValue({ sessionId: "session-one", item: { ...queuedTurn, queueId: "foreign", state: "cancelled" }, receipt: queueReceipt });
    await expect(f.client.cancelQueuedTurn({ sessionId: "session-one", queueId: "queue-one" })).rejects.toMatchObject({ code: "TURN_QUEUE_TARGET_MISMATCH" });
  });

  it("requires the listed pause version for negotiated resume and sends it unchanged", async () => {
    const target = { sessionId: "session-one" };
    const resume = { ...target, expectedPauseVersion: "pause-original" };
    const f = fixture({ ...target, paused: true, queueVersion: "order-original", items: [queuedTurn] });
    f.supportsCapability.mockImplementation((name) => name === HOST_TURN_QUEUE_CAPABILITY);
    await expect(f.client.resumeQueuedTurns(resume)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });

    f.supportsCapability.mockImplementation((name) => name === HOST_TURN_QUEUE_CAPABILITY || name === HOST_TURN_QUEUE_CONTROL_CAPABILITY);
    await expect(f.client.resumeQueuedTurns(target)).rejects.toMatchObject({ code: "QUEUE_PAUSE_VERSION_REQUIRED" });
    expect(f.command).not.toHaveBeenCalled();
    await expect(f.client.listQueuedTurns(target)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
    f.request.mockResolvedValue({ ...target, paused: true, pauseVersion: resume.expectedPauseVersion, queueVersion: "order-original", items: [queuedTurn] });
    await expect(f.client.listQueuedTurns(target)).resolves.toMatchObject({ paused: true, pauseVersion: resume.expectedPauseVersion });
    f.command.mockResolvedValue({ ...target, paused: false, receipt: queueReceipt });
    await expect(f.client.resumeQueuedTurns(resume)).resolves.toMatchObject({ paused: false });
    expect(f.command).toHaveBeenCalledWith("session.resumeQueuedTurns", resume, "generated-command");
  });

  it("submits versioned edits and moves only for the selected queue item", async () => {
    const target = { sessionId: "session-one", queueId: "queue-one" };
    const edit = { ...target, prompt: "revised next Turn", expectedItemRevision: 0 };
    const move = { ...target, beforeQueueId: null, expectedQueueVersion: "original-order" };
    const f = fixture({ sessionId: target.sessionId, item: queuedTurn, receipt: queueReceipt });
    f.supportsCapability.mockImplementation((name) => name === HOST_TURN_QUEUE_CAPABILITY);
    await expect(f.client.editQueuedTurn(edit)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    await expect(f.client.moveQueuedTurn(move)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.command).not.toHaveBeenCalled();

    f.supportsCapability.mockReturnValue(true);
    await expect(f.client.editQueuedTurn(edit)).resolves.toMatchObject({ item: target });
    expect(f.command).toHaveBeenLastCalledWith("session.editQueuedTurn", edit, "generated-command");
    await expect(f.client.moveQueuedTurn(move)).resolves.toMatchObject({ item: target });
    expect(f.command).toHaveBeenLastCalledWith("session.moveQueuedTurn", move, "generated-command");
    f.command.mockResolvedValue({ sessionId: target.sessionId, item: { ...queuedTurn, queueId: "different-item" }, receipt: queueReceipt });
    await expect(f.client.moveQueuedTurn(move)).rejects.toMatchObject({ code: "TURN_QUEUE_TARGET_MISMATCH" });
  });
});

describe("same-Host child task client", () => {
  const target = { sessionId: "session-one", parentTurnId: "parent-turn" };
  const input = { ...target, workspaceId: "child-workspace", prompt: "Investigate the failing test" };
  const child = { sessionId: "child-session", parentTurnId: target.parentTurnId, workspaceId: input.workspaceId,
    queueId: "child-queue", state: "queued", createdAt: "2026-12-12T00:00:00Z" };

  it("creates exactly the target parent's child through the durable port and checks workspace binding", async () => {
    const result = { sessionId: target.sessionId, child, receipt: queueReceipt };
    const f = fixture(result);
    await expect(f.client.createChildTask(input)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.command).not.toHaveBeenCalled();
    f.supportsCapability.mockImplementation((name) => name === HOST_CHILD_TASK_CAPABILITY);
    await expect(f.client.createChildTask(input)).resolves.toEqual(result);
    expect(f.command).toHaveBeenCalledWith("session.createChildTask", input, "generated-command");
    f.command.mockResolvedValue({ ...result, child: { ...child, workspaceId: "other-workspace" } });
    await expect(f.client.createChildTask(input)).rejects.toMatchObject({ code: "SESSION_TARGET_MISMATCH" });
  });

  it("loads child results only for the named parent Turn and rejects duplicate links", async () => {
    const completed = { ...child, state: "completed", turnId: "child-turn", resultExcerpt: "Test now passes" };
    const f = fixture({ ...target, children: [completed] });
    await expect(f.client.listChildTasks(target)).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });
    expect(f.request).not.toHaveBeenCalled();
    f.supportsCapability.mockImplementation((name) => name === HOST_CHILD_TASK_CAPABILITY);
    await expect(f.client.listChildTasks(target)).resolves.toEqual({ ...target, children: [completed] });
    expect(f.request).toHaveBeenCalledWith("session.listChildTasks", target);
    f.request.mockResolvedValue({ ...target, parentTurnId: "other-turn", children: [] });
    await expect(f.client.listChildTasks(target)).rejects.toMatchObject({ code: "SESSION_TARGET_MISMATCH" });
    f.request.mockResolvedValue({ ...target, children: [child, { ...child, sessionId: "different-child" }] });
    await expect(f.client.listChildTasks(target)).rejects.toMatchObject({ code: "INVALID_RPC_RESPONSE" });
  });
});
