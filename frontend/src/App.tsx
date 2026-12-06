import { useCallback, useEffect, useState } from "react";
import { DEMO, resetDemo, type ApiError } from "./api/client";
import type { Direction, Junction, VehicleType } from "./api/types";
import { useActions } from "./hooks/useActions";
import { useJunctionList, useLiveJunction, useTicker } from "./hooks/useLive";
import { JunctionPlan } from "./components/JunctionPlan";
import { SchedulerPanel, SignalTable, StatusStrip } from "./components/StatusPanels";
import { ControllerPanel, OverridePanel, TrafficPanel } from "./components/ControlPanels";
import { StressTestPanel } from "./components/StressTest";
import { EventJournal, ThroughputPanel } from "./components/Journal";
import { AlarmBanner, CreateJunctionDialog, TopBar, ViewTabs, alarmFor, type Alarm } from "./components/Shell";
import { Panel } from "./components/ui";

const readHash = () => decodeURIComponent(location.hash.replace(/^#/, "")) || null;

/** The console's views: the operating overview first, detail and diagnostics one click away. */
const VIEWS = ["operate", "controller", "journal", "test"] as const;
type View = (typeof VIEWS)[number];
const readView = (): View => {
  const v = localStorage.getItem("view");
  return (VIEWS as readonly string[]).includes(v ?? "") ? (v as View) : "operate";
};

export function App() {
  const { list, online, lastOkAt, retryAt, reload } = useJunctionList();
  const [selected, setSelected] = useState<string | null>(readHash);
  const [operator, setOperator] = useState(() => localStorage.getItem("operator") ?? "op-01");
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<View>(readView);
  const [rejection, setRejection] = useState<Alarm | null>(null);
  const [ghosts, setGhosts] = useState<Array<{ id: string; direction: Direction; type: VehicleType }>>([]);
  const live = useLiveJunction(selected);
  const j = live.junction;
  useTicker(250);
  const offline = online === false;
  // Without a link we don't know what happened since the last snapshot, so timers and waits are
  // shown as of that snapshot instead of counting on as if they were live. The top-bar clock keeps running.
  const clockNow = live.serverNow();
  const now = offline && j ? j.server_time : clockNow;

  // keep the selection valid and mirrored in the URL
  useEffect(() => {
    if (!list?.length) return;
    if (!selected || !list.some((x) => x.id === selected)) setSelected(list[0].id);
  }, [list, selected]);
  useEffect(() => {
    if (selected && readHash() !== selected) history.replaceState(null, "", `#${encodeURIComponent(selected)}`);
  }, [selected]);
  useEffect(() => {
    const onHash = () => setSelected(readHash());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => localStorage.setItem("operator", operator), [operator]);
  useEffect(() => localStorage.setItem("view", view), [view]);
  // Junction data (stream or 1 s poll) can come back long before the list poll's backed-off retry:
  // a fresh snapshot while marked offline means the server is reachable, so re-check the link at once.
  useEffect(() => {
    if (offline && live.lastUpdate) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.lastUpdate]);
  // And the other way round: a failed junction poll means the link may be down, so don't wait for the list poll.
  useEffect(() => {
    if (live.transport === "offline" && online) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.transport]);
  useEffect(() => {
    setGhosts([]);
    setRejection(null);
  }, [selected]);
  useEffect(() => {
    if (!rejection) return;
    const t = setTimeout(() => setRejection(null), 12_000);
    return () => clearTimeout(t);
  }, [rejection]);

  const onError = useCallback(
    (e: ApiError, key: string) => {
      if (e.offline) void reload();
      const body = e.body as { state?: Junction } | undefined;
      if (body?.state) live.accept(body.state);
      setRejection({
        key: `rej-${key}-${Date.now()}`,
        level: e.status === 0 || e.status >= 500 ? "high" : "info",
        title: e.status === 0 ? "REQUEST NOT SENT" : `REJECTED · ${e.code}`,
        text: `${e.message}${e.status ? ` (HTTP ${e.status})` : ""}`,
        dismissable: true,
      });
    },
    [live, reload],
  );
  const { run, pending, notes, reset } = useActions(onError);
  useEffect(reset, [selected, reset]);

  const planPanel = (j: Junction) => (
    <Panel
      title={`${j.name} · plan view`}
      meta={
        <span className="mono">
          {j.id} · {j.config.approaches.length === 4 ? "cross" : "T-junction"} · Y {j.config.yellow_ms / 1000}s · AR {j.config.all_red_ms / 1000}s
        </span>
      }
      className="plan-panel"
    >
      <JunctionPlan j={j} ghosts={ghosts} />
      <ul className="plan-legend">
        <li>
          <i className="lamp lamp-green" /> lit lamp = confirmed by controller (actual)
        </li>
        <li>
          <i className="caret-key" /> caret = commanded (desired)
        </li>
        <li>
          <i className="frame-key" /> dashed frame = not yet confirmed
        </li>
      </ul>
    </Panel>
  );

  const alarm = alarmFor(j, online, lastOkAt, retryAt, now);
  const common = j && { j, now, run, pending, notes, operator, onState: live.accept };

  return (
    <div className="console">
      <TopBar
        list={list && j ? list.map((x) => (x.id === j.id && j.version >= x.version ? j : x)) : list}
        selected={selected}
        onSelect={setSelected}
        onCreate={() => setCreating(true)}
        operator={operator}
        setOperator={setOperator}
        transport={live.transport}
        online={online}
        serverNow={clockNow}
      />
      <AlarmBanner alarm={alarm} rejection={rejection} onDismiss={() => setRejection(null)} />
      <ViewTabs
        value={view}
        onChange={setView}
        views={[
          { id: "operate", label: "Operate", short: "Operate", hint: "Plan view, traffic simulation and manual override" },
          {
            id: "controller",
            label: "Signals & controller",
            short: "Controller",
            hint: "Commanded vs confirmed signals, the PLC simulator and the scheduler's scores",
            flag:
              j && (j.controller.status !== "ONLINE" || j.unsynced_approaches.length)
                ? "Controller not confirming: commanded and confirmed signals differ"
                : null,
          },
          { id: "journal", label: "Journal & stats", short: "Journal", hint: "The append-only event journal and the last 60 minutes" },
          { id: "test", label: "Stress test", short: "Test", hint: "Five concurrent requests, then seven checks on the result" },
        ]}
      />

      {!j || !common ? (
        <main className="workspace-empty">
          <p className="placeholder mono">
            {offline ? "Interlock server unreachable. Start it with npm run dev; this screen reconnects on its own." : list?.length === 0 ? "No junctions configured." : "Loading junction state…"}
          </p>
        </main>
      ) : (
        <fieldset className="workspace" disabled={offline} aria-busy={live.transport === "connecting"}>
          <StatusStrip j={j} now={now} />

          {/* Every view stays mounted while hidden, so filters, test results and scroll positions survive a switch. */}
          <section className="view view-operate" role="tabpanel" id="view-operate" aria-labelledby="view-tab-operate" hidden={view !== "operate"}>
            <div className="col">{planPanel(j)}</div>
            <div className="col">
              <TrafficPanel
                {...common}
                ghosts={ghosts}
                addGhost={(g) => setGhosts((x) => [...x, g])}
                dropGhost={(id) => setGhosts((x) => x.filter((g) => g.id !== id))}
              />
              <OverridePanel {...common} />
            </div>
          </section>

          <section className="view view-controller" role="tabpanel" id="view-controller" aria-labelledby="view-tab-controller" hidden={view !== "controller"}>
            <div className="col">
              <Panel title="Signals" meta="commanded vs confirmed">
                <SignalTable j={j} now={now} />
              </Panel>
              <SchedulerPanel j={j} now={now} />
            </div>
            <div className="col">
              <ControllerPanel {...common} />
            </div>
          </section>

          <section className="view view-journal" role="tabpanel" id="view-journal" aria-labelledby="view-tab-journal" hidden={view !== "journal"}>
            <EventJournal j={j} />
            <ThroughputPanel j={j} />
          </section>

          <section className="view view-test" role="tabpanel" id="view-test" aria-labelledby="view-tab-test" hidden={view !== "test"}>
            <div className="col">{planPanel(j)}</div>
            <div className="col">
              <StressTestPanel j={j} operator={operator} onState={live.accept} />
            </div>
          </section>
        </fieldset>
      )}

      <footer className="foot mono">
        <span>CSI Smart Tech · bay interlock prototype</span>
        {DEMO && (
          <span className="foot-demo">
            Demo: the interlock runs in this tab (simulated PLC, journal kept until the tab closes).{" "}
            <button
              type="button"
              className="foot-link"
              onClick={() => {
                if (confirm("Reset the demo? This clears its junctions and journal and starts again from a fresh junction.")) resetDemo();
              }}
            >
              Reset demo
            </button>
          </span>
        )}
        <span>
          {live.lastUpdate ? `last update ${new Date(live.lastUpdate).toLocaleTimeString()}` : "no data yet"} · not certified for physical equipment
        </span>
      </footer>

      <CreateJunctionDialog
        open={creating}
        existing={(list ?? []).map((x) => x.id)}
        onClose={() => setCreating(false)}
        onCreated={(created) => {
          setCreating(false);
          // select only once the list contains it, or the "keep selection valid" effect snaps back
          void reload().then(() => setSelected(created.id));
        }}
      />
    </div>
  );
}
