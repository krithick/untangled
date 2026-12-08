/* Task queues and message brokers besides Celery and Kafka (install_queue_hooks in bin/flowtrace.py), each against
   its real broker: Redis for RQ, Dramatiq and arq; RabbitMQ for pika and aio-pika; NATS; and SQS, as moto's server
   (started here). The programs are test/queues/send.py, consume.py and the tasks_*.py modules. A test is skipped
   when its client library isn't installed in the Python used, or its broker isn't listening on its usual local
   port (CI starts Redis, RabbitMQ and NATS as services). Run with: npm test */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { stitchRecordings } from "../public/js/trace.js";

const root = path.join(import.meta.dirname, "..");
const dir = path.join(root, "test/queues");
const flowtrace = path.join(root, "bin/flowtrace.py");
const py = process.env.UNTANGLE_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
const canImport = (modules) => spawnSync(py, ["-c", `import ${modules}`]).status === 0;
const listening = (port) => spawnSync(py, ["-c", `import socket; socket.create_connection(("127.0.0.1", ${port}), 1)`]).status === 0;
const redisUp = listening(6379), rabbitUp = listening(5672), natsUp = listening(4222);
const needs = (modules, up, broker) => (!canImport(modules) ? `${modules} isn't installed` : !up ? `${broker} isn't running here` : false);

/* A fresh folder for the recordings, and queue names of their own (send.py and consume.py add $QUEUE_SUFFIX). */
const setup = (extra = {}) => {
  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "untangle-queues-"));
  return { runs, env: { ...process.env, QUEUE_SUFFIX: `-${process.pid}-${Math.floor(Math.random() * 1e6)}`, ...extra } };
};
const send = ({ runs, env }, system) => {
  const r = spawnSync(py, [flowtrace, "--out", path.join(runs, "send.out"), "--runs", runs, "--service", "api", "send.py", system], { cwd: dir, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
/* A worker or consumer, recorded: its output collected, so a failure says what it printed. */
const start = ({ runs, env }, service, args) => {
  const p = spawn(py, [flowtrace, "--requests", "--runs", runs, "--service", service, ...args], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  p.log = "";
  p.stdout.on("data", (d) => { p.log += d; });
  p.stderr.on("data", (d) => { p.log += d; });
  return p;
};
const until = async (ok, what, p) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 100));
  if (!ok()) throw new Error(`${what}: ${p ? p.log.slice(-800) : ""}`);
};
const exited = (p) => p.exitCode !== null || p.signalCode !== null;
const stop = async (p) => {
  if (exited(p)) return;
  const done = new Promise((r) => p.on("exit", r));
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" }); // no Ctrl+C to send there
  else p.kill("SIGINT");
  const timer = setTimeout(() => !exited(p) && p.kill("SIGKILL"), 8000);
  await done;
  clearTimeout(timer);
};
const load = (runs) => fs.readdirSync(runs).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(runs, f), "utf8")));
const recordings = (runs, service) => fs.readdirSync(runs).filter((f) => f.endsWith(".json") && f.includes(`-${service}-`));

/* What every task queue's test checks: the two tasks sent from place() (one fails in the worker), each followed
   into the worker run that continues its trace, with its arguments as sent and as run. */
function checkTasks(docs, system, task, queue) {
  const [api] = docs.filter((d) => d.service === "api"), work = docs.filter((d) => d.service === "worker");
  assert.deepEqual(api.hops.map((h) => [h.kind, h.system, h.task, h.queue]), [["task", system, task, queue], ["task", system, task, queue]],
    "two tasks sent, and nothing else: the queue library's own Redis commands aren't drawn");
  assert.ok(api.hops.every((h) => h.callFile === "send.py" && api.calls.find((c) => c.id === h.caller).qualname.endsWith("place")), "each send points at its line in place()");
  assert.equal(work.length, 2);
  for (const d of work) {
    const hop = api.hops.find((h) => h.span === d.parentSpan);
    assert.ok(hop, "each task continues the trace of the send that queued it");
    assert.equal(d.trace, api.trace);
    assert.deepEqual([d.request.method, d.request.path, d.messaging.system, d.messaging.task, d.messaging.id, d.messaging.queue], ["TASK", task, system, task, hop.id, queue]);
    assert.ok(d.calls.some((c) => c.parent == null && c.name === task.split(".").pop()), "the task function, recorded as the worker ran it");
  }
  assert.deepEqual(work.map((d) => d.request.status).sort(), ["FAILURE", "SUCCESS"]);
  return { api, work, failed: work.find((d) => d.request.status === "FAILURE"), ok: work.find((d) => d.request.status === "SUCCESS") };
}

