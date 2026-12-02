// Baileys auth state kept in Redis, so a serverless function can resume the
// linked-device session on every invocation without a disk.

import { BufferJSON, initAuthCreds, proto, type AuthenticationState, type SignalDataTypeMap } from "baileys";

/** Plain string key-value operations (no JSON auto-parsing). */
export interface RawKV {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { ex?: number; nx?: boolean }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  /** Several keys in one command (MGET). Optional: without it each key is read on its own. */
  mget?(...keys: string[]): Promise<(string | null)[]>;
  /** Several keys in one command (MSET), no expiry. Optional: without it each key is written on its own. */
  mset?(values: Record<string, string>): Promise<unknown>;
  keys?(pattern: string): Promise<string[]>;
  /** Incremental key scan (SCAN). Preferred over keys on Redis: KEYS scans the whole keyspace in one call. */
  scan?(cursor: string, opts: { match: string; count?: number }): Promise<[string, string[]]>;
}

/** Every key matching pattern. Uses SCAN when the store has it, otherwise KEYS, otherwise nothing. */
export async function scanKeys(kv: RawKV, pattern: string): Promise<string[]> {
  if (kv.scan) {
    const out: string[] = [];
    let cursor = "0";
    do {
      const [next, keys] = await kv.scan(cursor, { match: pattern, count: 1000 });
      out.push(...keys);
      cursor = String(next);
    } while (cursor !== "0");
    return [...new Set(out)];
  }
  return kv.keys ? kv.keys(pattern) : [];
}

export class MemoryRawKV implements RawKV {
  private m = new Map<string, { v: string; exp?: number }>();
  async get(k: string) {
    const e = this.m.get(k);
    if (!e) return null;
    if (e.exp && e.exp < Date.now()) {
      this.m.delete(k);
      return null;
    }
    return e.v;
  }
  async set(k: string, v: string, opts?: { ex?: number; nx?: boolean }) {
    if (opts?.nx && (await this.get(k)) !== null) return null;
    this.m.set(k, { v, exp: opts?.ex ? Date.now() + opts.ex * 1000 : undefined });
    return "OK";
  }
  async del(...keys: string[]) {
    keys.forEach((k) => this.m.delete(k));
    return keys.length;
  }
  async keys(pattern: string) {
    const prefix = pattern.replace(/\*$/, "");
    return [...this.m.keys()].filter((k) => k.startsWith(prefix));
  }
}

const P = "wa:";
/** Keys per MGET/MSET/DEL, so one request stays small. */
const BATCH = 100;

export async function redisAuthState(kv: RawKV): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; flush: () => Promise<void> }> {
  const read = async (key: string) => {
    const raw = await kv.get(P + key);
    return raw ? JSON.parse(raw, BufferJSON.reviver) : null;
  };
  const pending = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    pending.add(p);
    p.finally(() => pending.delete(p));
    return p;
  };
  const write = (key: string, value: unknown) => track(kv.set(P + key, JSON.stringify(value, BufferJSON.replacer)));

  const creds = (await read("creds")) ?? initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const out: { [id: string]: SignalDataTypeMap[T] } = {};
          const keep = (id: string, raw: string | null) => {
            let value = raw ? JSON.parse(raw, BufferJSON.reviver) : null;
            if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            if (value) out[id] = value;
          };
          if (kv.mget) {
            // One MGET per batch instead of one GET per key: Upstash bills every command.
            for (let i = 0; i < ids.length; i += BATCH) {
              const part = ids.slice(i, i + BATCH);
              const rows = await kv.mget(...part.map((id) => `${P}k:${type}:${id}`));
              part.forEach((id, j) => keep(id, rows[j] ?? null));
            }
            return out;
          }
          await Promise.all(ids.map(async (id) => keep(id, await kv.get(`${P}k:${type}:${id}`))));
          return out;
        },
        set: async (data: any) => {
          const sets: Record<string, string> = {};
          const dels: string[] = [];
          for (const type in data) {
            for (const id in data[type]) {
              const value = data[type][id];
              if (value) sets[`k:${type}:${id}`] = JSON.stringify(value, BufferJSON.replacer);
              else dels.push(`k:${type}:${id}`);
            }
          }
          const ops: Promise<unknown>[] = [];
          const setKeys = Object.keys(sets);
          if (kv.mset && setKeys.length > 1) {
            // One MSET and one DEL instead of a command per key. Same keys and values, no expiry, as before.
            for (let i = 0; i < setKeys.length; i += BATCH) {
              const part = Object.fromEntries(setKeys.slice(i, i + BATCH).map((k) => [P + k, sets[k]]));
              ops.push(track(kv.mset(part)));
            }
          } else {
            for (const k of setKeys) ops.push(track(kv.set(P + k, sets[k])));
          }
          for (let i = 0; i < dels.length; i += BATCH) ops.push(track(kv.del(...dels.slice(i, i + BATCH).map((k) => P + k))));
          await Promise.all(ops);
        },
      },
    },
    saveCreds: async () => {
      await write("creds", creds);
    },
    /** Waits for every in-flight write, so nothing is lost when the function ends. */
    flush: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}

/** Forgets the linked device (after logout or to re-pair). */
export async function clearAuth(kv: RawKV) {
  const keys = await scanKeys(kv, P + "*");
  if (!keys.length) keys.push(P + "creds");
  for (let i = 0; i < keys.length; i += 500) await kv.del(...keys.slice(i, i + 500));
}

export async function isPaired(kv: RawKV): Promise<{ paired: boolean; me?: string; name?: string }> {
  const raw = await kv.get(P + "creds");
  if (!raw) return { paired: false };
  const c = JSON.parse(raw, BufferJSON.reviver);
  return { paired: !!c.registered || !!c.me?.id, me: c.me?.id, name: c.me?.name };
}
