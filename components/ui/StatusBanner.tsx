import React from "react";
import { cn } from "../../lib/utils";
import { LiveRegion, type LiveRegionPoliteness } from "./LiveRegion";

export type StatusBannerVariant = "error" | "warning" | "success" | "info";

export interface StatusBannerProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "role"> {
  variant?: StatusBannerVariant;
  /**
   * Override the default ARIA role.
   * Defaults to "alert" for "error", and "status" for "warning", "success", and "info".
   */
  role?: "alert" | "status";
  /**
   * Override the default aria-live politeness level.
   * Defaults to "assertive" when role is "alert", and "polite" when role is "status".
   */
  politeness?: LiveRegionPoliteness;
  /**
   * Defaults to true per ARIA19 / ARIA22 so screen readers announce the full status message.
   */
  atomic?: boolean;
  /**
   * Optional decorative icon rendered alongside the banner message.
   */
  icon?: React.ReactNode;
  /**
   * When true, omits default variant styling so callers can supply custom classes.
   */
  unstyled?: boolean;
}

const VARIANT_CLASSES: Record<StatusBannerVariant, string> = {
  error:
    "flex gap-3 bg-rose-50 border-2 border-rose-200 p-4 rounded-2xl text-rose-700 text-xs font-bold leading-relaxed",
  warning:
    "flex gap-3 bg-amber-50 border-2 border-amber-200 p-4 rounded-2xl text-amber-800 text-xs font-bold leading-relaxed",
  success:
    "flex gap-3 bg-emerald-50 border-2 border-emerald-200 p-4 rounded-2xl text-emerald-700 text-xs font-bold items-center",
  info:
    "flex gap-3 bg-indigo-50 border-2 border-indigo-200 p-4 rounded-2xl text-indigo-700 text-xs font-bold leading-relaxed",
};

/**
 * Reusable accessible status banner built on a persistent LiveRegion.
 *
 * Keeps its live region mounted even when children are empty so dynamic errors,
 * warnings, and confirmations are reliably announced without shifting focus.
 */
export const StatusBanner = React.forwardRef<HTMLDivElement, StatusBannerProps>(
  (
    {
      variant = "info",
      role,
      politeness,
      atomic = true,
      icon,
      unstyled = false,
      className,
      children,
      ...props
    },
    ref,
  ) => {
    const resolvedRole: "alert" | "status" =
      role ?? (variant === "error" ? "alert" : "status");

    const resolvedPoliteness: LiveRegionPoliteness =
      politeness ?? (resolvedRole === "alert" ? "assertive" : "polite");

    const hasContent =
      children !== null &&
      children !== undefined &&
      children !== false &&
      children !== "";

    return (
      <LiveRegion
        ref={ref}
        role={resolvedRole}
        politeness={resolvedPoliteness}
        atomic={atomic}
        className={
          hasContent
            ? cn(!unstyled && VARIANT_CLASSES[variant], className)
            : "m-0"
        }
        {...props}
      >
        {hasContent ? (
          <>
            {icon}
            {children}
          </>
        ) : null}
      </LiveRegion>
    );
  },
);

StatusBanner.displayName = "StatusBanner";