test("RQ: each job queued is followed into the work horse that ran it, failures included", { skip: needs("rq, redis", redisUp, "Redis"), timeout: 60000 }, async () => {
  const s = setup(), queue = `billing${s.env.QUEUE_SUFFIX}`;
  send(s, "rq");
  const worker = start(s, "worker", ["-m", "rq.cli", "worker", "--burst", "--url", "redis://127.0.0.1:6379/0", queue]);
  await until(() => exited(worker), "the burst worker didn't finish", worker);
  const { api, failed, ok } = checkTasks(load(s.runs), "rq", "tasks_rq.charge", queue);
  assert.deepEqual(api.hops.map((h) => h.args), [
    [["order_id", "1001"], ["amount", "25"], ["card_token", "<hidden>"]], [["order_id", "1002"], ["amount", "0"], ["card_token", "<hidden>"]]],
    "the arguments each job was sent with, named after the function's parameters, secret-looking ones hidden");
  assert.deepEqual(ok.messaging.args, api.hops[0].args);
  assert.equal(ok.messaging.result, "{'charged': 25, 'order': 1001}");
  assert.equal(failed.request.error, "Declined: amount must be positive");

  const [r] = stitchRecordings(load(s.runs));
  assert.match(r.source, /api__send_py-\)billing_\w+__RQ_queue_: send task charge\n\s+billing_\w+__RQ_queue_-\)worker: run charge · [\d.]+ m?s later\n\s+worker->>worker__tasks_rq: charge\(order_id=1001, amount=25, card_token=‹hidden›\)/);
  assert.match(r.source, /worker-->>billing_\w+__RQ_queue_: SUCCESS · returns \{'charged': 25, 'order': 1001\}\n/);
  assert.match(r.source, /worker--xbilling_\w+__RQ_queue_: FAILURE: Declined: amount must be positive/);
  assert.match(r.source, /participant billing_\w+__RQ_queue_ as billing-[\d-]+ \(RQ queue\)/);
  assert.match(r.source, /%% sql: \d+ \{"k":"task","sys":"rq","q":"tasks_rq\.charge","d":"sent","id":"[^"]+","queue":"billing-[\d-]+","a":\[\["order_id","1001"\]/);
});

test("Dramatiq: each message sent to an actor is followed into the worker process and thread that ran it", { skip: needs("dramatiq, redis", redisUp, "Redis"), timeout: 60000 }, async () => {
  const s = setup(), queue = `emails${s.env.QUEUE_SUFFIX}`;
  send(s, "dramatiq");
  const worker = start(s, "worker", ["-m", "dramatiq", "tasks_dramatiq", "--processes", "1", "--threads", "2"]);
  try {
    await until(() => recordings(s.runs, "worker").length === 2, "the worker didn't record 2 messages", worker);
  } finally {
    await stop(worker);
  }
  const { api, failed, ok } = checkTasks(load(s.runs), "dramatiq", "send_receipt", queue);
  assert.deepEqual(api.hops.map((h) => h.args), [[["order_id", "1001"], ["email", "'sam@example.com'"]], [["order_id", "1002"], ["email", "''"]]]);
  assert.equal(ok.messaging.result, "'sent'");
  assert.equal(failed.request.error, "Bounced: no address for order 1002");
  const [r] = stitchRecordings(load(s.runs));
  assert.match(r.source, /api__send_py-\)emails_\w+__Dramatiq_queue_: send task send_receipt\n\s+emails_\w+__Dramatiq_queue_-\)worker: run send_receipt/);
  assert.match(r.source, /worker--xemails_\w+__Dramatiq_queue_: FAILURE: Bounced: no address for order 1002/);
});

