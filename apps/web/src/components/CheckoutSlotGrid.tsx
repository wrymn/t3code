import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { percentOf } from "@t3tools/client-runtime/host-storage";
import {
  type CheckoutHolder,
  checkoutHolderOf,
  isCheckoutSlot,
  orderCheckouts,
  shortCheckoutLabels,
} from "@t3tools/client-runtime/state/checkout-holders";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedProjectRef } from "@t3tools/contracts/environment";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT } from "gt-react";
import { useSyncExternalStore } from "react";

import type { DraftId } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useClientSettings } from "../hooks/useSettings";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { formatBytes } from "../lib/formatBytes";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { useCheckoutHolders, useProjects } from "../state/entities";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { environmentHostPressureAtom } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { UsageRow, type UsageTone } from "./chat/ThreadDetailsUsage";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const IDLE_ATOM = Atom.make(AsyncResult.initial<HostResourcesSnapshot, never>()).pipe(
  Atom.withLabel("checkout-slot-grid:idle"),
);

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function MachineLoad({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const result = useAtomValue(
    inView ? serverEnvironment.liveHostResources({ environmentId, input: {} }) : IDLE_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const snapshot = result._tag === "Success" ? result.value : null;
  const cpuPercent =
    snapshot === null || snapshot.cpuUtilization === null
      ? null
      : percentOf(snapshot.cpuUtilization);
  const cpuTone = toneOf(pressure?.cpu);
  const totalMemory = snapshot?.totalMemoryBytes ?? 0;
  const usedMemory = snapshot === null ? 0 : totalMemory - snapshot.availableMemoryBytes;
  const memoryPercent = totalMemory > 0 ? percentOf(usedMemory / totalMemory) : null;
  return (
    <div className="grid grid-cols-2 gap-x-2 text-xs">
      <UsageRow
        stacked
        label={gt({ context: "machine load row label" })`CPU`}
        fill={cpuPercent ?? 0}
        tone={cpuTone}
        muted
        value={cpuPercent === null ? "–" : `${cpuPercent}%`}
        tooltip={
          <span className="text-foreground">
            {snapshot === null || cpuPercent === null
              ? gt`Unavailable`
              : cpuTone === null
                ? gt`${plural(
                    { count: snapshot.cpuCount },
                    {
                      one: part`${{ count: snapshot.cpuCount }} CPU`,
                      other: part`${{ count: snapshot.cpuCount }} CPUs`,
                    },
                  )}`
                : gt`Some tasks are waiting for a free CPU.`}
          </span>
        }
      />
      <UsageRow
        stacked
        label={gt({ context: "machine memory use" })`RAM`}
        fill={memoryPercent ?? 0}
        tone={toneOf(pressure?.memory)}
        muted
        value={memoryPercent === null ? "–" : `${memoryPercent}%`}
        tooltip={
          <span className="text-foreground">
            {memoryPercent === null
              ? gt`Unavailable`
              : `${formatBytes(usedMemory)} / ${formatBytes(totalMemory)}`}
          </span>
        }
      />
    </div>
  );
}

function SlotCell(props: {
  readonly project: EnvironmentProject;
  readonly label: string;
  readonly holder: CheckoutHolder | null;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPick: () => void;
}) {
  const { holder } = props;
  const { title } = props.project;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-pressed={props.selected}
            disabled={props.disabled}
            onClick={props.onPick}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col items-center rounded-lg border px-1 py-1.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
              holder ? "hover:bg-foreground/8" : "bg-success/10 hover:bg-success/25",
              props.selected
                ? "border-primary ring-1 ring-primary ring-inset"
                : holder
                  ? "border-foreground/20 hover:border-foreground/40"
                  : "border-success/30 hover:border-success/70",
            )}
          />
        }
      >
        <span className="max-w-full truncate font-medium">{props.label}</span>
        <span className={holder ? "text-muted-foreground" : "text-success"}>
          {holder ? (
            <T context="checkout picker: an open thread uses this checkout">Taken</T>
          ) : (
            <T context="checkout picker: no open thread uses this checkout">Free</T>
          )}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{holder ? `${title}: ${holder.title}` : title}</TooltipPopup>
    </Tooltip>
  );
}

