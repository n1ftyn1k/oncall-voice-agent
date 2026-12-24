import { isConfirmation, type Audit, type AuditEntry, type Tool, type ToolArgs } from "./agent.ts";
import type { Incident } from "./incident.ts";
import type { ChatMessage, Llm, LlmChunk, ToolCall } from "./llm.ts";

// Message shapes from https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
export type IncomingMessage =
  | { type: "setup"; callSid?: string; customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: "dtmf"; digit: string }
  | { type: "info" }
  | { type: "error"; description: string };

export type OutgoingMessage = { type: "text"; token: string; last: boolean };

const FALLBACK_REPLY = "Sorry, I hit a problem on my side. Could you say that again?";
// Said by the server itself, so the caller never waits in silence while tools run.
const HOLD_ON = "One moment.";
const ACKNOWLEDGE_CONFIRM = "Okay, doing that now.";
const GAVE_UP = "I could not finish that. Could you ask me again?";
/** The key that confirms a waiting change, for noisy lines and accents speech-to-text gets wrong. */
const CONFIRM_KEY = "1";
/** Longest the model may go without a word before the caller hears an apology instead. */
const STALL_MS = 12_000;
/** Model round trips per turn, so a model stuck calling tools cannot hold the line forever. */
const MAX_TOOL_ROUNDS = 4;

type PendingAction = { call: ToolCall; tool: Tool; args: ToolArgs };

type Turn = {
  controller: AbortController;
  spoken: string;
  /** What the caller actually heard before interrupting, as reported by Twilio. */
  heard?: string;
  /** A change asked for in this reply. It can be confirmed once the reply has been sent in full. */
  parked?: PendingAction;
  done: Promise<void>;
};

/**
 * One phone call. Transport-agnostic: feed it Conversation Relay messages and
 * it sends text tokens back through `send`.
 */
export class RelaySession {
  private history: ChatMessage[];
  private llm: Llm;
  private send: (m: OutgoingMessage) => void;
  private turn: Turn | undefined;
  private tools: Tool[];
  private audit: Audit;
  private incident: (id: string) => Incident | undefined;
  private stallMs: number;
  /** The change the caller was asked about, waiting for them to say "confirm" next. */
  private pendingAction: PendingAction | undefined;
  /** Settles when the newest turn has begun. */
  private begun: Promise<unknown> = Promise.resolve();
  private closed = false;
  callSid: string | undefined;

  constructor(opts: {
    llm: Llm;
    systemPrompt: string;
    send: (m: OutgoingMessage) => void;
    tools?: Tool[];
    audit?: Audit;
    /** Finds the failure this call is about, when it opens with a briefing. */
    incident?: (id: string) => Incident | undefined;
    stallMs?: number;
  }) {
    this.llm = opts.llm;
    this.send = opts.send;
    this.tools = opts.tools ?? [];
    this.audit = opts.audit ?? (() => {});
    this.incident = opts.incident ?? (() => undefined);
    this.stallMs = opts.stallMs ?? STALL_MS;
    this.history = [{ role: "system", content: opts.systemPrompt }];
  }

  async handle(msg: IncomingMessage): Promise<void> {
    switch (msg.type) {
      case "setup":
        this.callSid = msg.callSid;
        this.recallIncident(msg.customParameters?.incident);
        for (const tool of this.tools) tool.warm?.();
        return;
      case "prompt":
        if (!msg.last) return;
        return this.takeTurn(msg.voicePrompt, this.takeConfirmedAction(msg.voicePrompt));
      case "dtmf": {
        const pending = this.pendingAction;
        if (msg.digit !== CONFIRM_KEY || !pending) return;
        this.pendingAction = undefined;
        return this.takeTurn(`(Pressed ${CONFIRM_KEY} to confirm.)`, pending);
      }
      case "interrupt":
        if (this.turn) this.turn.heard = msg.utteranceUntilInterrupt;
        return this.cancelTurn();
      case "error":
        console.error(`[relay ${this.callSid}] Twilio error: ${msg.description}`);
        return;
      default:
        return;
    }
  }

