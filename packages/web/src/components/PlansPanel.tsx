import { isPlanPending, planActions, usePlanBusy, usePlanList } from "../plans.ts";
import { Collapsible } from "./Collapsible.tsx";
import { PlanCard } from "./PlanCard.tsx";

/**
 * Plans waiting for Will (proposed), running or paused are always shown, near the top.
 * Finished ones live in a collapsible "Recent plans".
 */
export function PlansPanel() {
  const plans = usePlanList();
  const anyBusy = usePlanBusy();
  const pending = plans.filter(isPlanPending);
  const recent = plans.filter((p) => !isPlanPending(p)).slice(0, 10);
  return (
    <>
      {pending.length > 0 && (
        <section className="panel plans-live">
          <header className="panel-head">
            <span>Plans</span>
            <span className="chip">{pending.length}</span>
          </header>
          <div className="panel-body stack">
            {[...pending]
              .sort((a, b) => rank(a.status) - rank(b.status))
              .map((p) => (
                <PlanCard key={p.id} plan={p} actions={planActions} busy={anyBusy} />
              ))}
          </div>
        </section>
      )}
      {recent.length > 0 && (
        <Collapsible title={`Recent plans (${recent.length})`}>
          <div className="stack">
            {recent.map((p) => (
              <PlanCard key={p.id} plan={p} actions={planActions} busy={anyBusy} />
            ))}
          </div>
        </Collapsible>
      )}
    </>
  );
}

function rank(status: string): number {
  return status === "paused" ? 0 : status === "running" ? 1 : 2;
}