test("arq: each job queued is followed into the worker's run of it, through a key added to the job's data", { skip: needs("arq", redisUp, "Redis"), timeout: 60000 }, async () => {
  const s = setup(), queue = `arq:images${s.env.QUEUE_SUFFIX}`;
  send(s, "arq");
  const worker = start(s, "worker", ["-m", "arq", "tasks_arq.WorkerSettings", "--burst"]);
  await until(() => exited(worker), "the burst worker didn't finish", worker);
  const { api, failed, ok } = checkTasks(load(s.runs), "arq", "resize", queue);
  assert.deepEqual(api.hops.map((h) => h.args), [[["arg0", "7"], ["width", "300"]], [["arg0", "8"], ["width", "0"]]],
    "the sender knows the function only by name");
  assert.deepEqual(ok.messaging.args, [["image_id", "7"], ["width", "300"]], "the worker knows its parameters (and leaves out ctx)");
  assert.equal(ok.messaging.result, "'7@300px'");
  assert.equal(failed.request.error, "ValueError: width must be positive");
  const [r] = stitchRecordings(load(s.runs));
  assert.match(r.source, /api__send_py-\)arq_images_\w+__arq_queue_: send task resize\n\s+arq_images_\w+__arq_queue_-\)worker: run resize/);
});

/* RabbitMQ: send.py publishes each order to the orders queue (through the default exchange) and to the events
   exchange, which routes it to the audit queue. consume.py takes orders with a callback (the second raises) and
   audit messages with a loop, recording each message's processing. */
