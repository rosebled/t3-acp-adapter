import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeServerMessage,
  encodeAck,
  encodeInterrupt,
  encodePing,
  encodeRequest,
  exitErrorMessage,
  type ServerExit,
} from "../src/t3/rpc.js";

test("encodes a request as Effect RPC JSON", () => {
  const encoded = JSON.parse(encodeRequest("7", "orchestration.dispatchCommand", { type: "thread.archive" }));
  assert.deepEqual(encoded, {
    _tag: "Request",
    id: "7",
    tag: "orchestration.dispatchCommand",
    payload: { type: "thread.archive" },
    headers: [],
  });
});

test("encodes control messages", () => {
  assert.deepEqual(JSON.parse(encodeAck("1")), { _tag: "Ack", requestId: "1" });
  assert.deepEqual(JSON.parse(encodeInterrupt(1)), { _tag: "Interrupt", requestId: 1 });
  assert.deepEqual(JSON.parse(encodePing()), { _tag: "Ping" });
});

test("decodes a streamed chunk", () => {
  const message = decodeServerMessage('{"_tag":"Chunk","requestId":"3","values":[{"kind":"snapshot"}]}');
  assert.deepEqual(message, { _tag: "Chunk", requestId: "3", values: [{ kind: "snapshot" }] });
});

test("decodes a successful exit", () => {
  const message = decodeServerMessage('{"_tag":"Exit","requestId":4,"exit":{"_tag":"Success","value":{"sequence":9}}}');
  assert.deepEqual(message, { _tag: "Exit", requestId: 4, exit: { _tag: "Success", value: { sequence: 9 } } });
});

test("decodes a failed exit and reads T3's message", () => {
  const raw = JSON.stringify({
    _tag: "Exit",
    requestId: "5",
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: "Model is not advertised." } }],
    },
  });
  const message = decodeServerMessage(raw);
  assert.equal(message?._tag, "Exit");
  if (message?._tag !== "Exit") return;
  assert.equal(message.exit._tag, "Failure");
  assert.equal(exitErrorMessage(message.exit), "Model is not advertised.");
});

test("reads a defect cause", () => {
  const exit: ServerExit = { _tag: "Failure", cause: [{ _tag: "Die", defect: { message: "boom" } }] };
  assert.equal(exitErrorMessage(exit), "boom");
  assert.equal(exitErrorMessage({ _tag: "Failure", cause: [{ _tag: "Interrupt" }] }, "interrupted"), "interrupted");
});

test("decodes pings, server requests, defects and ignores unknown frames", () => {
  assert.deepEqual(decodeServerMessage('{"_tag":"Pong"}'), { _tag: "Pong" });
  assert.deepEqual(decodeServerMessage('{"_tag":"Request","id":"9","tag":"server.ping","payload":{}}'), {
    _tag: "Request",
    id: "9",
    tag: "server.ping",
    payload: {},
  });
  assert.deepEqual(decodeServerMessage('{"_tag":"Defect","defect":"x"}'), { _tag: "Defect", defect: "x" });
  assert.equal(decodeServerMessage('{"_tag":"SomethingNew","value":1}'), null);
  assert.equal(decodeServerMessage("not json"), null);
  assert.equal(decodeServerMessage('{"_tag":"Chunk","requestId":"1","values":"nope"}'), null);
});

test("decodes an unknown thread event without failing", () => {
  const message = decodeServerMessage(
    '{"_tag":"Chunk","requestId":"2","values":[{"kind":"unknown-event","sequence":1,"eventType":"future.thing"}]}',
  );
  assert.equal(message?._tag, "Chunk");
});