  /** The greeting was spoken by Twilio, so tell the model what was said and what the call is about. */
  private recallIncident(id: string | undefined): void {
    const incident = id === undefined ? undefined : this.incident(id);
    if (!incident) return;
    const details = incident.failure ? ` The failure, as get_ci_failure reported it: ${JSON.stringify(incident.failure)}` : "";
    this.history[0]!.content += `\nThis call is about a CI failure, and you open it with a briefing.${details}`;
    this.history.push({ role: "user", content: "(The call connects.)" }, { role: "assistant", content: incident.briefing });
  }

  /** The call ended: stop any reply still streaming from the LLM. */
  close(): Promise<void> {
    this.closed = true;
    return this.cancelTurn();
  }

  private async cancelTurn(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.controller.abort();
    await turn.done;
  }

  /**
   * Replaces the running reply with one to `said`. Turns begin one at a time: messages
   * can arrive together, and two turns writing to the history would garble it.
   */
  private async takeTurn(said: string, confirmed: PendingAction | undefined): Promise<void> {
    const begin = this.begun.then(async () => {
      await this.cancelTurn();
      if (this.closed) return undefined;
      this.history.push({ role: "user", content: said });
      const turn: Turn = { controller: new AbortController(), spoken: "", done: Promise.resolve() };
      this.turn = turn;
      turn.done = this.runTurn(turn, confirmed);
      return turn;
    });
    this.begun = begin.catch(() => {});
    await (await begin)?.done;
  }

  /** The pending action if the caller just confirmed it. Anything else they say drops it. */
  private takeConfirmedAction(utterance: string): PendingAction | undefined {
    const pending = this.pendingAction;
    this.pendingAction = undefined;
    if (!pending) return undefined;
    if (isConfirmation(utterance, pending.call.name)) return pending;
    this.record(pending.call.name, pending.args, "cancelled");
    return undefined;
  }

  /** One model call. Throws if the model goes quiet, since the client itself would wait for minutes. */
  private async *listen(signal: AbortSignal): AsyncIterable<LlmChunk> {
    const stall = new AbortController();
    const wait = () => setTimeout(() => stall.abort(), this.stallMs);
    let timer = wait();
    try {
      const specs = this.tools.map((t) => t.spec);
      for await (const chunk of this.llm.stream([...this.history], AbortSignal.any([signal, stall.signal]), specs)) {
        clearTimeout(timer);
        timer = wait();
        if (chunk !== "") yield chunk;
      }
      // Clients may end quietly when aborted.
      if (stall.signal.aborted) throw new Error(`the model said nothing for ${this.stallMs} ms`);
    } finally {
      clearTimeout(timer);
    }
  }

  private record(tool: string, args: ToolArgs, outcome: AuditEntry["outcome"], result?: string) {
    this.audit({ time: new Date().toISOString(), callSid: this.callSid, tool, args, outcome, ...(result !== undefined && { result }) });
  }

  private async runTool(tool: Tool, args: ToolArgs): Promise<string> {
    const name = tool.spec.name;
    try {
      const result = await tool.run(args);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      if (tool.confirmation) this.record(name, args, "done", text);
      return text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (tool.confirmation) this.record(name, args, "failed", message);
      return `Failed: ${message}`;
    }
  }