function checkRabbit(docs, sfx) {
  const [api] = docs.filter((d) => d.service === "api"), got = docs.filter((d) => d.service === "consumer");
  assert.deepEqual(api.hops.map((h) => [h.kind, h.system, h.topic, h.where, h.key ?? null]), [
    ["message", "rabbitmq", `orders${sfx}`, "queue", null], ["message", "rabbitmq", `events${sfx}`, "exchange", "order.placed"],
    ["message", "rabbitmq", `orders${sfx}`, "queue", null], ["message", "rabbitmq", `events${sfx}`, "exchange", "order.placed"]]);
  assert.deepEqual(api.hops[0].headers.map((p) => p[0]), ["source", "traceparent"], "the message's own headers, and the traceparent added to them");
  assert.equal(api.hops[0].payload, '{"id": 1, "item": "tea"}');
  assert.equal(got.length, 4);
  for (const d of got) {
    const hop = api.hops.find((h) => h.span === d.parentSpan);
    assert.ok(hop, "each message's processing continues the trace of the publish that sent it");
    assert.deepEqual([d.request.method, d.messaging.system, d.messaging.payload], ["CONSUME", "rabbitmq", hop.payload]);
    assert.equal(d.messaging.topic, hop.where === "exchange" ? `audit${sfx}` : `orders${sfx}`, "the queue it was taken from");
    if (hop.where === "exchange") assert.deepEqual([d.messaging.exchange, d.messaging.key], [`events${sfx}`, "order.placed"]);
  }
  const orders = got.filter((d) => d.messaging.topic === `orders${sfx}`);
  assert.deepEqual(orders.map((d) => d.request.error ?? null).sort(), ["RuntimeError: card declined for order 2", null]);
  assert.ok(orders.every((d) => d.calls.some((c) => c.name === "charge")), "what the callback ran");
  assert.ok(got.filter((d) => d.messaging.topic === `audit${sfx}`).every((d) => d.calls.some((c) => c.qualname === "Audit.record")), "what the loop ran for each message");
  const [r] = stitchRecordings(docs);
  assert.match(r.source, /api__send_py-\)orders_\w+__RabbitMQ_queue_: publish\n\s+orders_\w+__RabbitMQ_queue_-\)consumer: consume · [\d.]+ m?s later/);
  assert.match(r.source, /api__send_py-\)events_\w+__RabbitMQ_exchange_: publish routing key order\.placed\n\s+events_\w+__RabbitMQ_exchange_-\)consumer: consume from audit-[\d-]+ · [\d.]+ m?s later\n\s+consumer->>consumer__Audit: record\(/);
  assert.match(r.source, /%% sql: \d+ \{"k":"msg","sys":"rabbitmq","q":"events-[\d-]+","d":"sent","w":"exchange","key":"order\.placed","h":\[\["traceparent"/);
}
const rabbitTest = async (system) => {
  const s = setup();
  const consumer = start(s, "consumer", ["consume.py", system]);
  try {
    await until(() => consumer.log.includes("ready"), "the consumer didn't start", consumer);
    send(s, system);
    await until(() => exited(consumer), "the consumer didn't take all four messages", consumer);
  } finally {
    await stop(consumer);
  }
  checkRabbit(load(s.runs), s.env.QUEUE_SUFFIX);
};
test("RabbitMQ (pika's BlockingConnection): basic_consume callbacks and the consume() loop", { skip: needs("pika", rabbitUp, "RabbitMQ"), timeout: 60000 }, () => rabbitTest("pika"));
test("RabbitMQ (pika's thread-safe Connection): callbacks on the channel's worker thread, and basic_get", { skip: needs("pika.adapters.thread_safe_connection", rabbitUp, "RabbitMQ"), timeout: 60000 }, () => rabbitTest("pika_threadsafe"));
test("RabbitMQ (aio-pika): Queue.consume callbacks and the queue iterator", { skip: needs("aio_pika", rabbitUp, "RabbitMQ"), timeout: 60000 }, () => rabbitTest("aio_pika"));

test("NATS: subscribe callbacks (in a queue group), the messages iterator, and a request answered by a subscriber", { skip: needs("nats", natsUp, "NATS"), timeout: 60000 }, async () => {
  const s = setup(), sfx = s.env.QUEUE_SUFFIX;
  const consumer = start(s, "consumer", ["consume.py", "nats"]);
  try {
    await until(() => consumer.log.includes("ready"), "the consumer didn't start", consumer);
    send(s, "nats");
    await until(() => exited(consumer), "the consumer didn't take all four messages", consumer);
  } finally {
    await stop(consumer);
  }
  const docs = load(s.runs), [api] = docs.filter((d) => d.service === "api"), got = docs.filter((d) => d.service === "consumer");
  assert.deepEqual(api.hops.map((h) => [h.kind, h.system, h.topic]), [["message", "nats", `orders.created${sfx}`], ["message", "nats", `orders.created${sfx}`],
    ["message", "nats", `audit.logged${sfx}`], ["message", "nats", `inventory.check${sfx}`]], "the reply to the request isn't a message of its own");
  assert.equal(got.length, 4);
  for (const d of got) {
    const hop = api.hops.find((h) => h.span === d.parentSpan);
    assert.ok(hop, "each message's processing continues the trace of the publish that sent it");
    assert.deepEqual([d.messaging.topic, d.messaging.payload], [hop.topic, hop.payload]);
    assert.deepEqual(d.hops, [], "answering the request (msg.respond) isn't drawn as a message");
  }
  assert.deepEqual(got.filter((d) => d.messaging.group === "billing").map((d) => d.request.error ?? null).sort(), ["RuntimeError: card declined for order 2", null]);
  assert.equal(got.find((d) => d.messaging.topic === `inventory.check${sfx}`).messaging.reply, true);
  const [r] = stitchRecordings(docs);
  assert.match(r.source, /api__send_py-\)orders_created_\w+__NATS_subject_: publish\n\s+orders_created_\w+__NATS_subject_-\)consumer: consume \(group billing\) · [\d.]+ m?s later/);
});

