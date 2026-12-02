// The marketing MCP tools, exercised directly. The official /api/mcp route does not register them
// (it serves the 12 Cloud API tools), so scripts/e2e.mjs cannot reach them over HTTP; these are the
// same checks that e2e ran against them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerMarketingTools } from "./marketing-tools";
import { readConfig } from "./config";
import { GraphError } from "./graph";
import { MemoryKV, Store } from "./store";
import { ingest } from "./webhook";

type Result = { content: { text: string }[]; isError?: boolean };

function setup() {
  process.env.ALLOW_MEMORY_STORE = "1";
  const store = new Store(new MemoryKV());
  const offline = async () => {
    throw new GraphError("Meta is not reachable in tests", 0);
  };
  // Without Meta: every Graph call fails, as in e2e (fake token, no network).
  const graph = new Proxy({}, { get: () => offline }) as any;
  const cfg = readConfig({ WHATSAPP_PHONE_NUMBER_ID: "PN1", WHATSAPP_ACCESS_TOKEN: "x", MCP_SECRET: "s".repeat(32) });
  const tools = new Map<string, (args: any) => Promise<Result>>();
  const server = { registerTool: (name: string, _config: unknown, cb: (args: any) => Promise<Result>) => tools.set(name, cb) };
  registerMarketingTools(server as any, { graph, store, cfg });
  const call = (name: string, args: unknown) => tools.get(name)!(args);
  return { store, tools, call };
}

test("marketing tools: the 12 tools are registered", () => {
  const { tools } = setup();
  assert.deepEqual([...tools.keys()].sort(), ["campaign_advance", "campaign_control", "campaign_dry_run", "campaign_report", "campaign_start", "create_template", "delete_template", "get_template_status", "list_campaigns", "list_opt_outs", "manage_opt_out", "register_number"]);
});

test("marketing tools: a webhook 'stop' opts the customer out, numbers stay masked", async () => {
  const { store, call } = setup();
  assert.equal((await call("list_opt_outs", {})).content[0].text.includes('"total": 0'), true);
  const ts = Math.floor(Date.now() / 1000);
  await ingest(
    { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "PN1" }, messages: [{ from: "966500000009", id: "wamid.e2e.stop", timestamp: String(ts + 5), type: "text", text: { body: "إيقاف" } }] } }] }] },
    store,
    "PN1",
  );
  const outs = JSON.parse((await call("list_opt_outs", {})).content[0].text);
  assert.equal(outs.total, 1);
  assert.equal(outs.optOuts[0].phone, "96650****009");
  assert.ok(!JSON.stringify(outs).includes("966500000009"), "numbers are masked");
});

test("marketing tools: nothing starts or is submitted without Meta and a valid dry run", async () => {
  const { call } = setup();
  const dry = await call("campaign_dry_run", { template_name: "summer_offer", language: "ar", rows: [{ phone: "0500000001", consent_date: "2026-09-01", params: ["أحمد"] }] });
  const dryOut = JSON.parse(dry.content[0].text);
  assert.equal(dryOut.ok, false, "without Meta the number and template cannot be verified");
  assert.equal(dryOut.campaignId, undefined);
  assert.equal((await call("campaign_dry_run", { template_name: "x" })).isError, true, "needs an upload or rows");
  assert.equal((await call("campaign_start", { campaign_id: "nope", confirm_token: "nope" })).isError, true);
  assert.equal((await call("create_template", { name: "x", body: "{{1}} hello", body_examples: ["a"] })).isError, true, "a draft with errors is refused before anything is sent");
});
