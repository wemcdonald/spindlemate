import { startStack } from "./stack.ts";

export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack();
  process.env["E2E_BASE_URL"] = stack.baseUrl;
  return stack.stop;
}
