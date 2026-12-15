import {
  SESSION_CATALOG_CAPABILITY,CreateSessionV2Schema,RenameSessionV2Schema,ChangeSessionStatusV2Schema,ListSessionsV2Schema,SessionTargetV2Schema,StartTurnV2Schema,InterruptTurnV2Schema,
  ListSessionsV2ResponseSchema,SessionSnapshotV2Schema,CatalogMutationResponseSchema,ListWorkspacesResponseSchema,ListProviderInstancesResponseSchema,SessionExecutionResponseV2Schema,
  type CatalogMutationResponse,type SessionSummaryV2,type SessionSnapshotV2,type ListSessionsV2Response,type ListWorkspacesResponse,type ListProviderInstancesResponse,type SessionExecutionResponseV2,
  HOST_TURN_QUEUE_CAPABILITY, HOST_TURN_QUEUE_CONTROL_CAPABILITY, HOST_CHILD_TASK_CAPABILITY,
  QueueTurnRequestSchema, ListQueuedTurnsRequestSchema, CancelQueuedTurnRequestSchema, ResumeQueuedTurnsRequestSchema,
  EditQueuedTurnRequestSchema, MoveQueuedTurnRequestSchema,
  TURN_STEER_CAPABILITY, TURN_INTERRUPT_TARGET_CAPABILITY, SteerTurnV2Schema, SESSION_DIRECTORY_WATCH_CAPABILITY, SessionDirectoryWatchRequestSchema, SessionDirectoryWatchResponseSchema,
  ListQueuedTurnsResponseSchema, TurnQueueItemResponseSchema, ResumeQueuedTurnsResponseSchema,
  CreateChildTaskRequestSchema, CreateChildTaskResponseSchema, ListChildTasksRequestSchema, ListChildTasksResponseSchema,
  type ListQueuedTurnsResponse, type TurnQueueItemResponse, type ResumeQueuedTurnsResponse,
  type CreateChildTaskResponse, type ListChildTasksResponse,
} from "@flyx/mvp-protocol";
import {ClientError, isRecord} from "./common.js";
import type { DraftCommandOptions, FlyxClient } from "./client.js";
import type { DraftKey } from "./types.js";

