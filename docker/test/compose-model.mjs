import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as secureServer } from "node:https";

const tls = process.argv[2] === "tls";
if (tls) writeFileSync("/tmp/model-count", "", { flag: "wx" });

// The smoke test sends numbered prompts and checks the reply in the conversation event log.
async function echo(request, response) {
  if (tls) {
    const valid =
      request.method === "POST" &&
      request.url === "/v1/chat/completions" &&
      !["authorization", "proxy-authorization", "cookie", "x-api-key"].some(
        (name) => name in request.headers,
      );
    appendFileSync("/tmp/model-count", valid ? "ok\n" : "invalid\n");
    // Server finish says nothing about delivery to the caller.
    response.once("finish", () => {
      const code = response.statusCode;
      appendFileSync(
        "/tmp/model-count",
        code === 200 ? "200\n" : code === 400 ? "400\n" : "other\n",
      );
    });
    if (!valid) {
      response.writeHead(400).end();
      return;
    }
  }
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, stream, messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const prompt = messages
      .filter((message) => message.role === "user")
      .map(({ content }) =>
        Array.isArray(content)
          ? content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("")
          : content,
      )
      .join("\n");
    const turn = /echo:hello compose (\d+)/.exec(prompt)?.[1];
    if (model !== "echo" || stream !== true || !turn) {
      response.writeHead(400).end();
      return;
    }
    const chunk = { id: "smoke", object: "chat.completion.chunk", model };
    const reply = { index: 0, delta: { role: "assistant", content: `Smoke reply ${turn}` } };
    const stop = { index: 0, delta: {}, finish_reason: "stop" };
    const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of [{ choices: [reply] }, { choices: [stop], usage }]) {
      response.write(`data: ${JSON.stringify({ ...chunk, ...part })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  } catch {
    response.writeHead(400).end();
  }
}

const server = tls
  ? secureServer(
      {
        key: readFileSync("/run/secrets/model-key"),
        cert: readFileSync("/tmp/model-cert.pem"),
      },
      echo,
    )
  : createServer(echo);
server.listen(8080);
