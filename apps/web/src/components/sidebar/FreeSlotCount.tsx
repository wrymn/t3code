import { countFreeSlots } from "@t3tools/client-runtime/state/checkout-holders";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useCheckoutHolders, useProjects } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Free checkout slots beside "New thread". Nothing without slots. */
export function FreeSlotCount() {
  const gt = useGT();
  const projects = useProjects();
  const holders = useCheckoutHolders();
  const connected = useConnectedEnvironmentIds();
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const { free, total } = countFreeSlots(projects, holders, {
    connected: new Set(connected),
    groupKey: (project) => deriveLogicalProjectKeyFromSettings(project, grouping),
  });
  if (total === 0) return null;
  const label = gt`${{ free }} of ${{ total }} slots free`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "px-1 text-xs font-medium tabular-nums",
            free > 0 ? "text-success" : "text-warning",
          )}
        />
      }
      label={label}
    >
      {free}/{total}
    </SharedTooltipTrigger>
  );
}
