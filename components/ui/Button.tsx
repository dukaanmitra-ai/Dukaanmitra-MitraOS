import React from "react";
import { cn } from "../../lib/utils";
import { Loader2 } from "lucide-react";

interface BaseButtonProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    "aria-label" | "aria-labelledby"
  > {
  variant?: "primary" | "secondary" | "outline" | "ghost" | "danger";
  isLoading?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

type IconButtonProps = BaseButtonProps & {
  size: "icon";
} & (
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-label"?: string; "aria-labelledby": string }
);

type StandardButtonProps = BaseButtonProps & {
  size?: "sm" | "md" | "lg" | "xl";
  "aria-label"?: string;
  "aria-labelledby"?: string;
};

export type ButtonProps = IconButtonProps | StandardButtonProps;

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = "primary",
      size = "md",
      type = "button",
      isLoading,
      leftIcon,
      rightIcon,
      children,
      disabled,
      ...props
    },
    ref,
  ) => {
    const variants = {
      primary:
        "bg-indigo-600 text-white hover:bg-indigo-700 shadow-lg shadow-indigo-100",
      secondary:
        "bg-slate-900 text-white hover:bg-slate-800 shadow-lg shadow-slate-200",
      outline:
        "border-[3px] border-slate-500 text-slate-700 hover:bg-slate-50 hover:border-slate-700",
      ghost: "text-slate-600 hover:bg-slate-100",
      danger:
        "bg-rose-600 text-white hover:bg-rose-700 shadow-lg shadow-rose-100",
    };

    const sizes = {
      sm: "h-11 px-5 text-[10px] md:text-xs rounded-xl",
      md: "h-14 px-8 text-xs rounded-2xl",
      lg: "h-16 px-10 text-sm rounded-[1.5rem]",
      xl: "h-20 px-12 text-lg rounded-[2rem]",
      icon: "h-12 w-12 md:h-14 md:w-14 rounded-xl p-0",
    };

    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "inline-flex items-center justify-center gap-3 font-black uppercase tracking-[0.15em] italic transition-all active:scale-95 disabled:opacity-50 disabled:pointer-events-none select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-2",
          variants[variant],
          sizes[size],
          className,
        )}
        disabled={isLoading || disabled}
        aria-busy={isLoading}
        {...props}
      >
        {isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
        ) : (
          <>
            {leftIcon && (
              <span className="shrink-0" aria-hidden="true">
                {leftIcon}
              </span>
            )}
            {size === "icon" ? (
              <span
                className="inline-flex items-center justify-center"
                aria-hidden="true"
              >
                {children}
              </span>
            ) : (
              children
            )}
            {rightIcon && (
              <span className="shrink-0" aria-hidden="true">
                {rightIcon}
              </span>
            )}
          </>
        )}
      </button>
    );
  },
);

Button.displayName = "Button";