export interface SessionClientPort {
  supportsCapability(capability:string):boolean;
  request<T=unknown>(method:string,payload?:unknown):Promise<T>;
  command<T=unknown>(method:string,payload?:unknown,commandId?:string):Promise<T>;
}
export type SessionClientOptions = {commandId?:()=>string};
/** Use the public authenticated FlyxClient port; mutations retain its durable Outbox. */
export class SessionClient {
  constructor(private readonly port:SessionClientPort,private readonly options:SessionClientOptions={}) {}
  private requireCapability(capability: string): void {
    if (!this.port.supportsCapability(capability)) {
      const feature = capability === HOST_TURN_QUEUE_CAPABILITY ? "the Host Turn queue"
        : capability === HOST_TURN_QUEUE_CONTROL_CAPABILITY ? "versioned queue controls"
        : capability === HOST_CHILD_TASK_CAPABILITY ? "same-Host child tasks"
        : capability === TURN_INTERRUPT_TARGET_CAPABILITY ? "interrupting the displayed Turn"
        : capability === TURN_STEER_CAPABILITY ? "appending to a running Turn" : "the Session catalog";
      throw new ClientError("CAPABILITY_UNSUPPORTED", `Host has not negotiated ${feature}`);
    }
  }
  private async read<T>(method:string,input:unknown,schema:{parse(value:unknown):T},capability:string=SESSION_CATALOG_CAPABILITY):Promise<T> {
    this.requireCapability(capability);const response=await this.port.request<unknown>(method,input);
    if (method === "session.list" && isRecord(response) && isRecord(response.boundedContent) && response.boundedContent.truncated === true) {
      throw new ClientError("RESPONSE_TOO_LARGE", "The Session directory needs a smaller page");
    }
    try{return schema.parse(response);}catch{throw new ClientError("INVALID_RPC_RESPONSE","Host returned an invalid Session response",{method});}
  }
  private async write<T>(method:string,input:unknown,commandId:string|undefined,schema:{parse(value:unknown):T},capability:string=SESSION_CATALOG_CAPABILITY):Promise<T> {
    this.requireCapability(capability);const id=commandId??this.options.commandId?.()??globalThis.crypto?.randomUUID?.();
    if(!id)throw new ClientError("COMMAND_ID_UNAVAILABLE","A cryptographic command identity source is required");
    if(!id||id.length>128)throw new ClientError("INVALID_COMMAND_ID","Invalid command identity");
    const response=await this.port.command<unknown>(method,input,id);
    try {
      const parsed=schema.parse(response);
      if(!parsed||typeof parsed!=="object"||!("receipt" in parsed)||!parsed.receipt||typeof parsed.receipt!=="object"||!("commandId" in parsed.receipt)||parsed.receipt.commandId!==id)throw new Error("Receipt identity changed");
      return parsed;
    }catch{throw new ClientError("INVALID_RPC_RESPONSE","Host returned an invalid Session command response",{method});}
  }
  async list(input:unknown={}):Promise<ListSessionsV2Response> {
    const parsed=ListSessionsV2Schema.parse(input);const response=await this.read("session.list",parsed,ListSessionsV2ResponseSchema);
    if(response.sessions.length>parsed.limit||response.sessions.some((session)=>parsed.workspaceId&&session.workspaceId!==parsed.workspaceId||!parsed.includeArchived&&session.status==="archived"||parsed.afterSessionId&&session.sessionId<=parsed.afterSessionId))throw new ClientError("SESSION_TARGET_MISMATCH","Session directory differs from the requested scope");
    const ids=response.sessions.map((session)=>session.sessionId);if(new Set(ids).size!==ids.length||response.nextSessionId&&response.nextSessionId!==ids.at(-1))throw new ClientError("INVALID_RPC_RESPONSE","Session directory cursor is invalid");
    return response;
  }
  async watchDirectory(enabled: boolean): Promise<void> {
    const input = SessionDirectoryWatchRequestSchema.parse({ enabled });
    const response = await this.read("session.watchDirectory", input, SessionDirectoryWatchResponseSchema, SESSION_DIRECTORY_WATCH_CAPABILITY);
    if (response.watching !== enabled) throw new ClientError("INVALID_RPC_RESPONSE", "Host directory watch state did not match the request");
  }
  async getSnapshot(input:unknown):Promise<SessionSnapshotV2> {
    const parsed=SessionTargetV2Schema.parse(input);const response=await this.read("session.getSnapshot",parsed,SessionSnapshotV2Schema);
    if(response.session.sessionId!==parsed.sessionId||response.activeTurn&&response.activeTurn.sessionId!==parsed.sessionId)throw new ClientError("SESSION_TARGET_MISMATCH","Snapshot belongs to a different Session");return response;
  }
  listWorkspaces():Promise<ListWorkspacesResponse>{return this.read("workspace.list",{},ListWorkspacesResponseSchema);}
  listProviders():Promise<ListProviderInstancesResponse>{return this.read("provider.list",{},ListProviderInstancesResponseSchema);}
  private target(response:CatalogMutationResponse,sessionId:string):CatalogMutationResponse {
    if(response.session.sessionId!==sessionId||response.receipt.targetSessionId!==sessionId)throw new ClientError("SESSION_TARGET_MISMATCH","Mutation belongs to a different Session");return response;
  }
  async createNew(input:unknown,commandId?:string):Promise<CatalogMutationResponse> {
    const parsed=CreateSessionV2Schema.parse(input);const response=await this.write("session.createNew",parsed,commandId,CatalogMutationResponseSchema);
    if(response.session.workspaceId!==parsed.workspaceId||response.session.providerInstanceId!==parsed.providerInstanceId||response.session.sessionId!==response.receipt.targetSessionId)throw new ClientError("SESSION_TARGET_MISMATCH","Created Session differs from its requested binding");return response;
  }
  async rename(input:unknown,commandId?:string):Promise<CatalogMutationResponse> {const parsed=RenameSessionV2Schema.parse(input);return this.target(await this.write("session.rename",parsed,commandId,CatalogMutationResponseSchema),parsed.sessionId);}
  async archive(input:unknown,commandId?:string):Promise<CatalogMutationResponse> {return this.status("session.archive",input,commandId);}
  async unarchive(input:unknown,commandId?:string):Promise<CatalogMutationResponse> {return this.status("session.unarchive",input,commandId);}
  async closeRuntime(input:unknown,commandId?:string):Promise<CatalogMutationResponse> {return this.status("session.closeRuntime",input,commandId);}
  private async status(method:string,input:unknown,commandId?:string):Promise<CatalogMutationResponse>{const parsed=ChangeSessionStatusV2Schema.parse(input);return this.target(await this.write(method,parsed,commandId,CatalogMutationResponseSchema),parsed.sessionId);}
  async startTurn(input:unknown,commandId?:string):Promise<SessionExecutionResponseV2>{const parsed=StartTurnV2Schema.parse(input);return this.execution("session.startTurn",parsed,parsed.sessionId,commandId);}
  async interrupt(input: unknown, commandId?: string): Promise<SessionExecutionResponseV2> {
    const target = InterruptTurnV2Schema.parse(input);
    if (target.turnId === undefined && this.port.supportsCapability(TURN_INTERRUPT_TARGET_CAPABILITY)) {
      throw new ClientError("INTERRUPT_TARGET_REQUIRED", "Select the active Turn before interrupting");
    }
    if (target.turnId !== undefined) this.requireCapability(TURN_INTERRUPT_TARGET_CAPABILITY);
    const result = await this.execution("session.interrupt", target, target.sessionId, commandId);
    if (target.turnId !== undefined) assertInterruptReceiptTarget(result, { sessionId: target.sessionId, turnId: target.turnId });
    return result;
  }
  async steerTurn(input: unknown, commandId?: string): Promise<SessionExecutionResponseV2> {
    const target = SteerTurnV2Schema.parse(input);
    const response = await this.write("session.steerTurn", target, commandId, SessionExecutionResponseV2Schema, TURN_STEER_CAPABILITY);
    return parseSteerTurnReceipt(response, target, response.receipt.commandId);
  }
  private async execution(method:string,input:unknown,sessionId:string,commandId?:string):Promise<SessionExecutionResponseV2> {
    const response=await this.write(method,input,commandId,SessionExecutionResponseV2Schema);
    if(response.sessionId!==sessionId||response.receipt.targetSessionId!==sessionId)throw new ClientError("SESSION_TARGET_MISMATCH","Execution belongs to a different Session");return response;
  }
  async listQueuedTurns(input: unknown): Promise<ListQueuedTurnsResponse> {
    const parsed = ListQueuedTurnsRequestSchema.parse(input);
    const versioned = this.port.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY);
    const response = await this.read("session.listQueuedTurns", parsed, ListQueuedTurnsResponseSchema, HOST_TURN_QUEUE_CAPABILITY);
    this.requireQueueTarget(response.sessionId, parsed.sessionId);
    if (versioned && (response.queueVersion === undefined || response.paused !== (response.pauseVersion !== undefined))) {
      throw new ClientError("INVALID_RPC_RESPONSE", "Host did not identify the current queue and pause versions");
    }
    const ids = new Set<string>();
    for (const item of response.items) {
      this.requireQueueTarget(item.sessionId, parsed.sessionId);
      if (ids.has(item.queueId)) throw new ClientError("INVALID_RPC_RESPONSE", "Host returned duplicate queue entries");
      ids.add(item.queueId);
    }
    return response;
  }
  async queueTurn(input: unknown, commandId?: string): Promise<TurnQueueItemResponse> {
    const parsed = QueueTurnRequestSchema.parse(input);
    const response = await this.write("session.queueTurn", parsed, commandId, TurnQueueItemResponseSchema, HOST_TURN_QUEUE_CAPABILITY);
    this.requireQueueTarget(response.sessionId, parsed.sessionId);
    return response;
  }
  async cancelQueuedTurn(input: unknown, commandId?: string): Promise<TurnQueueItemResponse> {
    const parsed = CancelQueuedTurnRequestSchema.parse(input);
    const response = await this.write("session.cancelQueuedTurn", parsed, commandId, TurnQueueItemResponseSchema, HOST_TURN_QUEUE_CAPABILITY);
    return this.queueItemTarget(response, parsed);
  }
  async resumeQueuedTurns(input: unknown, commandId?: string): Promise<ResumeQueuedTurnsResponse> {
    const parsed = ResumeQueuedTurnsRequestSchema.parse(input);
    if (parsed.expectedPauseVersion !== undefined) this.requireCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY);
    else if (this.port.supportsCapability(HOST_TURN_QUEUE_CONTROL_CAPABILITY)) {
      throw new ClientError("QUEUE_PAUSE_VERSION_REQUIRED", "Refresh the queue and resume the current pause");
    }
    const response = await this.write("session.resumeQueuedTurns", parsed, commandId, ResumeQueuedTurnsResponseSchema, HOST_TURN_QUEUE_CAPABILITY);
    this.requireQueueTarget(response.sessionId, parsed.sessionId);
    return response;
  }
  async editQueuedTurn(input: unknown, commandId?: string): Promise<TurnQueueItemResponse> {
    const parsed = EditQueuedTurnRequestSchema.parse(input);
    const response = await this.write("session.editQueuedTurn", parsed, commandId, TurnQueueItemResponseSchema, HOST_TURN_QUEUE_CONTROL_CAPABILITY);
    return this.queueItemTarget(response, parsed);
  }
  async moveQueuedTurn(input: unknown, commandId?: string): Promise<TurnQueueItemResponse> {
    const parsed = MoveQueuedTurnRequestSchema.parse(input);
    const response = await this.write("session.moveQueuedTurn", parsed, commandId, TurnQueueItemResponseSchema, HOST_TURN_QUEUE_CONTROL_CAPABILITY);
    return this.queueItemTarget(response, parsed);
  }
  private queueItemTarget(response: TurnQueueItemResponse, target: { sessionId: string; queueId: string }): TurnQueueItemResponse {
    this.requireQueueTarget(response.sessionId, target.sessionId);
    if (response.item.queueId !== target.queueId) throw new ClientError("TURN_QUEUE_TARGET_MISMATCH", "Queue result belongs to a different item");
    return response;
  }
  private requireQueueTarget(actualSessionId: string, sessionId: string): void {
    if (actualSessionId !== sessionId) throw new ClientError("SESSION_TARGET_MISMATCH", "Queue belongs to a different Session");
  }
  async listChildTasks(input: unknown): Promise<ListChildTasksResponse> {
    const target = ListChildTasksRequestSchema.parse(input);
    const response = await this.read("session.listChildTasks", target, ListChildTasksResponseSchema, HOST_CHILD_TASK_CAPABILITY);
    if (response.sessionId !== target.sessionId || response.parentTurnId !== target.parentTurnId) {
      throw new ClientError("SESSION_TARGET_MISMATCH", "Child tasks belong to a different parent Session or Turn");
    }
    const childIds = new Set(response.children.map((child) => child.sessionId));
    const queueIds = new Set(response.children.map((child) => child.queueId));
    if (childIds.size !== response.children.length || queueIds.size !== response.children.length) {
      throw new ClientError("INVALID_RPC_RESPONSE", "Host returned duplicate child tasks");
    }
    return response;
  }
  async createChildTask(input: unknown, commandId?: string): Promise<CreateChildTaskResponse> {
    const target = CreateChildTaskRequestSchema.parse(input);
    const response = await this.write("session.createChildTask", target, commandId, CreateChildTaskResponseSchema, HOST_CHILD_TASK_CAPABILITY);
    if (!matchesChildTaskTarget(response, target)) {
      throw new ClientError("SESSION_TARGET_MISMATCH", "Child task belongs to a different parent Session, Turn or workspace");
    }
    return response;
  }
}

