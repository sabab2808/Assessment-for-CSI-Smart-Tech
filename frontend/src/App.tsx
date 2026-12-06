import { useCallback, useEffect, useState } from "react";
import type { ApiError } from "./api/client";
import type { Direction, Junction, VehicleType } from "./api/types";
import { useActions } from "./hooks/useActions";
import { useJunctionList, useLiveJunction, useTicker } from "./hooks/useLive";
import { JunctionPlan } from "./components/JunctionPlan";
import { SchedulerPanel, SignalTable, StatusStrip } from "./components/StatusPanels";
import { ControllerPanel, OverridePanel, TrafficPanel } from "./components/ControlPanels";
import { StressTestPanel } from "./components/StressTest";
import { EventJournal, ThroughputPanel } from "./components/Journal";
import { AlarmBanner, CreateJunctionDialog, TopBar, alarmFor, type Alarm } from "./components/Shell";
import { Panel } from "./components/ui";

const readHash = () => decodeURIComponent(location.hash.replace(/^#/, "")) || null;

export function App() {
  const { list, online, lastOkAt, retryAt, reload } = useJunctionList();
  const [selected, setSelected] = useState<string | null>(readHash);
  const [operator, setOperator] = useState(() => localStorage.getItem("operator") ?? "op-01");
  const [creating, setCreating] = useState(false);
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

      {!j || !common ? (
        <main className="layout layout-empty">
          <p className="placeholder mono">
            {offline ? "Interlock server unreachable. Start it with npm run dev; this screen reconnects on its own." : list?.length === 0 ? "No junctions configured." : "Loading junction state…"}
          </p>
        </main>
      ) : (
        <fieldset className="layout" disabled={offline} aria-busy={live.transport === "connecting"}>
          <div className="col col-plan">
            <Panel
              title={`${j.name} · plan view`}
              meta={
                <span className="mono">
                  {j.id} · {j.config.approaches.length === 4 ? "cross" : "T-junction"} · Y {j.config.yellow_ms / 1000}s · AR {j.config.all_red_ms / 1000}s
                </span>
              }
              className="plan-panel"
            >
              <StatusStrip j={j} now={now} />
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
            <Panel title="Signals" meta="desired vs actual">
              <SignalTable j={j} now={now} />
            </Panel>
            <ThroughputPanel j={j} />
          </div>
          <div className="col col-ops">
            <TrafficPanel
              {...common}
              ghosts={ghosts}
              addGhost={(g) => setGhosts((x) => [...x, g])}
              dropGhost={(id) => setGhosts((x) => x.filter((g) => g.id !== id))}
            />
            <OverridePanel {...common} />
            <StressTestPanel j={j} operator={operator} onState={live.accept} />
          </div>
          <div className="col col-sys">
            <ControllerPanel {...common} />
            <SchedulerPanel j={j} now={now} />
          </div>
          <div className="col-wide">
            <EventJournal j={j} />
          </div>
        </fieldset>
      )}

      <footer className="foot mono">
        <span>CSI Smart Tech · bay interlock prototype</span>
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
