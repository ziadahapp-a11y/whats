import { authenticate } from "@/lib/access";
import { personal, runtime } from "@/lib/runtime";
import { listAccounts, OFFICIAL } from "@/lib/wa/accounts";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// One-time build of a chat-list summary. Needs the master key or a full-scope device key.
//   POST /api/admin/build-summary                  the official number (as before)
//   POST /api/admin/build-summary?account=main     a personal number, by its id
// Once built, every new message keeps the summary current on its own.
export async function POST(req: Request) {
  const { cfg, base, account } = personal();
  const p = await authenticate(req, cfg, base);
  if (!p || p.scope !== "full") return Response.json({ error: "unauthorized" }, { status: 401 });

  const id = (new URL(req.url).searchParams.get("account") ?? "").trim().toLowerCase();
  let store;
  if (!id || id === OFFICIAL) store = runtime().store;
  else if ((await listAccounts(base)).some((a) => a.id === id)) store = account(id).store;
  else return Response.json({ error: `Unknown number "${id}".` }, { status: 404 });

  const started = Date.now();
  const chats = await store.rebuildSummary();
  return Response.json({ ok: true, account: id || OFFICIAL, chats, ms: Date.now() - started });
}