/* SQS: moto's server, on a port of its own for this test. */
const sqsTest = async (system, sent) => {
  const port = 20000 + Math.floor(Math.random() * 12000);
  const moto = spawn(py, ["-m", "moto.server", "-p", String(port)], { stdio: "ignore" });
  const s = setup({ SQS_URL: `http://127.0.0.1:${port}` });
  let consumer;
  try {
    for (let i = 0; i < 100 && !(await new Promise((r) => { const c = net.connect(port, "127.0.0.1", () => { c.end(); r(true); }); c.on("error", () => r(false)); })); i++) await new Promise((r) => setTimeout(r, 100));
    consumer = start(s, "consumer", ["consume.py", system]);
    await until(() => consumer.log.includes("ready"), "the consumer didn't start", consumer);
    send(s, system);
    await until(() => exited(consumer), "the consumer didn't take every message", consumer);
  } finally {
    if (consumer) await stop(consumer);
    await stop(moto);
  }
  const docs = load(s.runs), [api] = docs.filter((d) => d.service === "api"), got = docs.filter((d) => d.service === "consumer");
  assert.deepEqual(api.hops.map((h) => [h.kind, h.system, h.topic, h.count ?? 1]), sent.map((n) => ["message", "sqs", `orders${s.env.QUEUE_SUFFIX}`, n]),
    "a message attribute carries the traceparent, and the HTTP requests botocore makes aren't drawn as well");
  assert.equal(got.reduce((n, d) => n + d.messaging.count, 0), sent.reduce((a, b) => a + b, 0), "every message received, in batches of one or more");
  for (const d of got) {
    const hop = api.hops.find((h) => h.span === d.parentSpan);
    assert.ok(hop, "each batch continues the trace of the send of its first message");
    assert.ok(d.messaging.messageId && d.messaging.payload);
    assert.deepEqual(d.hops, [], "deleting the message is part of the queue's protocol, not an HTTP call to draw");
  }
  return { docs, api, got };
};
test("SQS (boto3): send_message, send_message_batch and receive_message, against moto's server", { skip: !canImport("boto3, moto.server") && "boto3 and moto[server] aren't installed", timeout: 60000 }, async () => {
  const { docs, api } = await sqsTest("sqs", [1, 1, 2]);
  assert.deepEqual(api.hops[0].headers.map((p) => p[0]), ["source", "traceparent"]);
  const [r] = stitchRecordings(docs);
  assert.match(r.source, /api__send_py-\)orders_\w+__SQS_queue_: publish\n\s+orders_\w+__SQS_queue_-\)consumer: consume/);
  assert.match(r.source, /api__send_py-\)orders_\w+__SQS_queue_: publish 2 messages\n/);
});
test("SQS (aiobotocore): the asyncio client, against moto's server", { skip: !canImport("aiobotocore, moto.server") && "aiobotocore and moto[server] aren't installed", timeout: 60000 }, () => sqsTest("aiobotocore", [1, 1]));

/* Background work outside any request (test/queues/jobs.py): APScheduler jobs, and functions the program's own
   loop calls, named with --entry. */
