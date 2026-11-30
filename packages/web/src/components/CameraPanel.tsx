import { useEffect, useRef, useState } from "react";
import { Collapsible } from "./Collapsible.tsx";

interface CamStatus {
  state: "idle" | "connecting" | "live" | "error";
  message: string | undefined;
}

/** Mounted only while the panel is open, so closing it releases the camera. */
function CameraView() {
  const img = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<CamStatus>({ state: "connecting", message: undefined });

  useEffect(() => {
    let ws: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let current: string | undefined;

    const connect = () => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const sock = new WebSocket(`${proto}//${location.host}/ws/camera`);
      ws = sock;
      sock.binaryType = "blob";
      sock.onmessage = (ev: MessageEvent<unknown>) => {
        if (typeof ev.data === "string") {
          try {
            setStatus(JSON.parse(ev.data) as CamStatus);
          } catch {
            /* ignore */
          }
          return;
        }
        if (!(ev.data instanceof Blob) || !img.current) return;
        const next = URL.createObjectURL(new Blob([ev.data], { type: "image/jpeg" }));
        img.current.src = next;
        if (current) URL.revokeObjectURL(current);
        current = next;
      };
      sock.onclose = () => {
        if (disposed || ws !== sock) return;
        setStatus({ state: "error", message: "disconnected from server" });
        timer = setTimeout(connect, 3000);
      };
    };
    connect();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      ws?.close();
      if (current) URL.revokeObjectURL(current);
    };
  }, []);

  return (
    <div className="camera">
      <div className="camera-frame">
        <img ref={img} alt="Machine camera" />
        {status.state !== "live" && (
          <div className="vp-msg dim">{status.state === "error" ? `Camera error: ${status.message ?? "unknown"}` : "Connecting to camera..."}</div>
        )}
      </div>
    </div>
  );
}

export function CameraPanel() {
  return (
    <Collapsible title="Camera">
      <CameraView />
    </Collapsible>
  );
}