  /** Reads run now. Changes are parked until the caller confirms on their next turn. */
  private async callTool(call: ToolCall, turn: Turn, confirmed: boolean): Promise<string> {
    console.log(`[relay ${this.callSid}] tool ${call.name} ${call.arguments}`);
    const tool = this.tools.find((t) => t.spec.name === call.name);
    if (!tool) return `Failed: there is no tool called ${call.name}`;
    let args: ToolArgs;
    try {
      args = JSON.parse(call.arguments || "{}");
    } catch {
      return "Failed: the arguments were not valid JSON";
    }
    if (!tool.confirmation) return this.runTool(tool, args);
    let description: string;
    try {
      description = tool.confirmation(args);
    } catch (err) {
      return `Failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    // Otherwise one "confirm" could run a change the caller did not mean, or never heard about.
    if (confirmed || turn.parked) return "Not done. One change at a time: finish with this one, then ask the caller if they want the other one next.";
    turn.parked = { call, tool, args };
    this.record(call.name, args, "awaiting_confirmation");
    return `Not done yet. Ask the caller to say "confirm" or press 1 to ${description}. Anything else they say cancels it.`;
  }

  private async runTurn(turn: Turn, confirmed: PendingAction | undefined): Promise<void> {
    const { signal } = turn.controller;
    const started = performance.now();
    let firstWordsMs: number | undefined;
    // Hold one token back so the final one can carry last=true.
    let pending: string | undefined;
    let stepText = "";
    const emit = (token: string, last: boolean) => {
      this.send({ type: "text", token, last });
      turn.spoken += token;
    };
    try {
      if (confirmed) {
        emit(ACKNOWLEDGE_CONFIRM, false);
        // Recorded as a fresh call made after the caller confirmed.
        const call = { ...confirmed.call, id: `${confirmed.call.id}-confirmed` };
        this.history.push({ role: "assistant", content: "", toolCalls: [call] });
        this.history.push({ role: "tool", toolCallId: call.id, content: await this.runTool(confirmed.tool, confirmed.args) });
      }
      let finished = false;
      for (let round = 0; round < MAX_TOOL_ROUNDS && !signal.aborted; round++) {
        stepText = "";
        const calls: ToolCall[] = [];
        for await (const chunk of this.listen(signal)) {
          if (signal.aborted) break;
          if (typeof chunk !== "string") {
            calls.push(chunk);
            continue;
          }
          firstWordsMs ??= performance.now() - started;
          // Keep words apart when a reply continues after a tool call ("Let me check. The test...").
          const token = !stepText && /\S$/.test(turn.spoken) && !/^\s/.test(chunk) ? ` ${chunk}` : chunk;
          if (pending !== undefined) emit(pending, false);
          pending = token;
          stepText += token;
        }
        finished = calls.length === 0;
        if (signal.aborted || finished) break;
        this.history.push({ role: "assistant", content: stepText, toolCalls: calls });
        stepText = "";
        // Say everything so far before the tools run, instead of holding the last words back.
        if (pending !== undefined) emit(pending, false);
        else if (!turn.spoken) emit(HOLD_ON, false);
        pending = undefined;
        for (const call of calls) {
          this.history.push({ role: "tool", toolCallId: call.id, content: await this.callTool(call, turn, confirmed !== undefined) });
        }
      }
      if (!signal.aborted && !finished) {
        pending = ` ${GAVE_UP}`;
        stepText = GAVE_UP;
      }
      // Something must carry last=true to end the talk cycle; a space if everything was said already.
      if (!signal.aborted) emit(pending ?? (turn.spoken ? " " : FALLBACK_REPLY), true);
      if (!signal.aborted && finished) {
        this.pendingAction = turn.parked;
        turn.parked = undefined;
      }
    } catch (err) {
      if (!signal.aborted) {
        console.error(`[relay ${this.callSid}] LLM error:`, err);
        if (pending !== undefined) emit(pending, false);
        emit(` ${FALLBACK_REPLY}`, true);
      }
    } finally {
      const said = signal.aborted ? (turn.heard ?? stepText) : stepText;
      if (said) this.history.push({ role: "assistant", content: said });
      if (this.turn === turn) this.turn = undefined;
      // The reply broke off, so the caller may not know what they would be confirming.
      if (turn.parked) this.record(turn.parked.call.name, turn.parked.args, "cancelled");
      if (firstWordsMs !== undefined && !signal.aborted) {
        // On stderr, to stay out of the harness transcript.
        console.error(`[relay ${this.callSid}] model's first words after ${Math.round(firstWordsMs)} ms, done after ${Math.round(performance.now() - started)} ms`);
      }
    }
  }
}
