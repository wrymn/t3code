import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PlusIcon, ScaleIcon } from "lucide-react";
import { Fragment, memo, useState } from "react";
import { T, useGT } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import {
  activeEnvironmentPickerValue,
  ADD_TO_MACHINE_LABEL_CLASS,
  environmentPickerRows,
  environmentPickerValue,
  parseEnvironmentPickerValue,
  type EnvironmentOption,
} from "./BranchToolbar.logic";
import { CheckoutHolderLabel } from "./CheckoutHolderLabel";
import { CheckoutMoveUpButton } from "./CheckoutMoveUpButton";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectPinButton } from "./ProjectPinButton";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "~/textDirection";

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  projectId?: ProjectId | null;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId, projectId?: ProjectId) => void;
  onAddToMachine?: (() => void) | undefined;
}

// Action values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const ENVIRONMENT_PREFIX = "env:";

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  projectId = null,
  availableEnvironments,
  onEnvironmentChange,
  onAddToMachine,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const composerFloatingLayerProps = useComposerMenuProps();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments,
    (env) => env.environmentId,
    // A moved checkout shows its new place at once.
    open && !availableEnvironments.some((env) => env.orderable),
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  const activeLabel =
    (activeEnvironment &&
      environmentPickerRows(activeEnvironment).find(
        (row) => row.projectId === null || row.projectId === projectId,
      )?.label) ??
    activeEnvironment?.label;
  const activeValue = `${ENVIRONMENT_PREFIX}${activeEnvironmentPickerValue(availableEnvironments, environmentId, projectId)}`;

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...orderedEnvironments.flatMap((env) =>
      environmentPickerRows(env).map((row) => ({
        value: `${ENVIRONMENT_PREFIX}${environmentPickerValue(env.environmentId, row.projectId)}`,
        label: row.label,
      })),
    ),
    ...(onAddToMachine ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }] : []),
  ];

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>
          <span dir={activeLabel ? textDirection(activeLabel) : undefined}>
            {activeLabel ?? gt`Run on`}
          </span>
        </ComposerContextLabel>
      </span>
    );
    return <SharedTooltipTrigger render={lockedRow} label={activeLabel ?? gt`Run on`} />;
  }

  const triggerLabel = autoEnvironmentLabel ?? activeEnvironment?.label;
  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={autoEnvironmentLabel ? AUTO_VALUE : activeValue}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.();
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith(ENVIRONMENT_PREFIX)) {
          const target = parseEnvironmentPickerValue(value.slice(ENVIRONMENT_PREFIX.length));
          onEnvironmentChange?.(target.environmentId, target.projectId ?? undefined);
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 max-w-full"
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {autoEnvironmentLabel ?? activeLabel ?? gt`Run on`}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {autoEnvironmentLabel ? (
          <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className="size-3 shrink-0"
          />
        )}
        <ComposerContextLabel>
          <span dir={triggerLabel ? textDirection(triggerLabel) : undefined}>
            <SelectValue />
          </span>
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => !env.orderable && setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </SelectItem>
          )}
          {orderedEnvironments.map((env, index) => {
            const showPinnedBreak = isPinnedSectionBoundary(
              orderedEnvironments,
              index,
              (candidate) => candidate.pinned === true,
            );
            return (
              <Fragment key={env.environmentId}>
                {showPinnedBreak ? <SelectSeparator /> : null}
                {environmentPickerRows(env).map((row) => (
                  <SelectItem
                    key={row.key}
                    value={`${ENVIRONMENT_PREFIX}${environmentPickerValue(env.environmentId, row.projectId)}`}
                    data-pin-item-id={env.environmentId}
                    disabled={
                      onEnvironmentChange === undefined && env.environmentId !== environmentId
                    }
                  >
                    <span className="flex w-full min-w-0 items-center gap-1.5">
                      <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
                      <span className="min-w-0 flex-1 truncate" dir={textDirection(row.label)}>
                        {row.label}
                      </span>
                      <CheckoutHolderLabel holder={row.holder} />
                      {row.orderProjectId !== null ? (
                        <CheckoutMoveUpButton
                          environments={orderedEnvironments}
                          environmentId={env.environmentId}
                          projectId={row.orderProjectId}
                          label={row.label}
                        />
                      ) : row.projectId === null ? (
                        <ProjectPinButton
                          name={env.label}
                          pinned={env.pinned === true}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                        />
                      ) : null}
                    </span>
                  </SelectItem>
                ))}
              </Fragment>
            );
          })}
          {onAddToMachine ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
