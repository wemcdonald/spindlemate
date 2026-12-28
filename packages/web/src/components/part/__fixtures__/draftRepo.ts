import type { ProcessDraft } from "@spindlemate/protocol";
import data from "./draftRepo.json";

/**
 * Fixture: the real repo draft (M3) from the server's drafter for
 * packages/server/test/fixtures/repo-bracket (README "Making one", three G-code files and a
 * probing-only one; both setups on G54, so there's a question). Regenerate with
 * `npx tsx packages/server/test/fixtures/dump-web-drafts.ts`.
 */
export const draftRepo = data as unknown as ProcessDraft;
