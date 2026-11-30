import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTriageServer } from "./server.mjs";

const server = createTriageServer();
const manualReview = { status: "manual_review", topic: null, draft: null };
let endpoint;

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  endpoint = `http://127.0.0.1:${server.address().port}/api/triage`;
});

after(async () => {
  if (server.listening) {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

async function post(body) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { code: response.status, body: await response.json() };
}

test("API rejects missing, blank, non-string and malformed input", async () => {
  for (const body of ["", "{", "null", "{}", '{"text":42}', '{"text":""}', '{"text":"  "}']) {
    assert.deepEqual(await post(body), {
      code: 400,
      body: { status: "invalid_input" },
    }, `Request body: ${JSON.stringify(body)}`);
  }
});

test("API returns the expected topic and draft for valid input", async () => {
  for (const [text, topic] of [
    ["Когда доставят заказ?", "delivery"],
    ["Какова стоимость заказа?", "pricing"],
    ["Уточните детали заказа", "other"],
  ]) {
    assert.deepEqual(await post(JSON.stringify({ text })), {
      code: 200,
      body: { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." },
    });
  }
});

test("API falls back to manual review for every mock failure", async (t) => {
  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    await t.test(marker, async () => {
      assert.deepEqual(await post(JSON.stringify({ text: marker })), {
        code: 200,
        body: manualReview,
      });
    });
  }
  await t.test("[timeout]", async () => {
    const started = performance.now();
    assert.deepEqual(await post(JSON.stringify({ text: "[timeout]" })), {
      code: 200,
      body: manualReview,
    });
    const elapsed = performance.now() - started;
    // Leave room for HTTP overhead and scheduling, while catching a full mock delay.
    assert.ok(elapsed < 1_000, `Timeout response took ${elapsed.toFixed(0)} ms`);
  });
});

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1];

function page(fetch) {
  let handleSubmit;
  const form = { addEventListener: (_event, handler) => { handleSubmit = handler; } };
  const message = { value: "", focus() {} };
  const result = { textContent: "" };
  const elements = { form, "#message": message, "#result": result };

  runInNewContext(script, { document: { querySelector: (selector) => elements[selector] }, fetch });

  return {
    result,
    submit(text) {
      message.value = text;
      return handleSubmit({ preventDefault() {} });
    },
  };
}

function ready(draft) {
  return { status: "ready", topic: "delivery", draft };
}

function reply(body) {
  return { ok: true, status: 200, json: async () => body };
}

test("UI replaces the previous draft with a manual review message", async () => {
  const replies = [reply(ready("Старый черновик")), reply(manualReview)];
  const ui = page(async () => replies.shift());

  await ui.submit("Доставка");
  assert.match(ui.result.textContent, /Тема: Доставка[\s\S]+Старый черновик/);
  await ui.submit("[error]");
  assert.equal(ui.result.textContent, "Требуется ручной разбор заявки.");
});

test("UI keeps the latest result when an older request finishes later", async () => {
  const olderReplies = [manualReview, ready("Старый черновик")];
  for (const oldResult of olderReplies) {
    let resolveOld;
    const oldReply = new Promise((resolve) => { resolveOld = resolve; });
    const ui = page(async (_url, { body }) => {
      return JSON.parse(body).text === "Первая" ? oldReply : reply(ready("Новый черновик"));
    });

    const first = ui.submit("Первая");
    await ui.submit("Вторая");
    resolveOld(reply(oldResult));
    await first;

    assert.equal(ui.result.textContent, "Тема: Доставка\n\nЧерновик ответа:\nНовый черновик");
  }
});

test("UI keeps the validation message if a previous request is still pending", async () => {
  let resolveOld;
  const oldReply = new Promise((resolve) => { resolveOld = resolve; });
  const requests = [];
  const ui = page(async (_url, options) => {
    requests.push(JSON.parse(options.body).text);
    return oldReply;
  });
  const first = ui.submit("Первая");
  await ui.submit("  ");
  resolveOld(reply(ready("Старый черновик")));
  await first;

  assert.deepEqual(requests, ["Первая"]);
  assert.equal(ui.result.textContent, "Введите текст заявки.");
});
