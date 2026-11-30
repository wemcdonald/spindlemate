import { useEffect } from "react";
import { useStore } from "../store.ts";
import { send } from "../ws.ts";
import { Collapsible } from "./Collapsible.tsx";

const ROOT = "/sd/gcodes";

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
function fmtDate(m: string): string {
  return m.length === 14 ? `${m.slice(0, 4)}-${m.slice(4, 6)}-${m.slice(6, 8)} ${m.slice(8, 10)}:${m.slice(10, 12)}` : m;
}

export function FilesPanel() {
  const { files, filesDir, link } = useStore();
  const list = (dir: string) => send({ type: "listFiles", dir });
  useEffect(() => {
    if (link === "open") list(ROOT);
  }, [link]);
  const up = filesDir.replace(/\/[^/]+\/?$/, "") || "/";
  const canUp = filesDir !== ROOT && filesDir.startsWith(ROOT);
  return (
    <Collapsible
      title="SD files"
      actions={<button disabled={link !== "open"} onClick={() => list(filesDir)}>Refresh</button>}
    >
      <div className="dim">{filesDir}</div>
      <table className="files">
        <tbody>
          {canUp && (
            <tr className="dir" onClick={() => list(up)}><td colSpan={3}>..</td></tr>
          )}
          {files?.map((f) => (
            <tr
              key={f.name}
              className={f.isDir ? "dir" : ""}
              onClick={f.isDir ? () => list(`${filesDir.replace(/\/$/, "")}/${f.name}`) : undefined}
            >
              <td>{f.isDir ? `${f.name}/` : f.name}</td>
              <td className="num">{f.isDir ? "" : fmtSize(f.size)}</td>
              <td className="dim">{fmtDate(f.modified)}</td>
            </tr>
          ))}
          {files?.length === 0 && <tr><td className="dim">Empty</td></tr>}
        </tbody>
      </table>
    </Collapsible>
  );
}
