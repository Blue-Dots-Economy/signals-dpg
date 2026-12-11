import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Globe } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

/**
 * Marks a record copied from another exchange (R1.5): a globe icon in the card
 * header, with "from <exchange>" on hover, keyboard focus or tap. The text is
 * also the button's accessible name. A tap toggles the tooltip, since touch
 * screens have no hover. Clicks stay on the badge, so they never open or
 * select the card.
 *
 * Carries its own provider: the map popup can render outside the page's
 * TooltipProvider.
 */
export function ExchangeOriginBadge({ exchange }: Readonly<{ exchange: string }>) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  // Whether the tooltip was open when this press began: the tooltip closes
  // itself on pointer-down, so the click must not read the already-closed state.
  const openAtPress = React.useRef<boolean | null>(null);
  const label = t('cards.from_exchange', 'from {{name}}', { name: exchange });

  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="exchange-origin"
            aria-label={label}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            onPointerDown={() => {
              openAtPress.current = open;
            }}
            onClick={(event) => {
              event.stopPropagation();
              const wasOpen = openAtPress.current ?? open;
              openAtPress.current = null;
              setOpen(!wasOpen);
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <Globe className="h-4 w-4" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
