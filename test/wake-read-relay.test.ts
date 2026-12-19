import { expect, it, vi, afterEach } from "vitest";
const fake = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/mcp-client/daemon-spawn.js", () => ({ ensureDaemon: async () => ({socketPath:"fixture"}) }));
vi.mock("../src/mcp-client/ipc-client.js", () => ({
  IpcClient: class {
    async connect() {}
    async handshake(p: {version:string}) { return {daemonVersion:p.version}; }
    call = fake.call;
  },
  IpcError: class extends Error {}
}));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); fake.call.mockReset(); });
const id = "desk_item:sample";
async function setup() {
  vi.stubEnv("SOULD_UNATTENDED","1");
  vi.stubEnv("SOULD_UNATTENDED_ITEM",id);
  vi.stubEnv("SOULD_UNATTENDED_REQUEST","21");
  vi.stubEnv("SOULD_UNATTENDED_GENERATION","5");
  vi.stubEnv("SOULD_AGENT","claude-code");
  const {__testing} = await import("../src/mcp-client/index.js");
  return (args: Record<string,unknown>) => __testing.handleToolCall("desk",{id,...args});
}
it("requires a successful latest read, checks each page, never forwards the cursor or changes the pinned revision on a stale page", async () => {
  const run = await setup();
  const raw = id + "  question\n\n" + "history ".repeat(8000) + "\nReply 21, astra, info:\nCURRENT";
  let revision = 21;
  fake.call.mockImplementation(async (method,args) => {
    if (method==="wake.check") return {ok:true, revision};
    if (method==="tool.desk") return {content:[{type:"text", text:raw}]};
    if (method==="wake.reply") return {ok:args.revision===revision, error:"revision changed"};
    throw new Error(method);
  });
  expect((await run({action:"read",cursor:"21:100"})).content[0].text).toMatch(/latest page/);
  expect((await run({action:"reply",body:"defer"})).content[0].text).toMatch(/Read the item first/);
  const latest = (await run({action:"read"})).content[0].text;
  expect(latest).toContain("CURRENT");
  const cursor = latest.match(/cursor (\d+:\d+)/)![1];
  expect((await run({action:"read", cursor})).content[0].text).toContain("older slice");
  revision++;
  expect((await run({action:"read",cursor})).content[0].text).toMatch(/latest page/);
  expect((await run({action:"reply",body:"defer",verdict:"changes"})).content[0].text).toContain("revision changed");
  expect(fake.call.mock.calls.filter(([m]) => m==="wake.check")).toHaveLength(4);
  for (const [m,p] of fake.call.mock.calls) {
    if (m==="tool.desk") expect(p.args).toEqual({id,action:"read"});
    if (m==="wake.reply") expect(p).toMatchObject({revision:21, request:21, generation:5, item:id, needsAttended:true});
  }
});
it("never grants write eligibility after a failed read or when the switch is off", async () => {
  const run = await setup();
  fake.call.mockResolvedValueOnce({ok:true,revision:21})
    .mockResolvedValueOnce({content:[{type:"text",text:"Desk unavailable"}]})
    .mockResolvedValueOnce({ok:false,error:"stopped"});
  expect((await run({action:"read"})).content[0].text).toBe("Desk unavailable");
  expect((await run({action:"read"})).content[0].text).toContain("stopped");
  expect((await run({action:"reply",body:"defer"})).content[0].text).toMatch(/Read the item first/);
  expect(fake.call).toHaveBeenCalledTimes(3);
});
