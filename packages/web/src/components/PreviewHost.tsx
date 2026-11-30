import { Component, lazy, Suspense, type ReactNode } from "react";
import { useStore } from "../store.ts";

const PreviewPanel = lazy(() => import("./PreviewPanel.tsx"));

/** Keeps a failed preview (e.g. stale chunk after a server rebuild) from blanking the whole app. */
class PreviewBoundary extends Component<{ children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    if (this.state.error) {
      return (
        <section className="panel">
          <div className="panel-body">
            Preview failed to load ({this.state.error}). The server may have been updated.{" "}
            <button onClick={() => location.reload()}>Reload page</button>{" "}
            <button onClick={() => useStore.setState({ previewId: undefined })}>Close</button>
          </div>
        </section>
      );
    }
    return this.props.children;
  }
}

export function PreviewHost() {
  const id = useStore((s) => s.previewId);
  if (!id) return null;
  return (
    <PreviewBoundary key={id}>
      <Suspense fallback={<section className="panel"><div className="panel-body dim">Loading preview...</div></section>}>
        <PreviewPanel />
      </Suspense>
    </PreviewBoundary>
  );
}
