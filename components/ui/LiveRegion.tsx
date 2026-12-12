import React from "react";
import { cn } from "../../lib/utils";

export type LiveRegionRole = "status" | "alert" | "log";
export type LiveRegionPoliteness = "polite" | "assertive" | "off";

export interface LiveRegionProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "role"> {
  role?: LiveRegionRole;
  politeness?: LiveRegionPoliteness;
  atomic?: boolean;
  relevant?: React.AriaAttributes["aria-relevant"];
  visuallyHidden?: boolean;
}

/**
 * Persistent ARIA live region primitive (WCAG 2.2 SC 4.1.3 / ARIA19, ARIA22, ARIA23).
 *
 * Always stays mounted in the DOM so assistive technologies (NVDA, JAWS, VoiceOver)
 * reliably announce dynamically inserted or updated children without moving focus.
 */
export const LiveRegion = React.forwardRef<HTMLDivElement, LiveRegionProps>(
  (
    {
      role = "status",
      politeness,
      atomic,
      relevant,
      visuallyHidden = false,
      className,
      children,
      ...props
    },
    ref,
  ) => {
    const resolvedPoliteness: LiveRegionPoliteness =
      politeness ?? (role === "alert" ? "assertive" : "polite");

    const resolvedAtomic =
      atomic !== undefined ? atomic : role === "log" ? false : true;

    const resolvedRelevant =
      relevant ?? (role === "log" ? "additions text" : undefined);

    return (
      <div
        ref={ref}
        role={role}
        aria-live={resolvedPoliteness}
        aria-atomic={resolvedAtomic}
        aria-relevant={resolvedRelevant}
        className={cn(visuallyHidden && "sr-only", className)}
        {...props}
      >
        {children}
      </div>
    );
  },
);

LiveRegion.displayName = "LiveRegion";
