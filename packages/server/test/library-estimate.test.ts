import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FileStats } from "@spindlemate/protocol";
import { analyzeGcode, ESTIMATE_VERSION } from "../src/analyze.js";
import { Library } from "../src/library.js";
import { Store } from "../src/store.js";

describe("Library time estimates", () => {
  it("recomputes stats with an older estimate version at startup", () => {
    const store = new Store(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "mc-est-"));
    const old: FileStats = { lines: 1, bounds: undefined, estimatedSec: 1, tools: [], wcs: [], spindleMax: 0, warnings: 0, errors: 0, headerTools: [], entryPlunges: [] };
    const f = new Library(store.db, dir, () => old).add("a.nc", new TextEncoder().encode("G90 G0 Z5\nG1 X100 F600\n"));
    expect(f.stats?.estimatedSec).toBe(1);
    // a Library given no estimate version leaves stats alone
    expect(new Library(store.db, dir, analyzeGcode).get(f.id)?.stats?.estimatedSec).toBe(1);
    const fresh = new Library(store.db, dir, analyzeGcode, ESTIMATE_VERSION).get(f.id)?.stats;
    expect(fresh?.estimateVersion).toBe(ESTIMATE_VERSION);
    // 5 mm of Z at 600 mm/min and 100 mm of X at 600 mm/min, plus acceleration
    expect(fresh?.estimatedSec).toBeGreaterThanOrEqual(11);
    expect(fresh?.estimatedSec).toBeLessThan(13);
  });
});
