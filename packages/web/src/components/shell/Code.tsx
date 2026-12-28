import { codeInfo } from "@spindlemate/protocol";

/**
 * A code shown as a detail after its human name: small, faint, monospace. Hover or tap (focus)
 * shows what it means. `c` is the code ("G54", "TLO", "M490.2"); `meaning` overrides the glossary.
 */
export function Code({ c, meaning }: { c: string; meaning?: string | undefined }) {
  const info = codeInfo(c);
  const tip = meaning ?? (info ? `${info.name}: ${info.meaning}` : undefined);
  return (
    <code className="codetag" tabIndex={tip ? 0 : undefined} title={tip} data-tip={tip}>
      {c}
    </code>
  );
}
