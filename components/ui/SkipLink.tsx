import React from "react";
import { cn } from "../../lib/utils";

interface SkipLinkProps {
  href?: string;
  label?: string;
  className?: string;
}

export const SkipLink: React.FC<SkipLinkProps> = ({
  href = "#main-content",
  label = "Skip to main content",
  className,
}) => {
  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const targetId = href.startsWith("#") ? href.slice(1) : href;
    const target = document.getElementById(targetId);
    if (target) {
      event.preventDefault();
      target.focus();
      target.scrollIntoView({ behavior: "auto", block: "start" });
    }
  };

  return (
    <a
      href={href}
      onClick={handleClick}
      className={cn(
        "sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[300]",
        "focus:inline-flex focus:items-center focus:px-4 focus:py-2 focus:rounded-lg",
        "focus:bg-indigo-600 focus:text-white focus:text-sm focus:font-bold focus:shadow-lg",
        "focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-slate-900",
        className,
      )}
    >
      {label}
    </a>
  );
};

export default SkipLink;
