import { FakeZ1 } from "./fake-z1.js";

const port = Number(process.env["FAKE_Z1_PORT"] ?? 2222);
const sim = new FakeZ1({
  tcpPort: port,
  host: "0.0.0.0",
  name: process.env["FAKE_Z1_NAME"] ?? "FakeZ1",
  discovery: { port: 3333, address: "127.0.0.1", intervalMs: 1000 },
  log: (m) => console.log(`[fake-z1] ${m}`),
  // FAKE_Z1_AHOME=0: FuncSetting bit 0 clear (a Z1 without A homing)
  rotary: { aHome: process.env["FAKE_Z1_AHOME"] !== "0" },
});
const { tcpPort } = await sim.start();
console.log(`[fake-z1] listening on 0.0.0.0:${tcpPort}, discovery -> 127.0.0.1:3333`);
const bye = async () => {
  await sim.stop();
  process.exit(0);
};
process.on("SIGINT", bye);
process.on("SIGTERM", bye);
