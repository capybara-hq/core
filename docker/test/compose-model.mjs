import { createServer } from "node:http";

// The smoke test sends numbered prompts and checks the reply in the conversation event log.
createServer(async (request, response) => {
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
}).listen(8080);