test("background work: each APScheduler job run, and each call of an --entry function, is a recording of its own", { skip: !canImport("apscheduler") && "apscheduler isn't installed", timeout: 60000 }, async () => {
  const s = setup();
  const r = spawnSync(py, [flowtrace, "--requests", "--runs", s.runs, "--service", "jobs", "--entry", "process_batch", "--entry", "jobs:poll_feed", "jobs.py"],
    { cwd: dir, env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = load(s.runs), byPath = (p) => docs.filter((d) => d.request.path === p);
  assert.deepEqual(docs.map((d) => `${d.request.method} ${d.request.path}`).sort(), ["CALL jobs:poll_feed", "CALL jobs:poll_feed", "CALL jobs:process_batch", "CALL jobs:process_batch",
    "JOB purge_sessions", "JOB send_digest", "JOB sync_inventory"], "process_batch, also called inside a job, is part of that job's recording there");
  const [inventory] = byPath("sync_inventory"), [digest] = byPath("send_digest"), [purge] = byPath("purge_sessions");
  assert.deepEqual(inventory.calls.map((c) => c.qualname), ["sync_inventory", "process_batch", "check", "Inventory.snapshot"]);
  assert.deepEqual([inventory.request.status, inventory.request.job.id, inventory.request.job.result], ["SUCCESS", "inventory", "{'tea': 3}"]);
  assert.match(inventory.request.job.trigger, /^date\[/);
  assert.deepEqual([digest.request.job.result, digest.calls[0].args], ["'sent to ops@example.com'", [["to", "'ops@example.com'"]]], "a coroutine job, run on the event loop");
  assert.deepEqual([purge.request.status, purge.request.error], ["FAILURE", "RuntimeError: session store unreachable"], "what APScheduler caught and logged");
  const batches = byPath("jobs:process_batch").sort((a, b) => a.startedAt - b.startedAt);
  assert.deepEqual(batches.map((d) => [d.calls[0].args[0][1], d.request.error ?? null]), [["[1, 2]", null], ["[3, -1]", "ValueError: negative item"]],
    "the error of a call that raised, from inside a list comprehension");
  const feeds = byPath("jobs:poll_feed").sort((a, b) => a.startedAt - b.startedAt);
  assert.deepEqual(feeds.map((d) => d.calls[0].returns), ["10", "20"], "an async --entry function ends when it returns, not at its first await");
  assert.ok(feeds.every((d) => d.duration >= 30), "its recording lasts through the await (of 50 ms)");

  const all = stitchRecordings(docs), src = (t) => all.find((x) => x.source.includes(`title ${t}`)).source;
  assert.match(src("Job sync_inventory"), /actor Scheduler[\s\S]*Scheduler->>jobs: run job sync_inventory \(date\)\n\s+jobs->>jobs__jobs_py: sync_inventory\(\)/);
  assert.match(src("Job sync_inventory"), /jobs-->>Scheduler: done · returns \{'tea': 3\} · /);
  assert.match(src("Job purge_sessions"), /jobs--xScheduler: failed: RuntimeError: session store unreachable · /);
  assert.match(src("Job sync_inventory"), /%% sql: 0 \{"k":"job","q":"sync_inventory","id":"inventory","tr":"date\[/);
  assert.match(src("Call of jobs.poll_feed"), /actor Background[\s\S]*Background->>jobs: call poll_feed\n\s+jobs->>jobs__jobs_py: poll_feed\(page=1\)/);
});

test("background work in a process pool: --entry functions run in workers the forkserver forked, or spawned, are recorded", { timeout: 60000 }, () => {
  const s = setup(), methods = process.platform === "win32" ? ["spawn"] : ["forkserver", "spawn"];
  const r = spawnSync(py, [flowtrace, "--requests", "--runs", s.runs, "--service", "pool", "--entry", "pool:square", "--entry", "crunch", "pool.py", ...methods],
    { cwd: dir, env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const docs = load(s.runs), of = (p) => docs.filter((d) => d.request.path === p);
  assert.deepEqual(of("pool:crunch").map((d) => d.calls[0].returns), methods.map(() => "13"));
  assert.deepEqual(of("pool:square").map((d) => d.calls[0].returns).sort(), methods.flatMap(() => ["4", "9"]).sort(),
    "each call in a worker process, though there the script runs as __mp_main__");
});

test("background work in a thread pool: run_in_executor, the default executor, to_thread and submit stay part of the request", { timeout: 30000 }, () => {
  const s = setup();
  const r = spawnSync(py, [flowtrace, "--requests", "--runs", s.runs, "--service", "threads", "--entry", "handle", "threads.py"], { cwd: dir, env: s.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[2, 4, 6, 9\] 18/, "the program worked as before");
  const docs = load(s.runs);
  assert.deepEqual(docs.map((d) => d.request.path), ["threads:handle"], "work submitted outside a request isn't recorded");
  const [d] = docs, byId = new Map(d.calls.map((c) => [c.id, c]));
  assert.deepEqual(d.calls.map((c) => `${c.qualname}<${c.parent ? byId.get(c.parent).qualname : "-"} ${c.returns}`),
    ["handle<- [2, 4, 6, 9]", "resize<handle 2", "resize<handle 4", "resize<handle 6", "thumbnail<handle 9", "resize<thumbnail 8"]);
});
