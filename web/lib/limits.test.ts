import { test } from "node:test";
import assert from "node:assert/strict";
import { BusyError, makeLimiter, TooSlowError } from "./limits";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("never runs more than max tasks at once", async () => {
  const run = makeLimiter(2, 1000);
  let now = 0;
  let peak = 0;
  const job = async () => {
    peak = Math.max(peak, ++now);
    await sleep(20);
    now--;
    return 1;
  };
  const out = await Promise.all(Array.from({ length: 6 }, () => run(job, 1000)));
  assert.equal(out.length, 6);
  assert.equal(peak, 2);
});

test("a task that hangs is stopped and frees its slot", async () => {
  const run = makeLimiter(1, 1000);
  await assert.rejects(run(() => new Promise(() => {}), 30), TooSlowError);
  assert.equal(await run(async () => "ok", 100), "ok");
});

test("a caller that waits too long gets BusyError", async () => {
  const run = makeLimiter(1, 30);
  const slow = run(() => sleep(120).then(() => "done"), 500);
  await assert.rejects(run(async () => "late", 500), BusyError);
  assert.equal(await slow, "done");
});

test("errors from a task release the slot", async () => {
  const run = makeLimiter(1, 100);
  await assert.rejects(run(async () => { throw new Error("boom"); }, 100), /boom/);
  assert.equal(await run(async () => 2, 100), 2);
});