function MachineCard(props: {
  readonly environment: EnvironmentPresentation;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly labels: ReadonlyMap<EnvironmentProject, string>;
  readonly holders: ReadonlyMap<string, CheckoutHolder>;
  readonly activeProjectRef: ScopedProjectRef;
  readonly locked: boolean;
  readonly onPick: (project: EnvironmentProject) => void;
}) {
  const { environment, activeProjectRef } = props;
  const connected = environment.connection.phase === "connected";
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/60 p-2">
      <div className="flex min-w-0 items-center gap-1.5 px-1 text-muted-foreground text-xs">
        <EnvironmentMachineIcon
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          className="size-3 shrink-0"
        />
        <span className="truncate">{environment.label}</span>
      </div>
      {connected ? (
        <MachineLoad environmentId={environment.environmentId} />
      ) : (
        <span className="px-1 text-muted-foreground text-xs">
          <T>Offline</T>
        </span>
      )}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-1">
        {props.projects.map((project) => (
          <SlotCell
            key={project.id}
            project={project}
            label={props.labels.get(project) ?? project.title}
            holder={checkoutHolderOf(props.holders, project)}
            selected={
              project.environmentId === activeProjectRef.environmentId &&
              project.id === activeProjectRef.projectId
            }
            disabled={!connected || props.locked}
            onPick={() => props.onPick(project)}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * On a new thread, every machine's slots for the draft's repository: who holds each, and how busy
 * the machine's CPU and memory are. Renders nothing for a repository without slots. Picking a slot moves
 * the draft there; sending into a held one still asks.
 */
export function CheckoutSlotGrid(props: {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  /** The draft can't move to another machine or checkout now. */
  readonly locked: boolean;
  /** What the "Run on" picker offers; those moves go through its own handler. */
  readonly runTargets: ReadonlyArray<EnvironmentOption>;
  readonly onEnvironmentChange: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}) {
  const { draftId, activeProjectRef } = props;
  const roomy = useMediaQuery("(min-width: 640px) and (min-height: 44rem)");
  const projects = useProjects();
  const holders = useCheckoutHolders();
  const order = useClientSettings((settings) => settings.checkoutOrder);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const openProjectDraft = useNewThreadHandler();

  const active = projects.find(
    (project) =>
      project.environmentId === activeProjectRef?.environmentId &&
      project.id === activeProjectRef.projectId,
  );
  if (!roomy || !draftId || !activeProjectRef || !active?.repositoryIdentity) return null;
  const repository = repositoryGroupingKeyOf(active.repositoryIdentity);
  const checkouts = projects.filter(
    (project) =>
      project.archivedAt == null &&
      project.repositoryIdentity &&
      repositoryGroupingKeyOf(project.repositoryIdentity) === repository,
  );
  if (!checkouts.some((project) => isCheckoutSlot(projects, project))) return null;

  const shortLabels = shortCheckoutLabels(checkouts.map((project) => project.title));
  const labels = new Map(checkouts.map((project, index) => [project, shortLabels[index]!]));
  const environmentById = new Map(environments.map((entry) => [entry.environmentId, entry]));
  const byMachine = Map.groupBy(
    orderCheckouts(checkouts, {
      slots: true,
      order,
      primaryEnvironmentId,
      environmentLabel: (environmentId) => environmentById.get(environmentId)?.label ?? "",
    }),
    (project) => project.environmentId,
  );
  const pick = (project: EnvironmentProject) => {
    if (project === active) return;
    const runTarget = props.runTargets.some(
      (target) =>
        target.environmentId === project.environmentId &&
        target.checkouts?.some((checkout) => checkout.projectId === project.id),
    );
    if (runTarget) return props.onEnvironmentChange(project.environmentId, project.id);
    // A checkout the sidebar lists on its own.
    if (moveDraftToProject(draftId, project)) return;
    void openProjectDraft(scopeProjectRef(project.environmentId, project.id), {
      exactCheckout: true,
    });
  };
  return (
    <div className="mb-8 grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] items-start gap-2">
      {[...byMachine].map(([environmentId, machineProjects]) => {
        const environment = environmentById.get(environmentId);
        return environment ? (
          <MachineCard
            key={environmentId}
            environment={environment}
            projects={machineProjects}
            labels={labels}
            holders={holders}
            activeProjectRef={activeProjectRef}
            locked={props.locked}
            onPick={pick}
          />
        ) : null;
      })}
    </div>
  );
}
