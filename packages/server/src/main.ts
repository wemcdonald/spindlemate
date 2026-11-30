import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { DEFAULT_DRIVER_OPTIONS, MachineDriver } from "./driver.js";
import { Store } from "./store.js";
import { Library } from "./library.js";
import { JobService } from "./jobs.js";
import { analyzeGcode } from "./analyze.js";
import { transportFor, type TransportKind } from "./transport.js";
import { Settings } from "./settings.js";
import { Auth } from "./auth.js";
import { CameraBroker, DEFAULT_BROKER_OPTIONS, socketFactoryFor, Z1CameraSource } from "./camera.js";

const env = process.env;
const readOnly = env["READ_ONLY"] !== "0";
const transport = (env["MACHINE_TRANSPORT"] ?? "tcp") as TransportKind;
const host = env["MACHINE_HOST"] || undefined;
const bind = env["BIND"] ?? "127.0.0.1";
const port = Number(env["PORT"] ?? 8080);
const discoveryPort = env["DISCOVERY_PORT"] === "off" ? undefined : Number(env["DISCOVERY_PORT"] ?? 3333);

const driver = new MachineDriver({
  ...DEFAULT_DRIVER_OPTIONS,
  host,
  port: Number(env["MACHINE_PORT"] ?? 2222),
  transport: transportFor(transport),
  readOnly,
  discoveryPort,
});
const store = new Store(env["DB_PATH"] ?? fileURLToPath(new URL("../../../data/events.db", import.meta.url)));
const library = new Library(store.db, env["FILES_DIR"] ?? fileURLToPath(new URL("../../../data/files", import.meta.url)), analyzeGcode);
const jobs = new JobService(driver, library);
const settings = new Settings(store.db);
const auth = new Auth(store.db, settings);
const camera = new CameraBroker(
  new Z1CameraSource({ host: () => driver.host, socketFactory: socketFactoryFor(transport) }),
  DEFAULT_BROKER_OPTIONS,
);
const app = await buildApp({
  driver,
  store,
  library,
  jobs,
  settings,
  auth,
  camera,
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  jogHeartbeatTimeoutMs: 600,
  logger: true,
});

driver.on("log", (m) => app.log.info({ driver: true }, m));
driver.on("connection", (c) => app.log.info({ connection: c, identity: driver.identity }, "machine connection"));
driver.start();
await app.listen({ host: bind, port });
if (!auth.passwordSet) app.log.warn("No password set: auth is disabled. Run `pnpm --filter server passwd` to set one.");
app.log.info({ readOnly, transport, host: host ?? "(discovery)", bind, port }, "z1 controller up");

const shutdown = async () => {
  await driver.stop();
  await app.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
