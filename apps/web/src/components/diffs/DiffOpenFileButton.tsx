import { useGT } from "gt-react";
import { SquareArrowOutUpRightIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function DiffOpenFileButton({
  filePath,
  onOpenFile,
}: {
  filePath: string;
  onOpenFile: (path: string) => void;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Open ${{ filePath }} in a tab`}
            onClick={(event) => {
              event.stopPropagation();
              onOpenFile(filePath);
            }}
          />
        }
      >
        <SquareArrowOutUpRightIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup>{gt`Open file in a tab`}</TooltipPopup>
    </Tooltip>
  );
}
