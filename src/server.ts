import { createServer, type IncomingMessage as HttpRequest, type Server } from "node:http";
import { WebSocketServer } from "ws";
import type { Audit, Tool } from "./agent.ts";
import { failedRunEvent, type Incidents } from "./incident.ts";
import type { Llm } from "./llm.ts";
import { RelaySession, type IncomingMessage } from "./relay.ts";
import { isValidGitHubRequest, isValidTwilioRequest } from "./signature.ts";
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
  /** Set to phone the engineer when a workflow fails in `repo` ("owner/name"). */
  github?: { webhookSecret: string; repo: string; incidents: Incidents };
};

const MAX_BODY_BYTES = 64 * 1024;

const toWebSocketUrl = (httpUrl: string) => httpUrl.replace(/^http/, "ws");

/** The raw bytes, because GitHub signs those. Undefined if there are too many. */
async function readBody(req: HttpRequest): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
  }
  return Buffer.concat(chunks);
}

function headerOf(req: HttpRequest, name: string): string | undefined {
  const header = req.headers[name];
  return Array.isArray(header) ? header[0] : header;
}

const signatureOf = (req: HttpRequest) => headerOf(req, "x-twilio-signature");

export function createApp(config: AppConfig): Server {
  const wss = new WebSocketServer({ noServer: true });

  const server = createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }

    if (req.method === "POST" && path === "/voice") {
      const body = await readBody(req);
      if (!body) {
        res.writeHead(413).end();
        return;
      }
      const params = Object.fromEntries(new URLSearchParams(body.toString()));
      const url = `${config.publicBaseUrl}${req.url}`;
      if (!isValidTwilioRequest(config.authToken, signatureOf(req), url, params)) {
        res.writeHead(403).end();
        return;
      }
      // Calls placed by the server carry ?incident=, see placeCall in config.ts.
      const id = searchParams.get("incident") ?? "";
      const incident = config.github?.incidents.get(id);
      const twiml = conversationRelayTwiml(
        `${toWebSocketUrl(config.publicBaseUrl)}/relay`,
        incident?.briefing ?? config.greeting,
        incident && { incident: id },
      );
      res.writeHead(200, { "content-type": "text/xml" }).end(twiml);
      return;
    }

    if (req.method === "POST" && path === "/github" && config.github) {
      const { webhookSecret, repo, incidents } = config.github;
      const body = await readBody(req);
      if (!body) {
        res.writeHead(413).end();
        return;
      }
      if (!isValidGitHubRequest(webhookSecret, headerOf(req, "x-hub-signature-256"), body)) {
        res.writeHead(401).end();
        return;
      }
      // GitHub's webhook form defaults to form encoding, which this does not read.
      if (!headerOf(req, "content-type")?.startsWith("application/json")) {
        res.writeHead(415).end();
        return;
      }
      const run = failedRunEvent(headerOf(req, "x-github-event"), JSON.parse(body.toString()), repo);
      res.writeHead(run ? 202 : 204).end();
      // After the reply: GitHub gives up on a webhook after 10 seconds.
      if (run) incidents.report(run).catch((err) => console.error("[incident] call failed:", err));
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
        incident: (id) => config.github?.incidents.get(id),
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
