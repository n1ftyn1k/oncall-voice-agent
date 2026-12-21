import { createServer, type IncomingMessage as HttpRequest, type Server } from "node:http";
import { WebSocketServer } from "ws";
import type { Audit, Tool } from "./agent.ts";
import type { Llm } from "./llm.ts";
import { RelaySession, type IncomingMessage } from "./relay.ts";
import { isValidTwilioRequest } from "./signature.ts";
import { conversationRelayTwiml } from "./twiml.ts";

export type AppConfig = {
  authToken: string;
  /** The https URL Twilio calls, e.g. https://voice.example.com. Read on every request. */
  publicBaseUrl: string;
  llm: Llm;
  systemPrompt: string;
  greeting: string;
  tools?: Tool[];
  audit?: Audit;
};

const MAX_BODY_BYTES = 64 * 1024;

const toWebSocketUrl = (httpUrl: string) => httpUrl.replace(/^http/, "ws");

async function readBody(req: HttpRequest): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) throw new Error("body too large");
  }
  return body;
}

function signatureOf(req: HttpRequest): string | undefined {
  const header = req.headers["x-twilio-signature"];
  return Array.isArray(header) ? header[0] : header;
}

export function createApp(config: AppConfig): Server {
  const wss = new WebSocketServer({ noServer: true });

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;

    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }

    if (req.method === "POST" && path === "/voice") {
      let params: Record<string, string>;
      try {
        params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      } catch {
        res.writeHead(413).end();
        return;
      }
      const url = `${config.publicBaseUrl}${req.url}`;
      if (!isValidTwilioRequest(config.authToken, signatureOf(req), url, params)) {
        res.writeHead(403).end();
        return;
      }
      const twiml = conversationRelayTwiml(`${toWebSocketUrl(config.publicBaseUrl)}/relay`, config.greeting);
      res.writeHead(200, { "content-type": "text/xml" }).end(twiml);
      return;
    }

    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const url = `${toWebSocketUrl(config.publicBaseUrl)}${req.url}`;
    if (path !== "/relay" || !isValidTwilioRequest(config.authToken, signatureOf(req), url, {})) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new RelaySession({
        llm: config.llm,
        systemPrompt: config.systemPrompt,
        tools: config.tools,
        audit: config.audit,
        send: (m) => ws.send(JSON.stringify(m)),
      });
      ws.on("message", (data) => {
        let msg: IncomingMessage;
        try {
          msg = JSON.parse(String(data));
        } catch {
          console.error("[relay] ignoring a message that is not JSON");
          return;
        }
        // Not awaited: an interrupt must be handled while a reply is still streaming.
        session.handle(msg).catch((err) => console.error("[relay] handler error:", err));
      });
      ws.on("close", () => void session.close());
      ws.on("error", (err) => console.error("[relay] socket error:", err));
    });
  });

  return server;
}
