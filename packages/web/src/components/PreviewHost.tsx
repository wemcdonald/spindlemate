import { lazy, Suspense } from "react";
import { useStore } from "../store.ts";

const PreviewPanel = lazy(() => import("./PreviewPanel.tsx"));

export function PreviewHost() {
  const id = useStore((s) => s.previewId);
  if (!id) return null;
  return (
    <Suspense fallback={<section className="panel"><div className="panel-body dim">Loading preview...</div></section>}>
      <PreviewPanel />
    </Suspense>
  );
}
