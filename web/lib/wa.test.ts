import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRawKV, redisAuthState, isPaired, clearAuth } from "./wa/auth";
import { toStored, toJid } from "./wa/session";

test("auth state round-trips Buffers through Redis strings", async () => {
  const kv = new MemoryRawKV();
  const a = await redisAuthState(kv);
  assert.equal((await isPaired(kv)).paired, false);
  a.state.creds.registered = true;
  a.state.creds.me = { id: "966500000001:3@s.whatsapp.net", name: "Ali" };
  await a.saveCreds();
  await a.state.keys.set({ "pre-key": { "1": { public: Buffer.from([1, 2, 3]), private: Buffer.from([4, 5]) } } } as any);
  await a.flush();

  const b = await redisAuthState(kv);
  assert.equal(b.state.creds.registered, true);
  assert.ok(Buffer.isBuffer(b.state.creds.noiseKey.private) || b.state.creds.noiseKey.private instanceof Uint8Array);
  const keys = await b.state.keys.get("pre-key", ["1", "2"]);
  assert.deepEqual([...keys["1"].public], [1, 2, 3]);
  assert.equal(keys["2"], undefined);
  assert.deepEqual(await isPaired(kv), { paired: true, me: "966500000001:3@s.whatsapp.net", name: "Ali" });

  await b.state.keys.set({ "pre-key": { "1": null } } as any);
  await b.flush();
  assert.equal((await b.state.keys.get("pre-key", ["1"]))["1"], undefined);

  await clearAuth(kv);
  assert.equal((await isPaired(kv)).paired, false);
});

/** MemoryRawKV with MGET/MSET, counting commands the way Upstash bills them. */
class BatchKV extends MemoryRawKV {
  calls: string[] = [];
  override async get(k: string) {
    this.calls.push("get");
    return super.get(k);
  }
  override async set(k: string, v: string, o?: { ex?: number; nx?: boolean }) {
    this.calls.push("set");
    return super.set(k, v, o);
  }
  override async del(...ks: string[]) {
    this.calls.push("del");
    return super.del(...ks);
  }
  async mget(...ks: string[]) {
    this.calls.push("mget");
    return Promise.all(ks.map((k) => super.get(k)));
  }
  async mset(values: Record<string, string>) {
    this.calls.push("mset");
    for (const [k, v] of Object.entries(values)) await super.set(k, v);
    return "OK";
  }
}

test("signal keys use one MGET/MSET/DEL per batch and store exactly what the one-by-one path stores", async () => {
  const keys = { "pre-key": { "1": { public: Buffer.from([1]), private: Buffer.from([2]) }, "2": { public: Buffer.from([3]), private: Buffer.from([4]) } }, session: { "a.0": Buffer.from([9, 9]) } };

  const plain = new MemoryRawKV();
  const p = await redisAuthState(plain);
  await p.state.keys.set(keys as any);
  await p.flush();

  const batch = new BatchKV();
  const b = await redisAuthState(batch);
  batch.calls = [];
  await b.state.keys.set(keys as any);
  await b.flush();
  assert.deepEqual(batch.calls, ["mset"]);
  for (const k of ["wa:k:pre-key:1", "wa:k:pre-key:2", "wa:k:session:a.0"]) assert.equal(await batch.get(k), await plain.get(k));

  batch.calls = [];
  const got = await b.state.keys.get("pre-key", ["1", "2", "3"]);
  assert.deepEqual(batch.calls, ["mget"]);
  assert.deepEqual([...got["2"].public], [3]);
  assert.equal(got["3"], undefined);

  batch.calls = [];
  await b.state.keys.set({ "pre-key": { "1": null, "2": null } } as any);
  await b.flush();
  assert.deepEqual(batch.calls, ["del"]);
  assert.deepEqual(await b.state.keys.get("pre-key", ["1", "2"]), {});
});

test("lock is exclusive", async () => {
  const kv = new MemoryRawKV();
  assert.equal(await kv.set("wa:lock", "a", { nx: true, ex: 10 }), "OK");
  assert.equal(await kv.set("wa:lock", "b", { nx: true, ex: 10 }), null);
});

test("message conversion", () => {
  const dm = toStored({ key: { remoteJid: "966500000001@s.whatsapp.net", id: "A1", fromMe: false }, messageTimestamp: 1790000000, pushName: "Sara", message: { conversation: "وينك؟" } } as any)!;
  assert.equal(dm.text, "وينك؟");
  assert.equal(dm.direction, "in");
  assert.equal(dm.sender, "966500000001");
  assert.equal(dm.senderName, "Sara");

  const grp = toStored({ key: { remoteJid: "1203630@g.us", id: "G1", fromMe: false, participant: "99887766@lid", participantAlt: "966500000002@s.whatsapp.net" }, messageTimestamp: 1790000001, message: { ephemeralMessage: { message: { extendedTextMessage: { text: "الاجتماع بكرة", contextInfo: { stanzaId: "A0" } } } } } } as any)!;
  assert.equal(grp.text, "الاجتماع بكرة");
  assert.equal(grp.sender, "966500000002");
  assert.equal(grp.replyTo, "A0");

  const img = toStored({ key: { remoteJid: "966500000001@s.whatsapp.net", id: "I1", fromMe: true }, messageTimestamp: 1790000002, message: { imageMessage: { caption: "شوف", mimetype: "image/jpeg" } } } as any)!;
  assert.equal(img.type, "image");
  assert.equal(img.caption, "شوف");
  assert.equal(img.direction, "out");

  assert.equal(toStored({ key: { remoteJid: "status@broadcast", id: "S" }, message: { conversation: "x" } } as any), null);
  assert.equal(toStored({ key: { remoteJid: "1@s.whatsapp.net", id: "P" }, message: { protocolMessage: {} } } as any), null);
});

test("toJid", () => {
  assert.equal(toJid("+966 50 000 0001"), "966500000001@s.whatsapp.net");
  assert.equal(toJid("1203630@g.us"), "1203630@g.us");
  assert.throws(() => toJid("12"));
});
