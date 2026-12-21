import type { ChatMessage, Llm } from "./llm.ts";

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

type Turn = {
  controller: AbortController;
  spoken: string;
  /** What the caller actually heard before interrupting, as reported by Twilio. */
  heard?: string;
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
  callSid: string | undefined;

  constructor(opts: { llm: Llm; systemPrompt: string; send: (m: OutgoingMessage) => void }) {
    this.llm = opts.llm;
    this.send = opts.send;
    this.history = [{ role: "system", content: opts.systemPrompt }];
  }

  async handle(msg: IncomingMessage): Promise<void> {
    switch (msg.type) {
      case "setup":
        this.callSid = msg.callSid;
        return;
      case "prompt":
        if (!msg.last) return;
        await this.cancelTurn();
        this.history.push({ role: "user", content: msg.voicePrompt });
        return this.startTurn().done;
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

  /** The call ended: stop any reply still streaming from the LLM. */
  close(): Promise<void> {
    return this.cancelTurn();
  }

  private async cancelTurn(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.controller.abort();
    await turn.done;
  }

  private startTurn(): Turn {
    const turn: Turn = { controller: new AbortController(), spoken: "", done: Promise.resolve() };
    this.turn = turn;
    turn.done = this.runTurn(turn);
    return turn;
  }

  private async runTurn(turn: Turn): Promise<void> {
    const { signal } = turn.controller;
    // Hold one token back so the final one can carry last=true.
    let pending: string | undefined;
    const emit = (token: string, last: boolean) => {
      this.send({ type: "text", token, last });
      turn.spoken += token;
    };
    try {
      for await (const token of this.llm.stream([...this.history], signal)) {
        if (signal.aborted) break;
        if (pending !== undefined) emit(pending, false);
        pending = token;
      }
      if (!signal.aborted) emit(pending ?? FALLBACK_REPLY, true);
    } catch (err) {
      if (!signal.aborted) {
        console.error(`[relay ${this.callSid}] LLM error:`, err);
        if (pending !== undefined) emit(pending, false);
        emit(` ${FALLBACK_REPLY}`, true);
      }
    } finally {
      const said = signal.aborted ? (turn.heard ?? turn.spoken) : turn.spoken;
      if (said) this.history.push({ role: "assistant", content: said });
      if (this.turn === turn) this.turn = undefined;
    }
  }
}
