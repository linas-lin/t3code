import { useGT } from "gt-react";
import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** ⓘ next to a title, for explanations that would otherwise sit under it as small print. */
export function PluginHint({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button size="icon-micro" variant="ghost-muted" aria-label={gt`More information`}>
            <InfoIcon className="size-3.5" aria-hidden />
          </Button>
        }
      />
      <TooltipPopup side="top" className="max-w-72">
        {children}
      </TooltipPopup>
    </Tooltip>
  );
}