export function matchesChildTaskTarget(response: CreateChildTaskResponse, target: ReturnType<typeof CreateChildTaskRequestSchema.parse>): boolean {
  return response.sessionId === target.sessionId && response.child.parentTurnId === target.parentTurnId
    && (target.workspaceId === undefined || response.child.workspaceId === target.workspaceId);
}

export function interruptibleTurnId(snapshot: unknown, sessionId: string): string | undefined {
  if (!isRecord(snapshot) || !isRecord(snapshot.session) || snapshot.session.sessionId !== sessionId
    || snapshot.session.activityState === "outcome_unknown" || !isRecord(snapshot.activeTurn)) return;
  const turn = snapshot.activeTurn;
  if (turn.sessionId === sessionId && typeof turn.id === "string" && turn.id.length > 0
    && (turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval")) return turn.id;
}

export function assertInterruptReceiptTarget(result: SessionExecutionResponseV2, target: { sessionId: string; turnId: string }): void {
  if (result.sessionId !== target.sessionId || result.turnId !== target.turnId) {
    throw new ClientError("INVALID_RPC_RESPONSE", "Interrupt receipt belongs to a different Session or Turn");
  }
}

const steerStatusByReceiptState = {
  accepted: "accepted",
  completed: "delivered",
  failed: "not_dispatched",
  cancelled: "not_dispatched",
  outcome_unknown: "outcome_unknown",
} as const;

export function parseSteerTurnReceipt(value: unknown, target: { sessionId: string; turnId: string }, commandId: string): SessionExecutionResponseV2 {
  const result = SessionExecutionResponseV2Schema.safeParse(value);
  if (!result.success || result.data.sessionId !== target.sessionId || result.data.turnId !== target.turnId
    || result.data.receipt.commandId !== commandId) {
    throw new ClientError("INVALID_RPC_RESPONSE", "Steer receipt does not match the original Session, Turn and command");
  }
  if (result.data.status !== steerStatusByReceiptState[result.data.receipt.state]) {
    throw new ClientError("INVALID_RPC_RESPONSE", "Steer receipt state does not match its outcome");
  }
  return result.data;
}

/** Shares the original Turn action with the existing atomic draft/command handoff. */
export async function steerTurnFromDraft(client: Pick<FlyxClient, "supportsCapability" | "commandFromDraft">,
  input: unknown, key: DraftKey, options: DraftCommandOptions = {}): Promise<SessionExecutionResponseV2> {
  if (!client.supportsCapability(TURN_STEER_CAPABILITY)) throw new ClientError("CAPABILITY_UNSUPPORTED", "Host does not support appending to a running Turn");
  const target = SteerTurnV2Schema.parse(input);
  if (target.sessionId !== key.sessionId) throw new ClientError("DRAFT_SESSION_MISMATCH", "Steer targets another draft Session");
  const commandId = options.commandId ?? globalThis.crypto?.randomUUID?.();
  if (!commandId || commandId.length > 128) throw new ClientError("INVALID_COMMAND_ID", "Invalid steer command identity");
  const result = await client.commandFromDraft("session.steerTurn", target, key, { ...options, commandId });
  return parseSteerTurnReceipt(result, target, commandId);
}
export type {SessionSummaryV2};
