import type { ReactNode } from "react";

/** Small stroke icons (24-unit grid), decorative: callers label the button. */
function I({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return (
    <svg className={`ico ${className ?? ""}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export const Icon = {
  search: () => <I><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></I>,
  moon: () => <I><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z" /></I>,
  sun: () => <I><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></I>,
  home: () => <I><path d="M3 11l9-7 9 7M5 10v10h14V10" /></I>,
  probe: () => <I><path d="M12 3v12M7 10l5 5 5-5M5 21h14" /></I>,
  hold: () => <I><path d="M9 6v12M15 6v12" /></I>,
  light: () => <I><path d="M9 18h6M10 21h4M12 3a6 6 0 00-4 10.5c.7.8 1 1.5 1 2.5h6c0-1 .3-1.7 1-2.5A6 6 0 0012 3z" /></I>,
  unlock: () => <I><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 017.5-2" /></I>,
  focus: () => <I><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></I>,
  unfocus: () => <I><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /></I>,
  collapseLeft: () => <I><path d="M15 18l-6-6 6-6" /></I>,
  expandRight: () => <I><path d="M9 18l6-6-6-6" /></I>,
  collapseDown: () => <I><path d="M6 9l6 6 6-6" /></I>,
  split: () => <I><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></I>,
  close: () => <I><path d="M6 6l12 12M18 6L6 18" /></I>,
  machine: () => <I><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></I>,
  bed: () => <I><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M4 12h16M12 4v16" /></I>,
  chat: () => <I><path d="M4 5h16v11H8l-4 4z" /></I>,
  more: () => <I><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></I>,
  bolt: () => <I><path d="M13 2L4 14h7l-1 8 9-12h-7z" /></I>,
  check: () => <I><path d="M5 12l5 5 9-10" /></I>,
  x: () => <I><path d="M6 6l12 12M18 6L6 18" /></I>,
  info: () => <I><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></I>,
  play: () => <I><path d="M7 5l12 7-12 7z" /></I>,
  undo: () => <I><path d="M9 14L4 9l5-5" /><path d="M4 9h11a5 5 0 010 10h-3" /></I>,
  reset: () => <I><path d="M3 12a9 9 0 109-9 9.7 9.7 0 00-6.7 2.8L3 8" /><path d="M3 3v5h5" /></I>,
};
