import type { CheckoutHolder } from "@t3tools/client-runtime/state/checkout-holders";
import { T } from "gt-react";

/** Who a checkout is lent to, or "Free". `undefined` means the picker cannot tell. */
export function CheckoutHolderLabel({ holder }: { holder: CheckoutHolder | null | undefined }) {
  if (holder === undefined) return null;
  if (holder === null) {
    return (
      <span className="shrink-0 text-success text-xs">
        <T context="checkout picker: no open thread uses this checkout">Free</T>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 max-w-[55%] shrink items-center gap-1 text-muted-foreground text-xs">
      {holder.working ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info" />
      ) : null}
      <span className="truncate">{holder.title}</span>
    </span>
  );
}
