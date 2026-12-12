import React from "react";
import { cn } from "../../lib/utils";

interface DisclosureButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  expanded: boolean;
  controlsId: string;
}

export const DisclosureButton: React.FC<DisclosureButtonProps> = ({
  expanded,
  controlsId,
  className,
  children,
  ...props
}) => {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controlsId}
      className={cn(
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
};

export default DisclosureButton;
