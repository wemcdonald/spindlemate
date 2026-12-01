import { useEffect, useState } from "react";

export type ViewportMode = "phone" | "tablet" | "desktop";
export const PHONE_MAX = 820;
export const TABLET_MAX = 1200;

function measure(): { mode: ViewportMode; width: number } {
  const width = window.innerWidth;
  return { width, mode: width < PHONE_MAX ? "phone" : width < TABLET_MAX ? "tablet" : "desktop" };
}

export function useViewport(): { mode: ViewportMode; width: number } {
  const [v, setV] = useState(measure);
  useEffect(() => {
    const f = () => setV((prev) => {
      const next = measure();
      return next.mode === prev.mode && next.width === prev.width ? prev : next;
    });
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);
  return v;
}
