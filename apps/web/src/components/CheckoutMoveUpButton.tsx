import { checkoutOrderKey, moveCheckoutUp } from "@t3tools/client-runtime/state/checkout-holders";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ArrowUpIcon } from "lucide-react";

import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { Button } from "./ui/button";

/** Moves a checkout up the order new threads try them in. The first row has nowhere to go. */
export function CheckoutMoveUpButton(props: {
  readonly environments: readonly EnvironmentOption[];
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
}) {
  const gt = useGT();
  const machines = props.environments.map((env) =>
    (env.checkouts ?? []).map((checkout) =>
      checkoutOrderKey({ environmentId: env.environmentId, id: checkout.projectId }),
    ),
  );
  const key = checkoutOrderKey({ environmentId: props.environmentId, id: props.projectId });
  const first = machines[0]?.[0] === key;
  return (
    <span className="flex opacity-0 in-data-highlighted:opacity-100 pointer-coarse:opacity-100">
      <Button
        size="icon-xs"
        variant="ghost-muted"
        tabIndex={-1}
        aria-hidden="true"
        disabled={first}
        title={gt`Try ${{ name: props.label }} earlier for new threads`}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerUp={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.preventDefault()}
        // Base UI select items commit on mouseup once the popup has been open briefly.
        onMouseUp={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const moved = moveCheckoutUp(machines, key);
          // Other repositories keep their order.
          const others = getClientSettings().checkoutOrder.filter(
            (entry) => !moved.includes(entry),
          );
          void updateClientSettings({ checkoutOrder: [...moved, ...others] });
        }}
      >
        <ArrowUpIcon className="size-3.5" />
      </Button>
    </span>
  );
}
