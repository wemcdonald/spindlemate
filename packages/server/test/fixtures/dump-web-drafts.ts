/**
 * Writes the web's DraftReview fixtures from the real drafters (stream C), so the review UI is
 * tested against actual output: the bracket repo (M3) and the M4 session, before any answer, and
 * the session draft after "I measured the part" (a measure step with ___ blanks).
 *
 *   npx tsx packages/server/test/fixtures/dump-web-drafts.ts
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeGcode } from "../../src/analyze.js";
import { Library } from "../../src/library.js";
import { Store } from "../../src/store.js";
import { applyAnswer, labelDraft, syncDerived } from "../../src/onboarding/draftModel.js";
import { draftFromScan } from "../../src/onboarding/repoDraft.js";
import { scanPart } from "../../src/onboarding/scan.js";
import { libraryLookup } from "../../src/onboarding/service.js";
import { draftFromSession } from "../../src/onboarding/sessionDraft.js";
import { defaultSpan, sessionTimeline } from "../../src/onboarding/timeline.js";
import { addM4Files, FIXTURES, m4Journal } from "./m4-session.js";

const OUT = new URL("../../../web/src/components/part/__fixtures__/", import.meta.url).pathname;
const CREATED = new Date(2026, 11, 1, 11, 6).getTime();

const repo = draftFromScan(scanPart(join(FIXTURES, "repo-bracket")), "bracket", "Bracket").draft;
repo.id = "draft_repo_bracket";
repo.createdAt = CREATED;

const store = new Store(":memory:");
const library = new Library(store.db, mkdtempSync(join(tmpdir(), "mc-lib-")), analyzeGcode);
const entries = sessionTimeline(m4Journal(addM4Files(library)).rows, { library: libraryLookup(library) });
const x = draftFromSession(entries, defaultSpan(entries)!);
x.draft.id = "draft_session_bracket";
x.draft.createdAt = CREATED;
const session = structuredClone(x.draft);
const offsetQ = x.draft.questions.find((q) => q.options.some((o) => o.id === "measured"));
if (!offsetQ) throw new Error("no offset question in the M4 draft");
applyAnswer(x, offsetQ.id, "measured");
syncDerived(x);
const measured = x.draft;

// the service numbers the steps when it keeps a draft
for (const d of [repo, session, measured]) labelDraft(d);

const write = (name: string, v: unknown) => writeFileSync(join(OUT, name), `${JSON.stringify(v, null, 2)}\n`);
write("draftRepo.json", repo);
write("draftSession.json", session);
write("draftSessionMeasured.json", measured);
store.close();
console.log(`wrote ${repo.ops.length} + ${session.ops.length} + ${measured.ops.length} steps to ${OUT}`);
