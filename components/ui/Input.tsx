import React, { useId } from "react";
import { cn } from "../../lib/utils";

type AccessibleNameProps =
  | { label: string; "aria-label"?: string; "aria-labelledby"?: string }
  | { label?: undefined; "aria-label": string; "aria-labelledby"?: string }
  | { label?: undefined; "aria-label"?: string; "aria-labelledby": string };

interface BaseInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    "aria-label" | "aria-labelledby"
  > {
  error?: string;
  helperText?: string;
  leftIcon?: React.ReactNode;
  labelClassName?: string;
  wrapperClassName?: string;
}

export type InputProps = BaseInputProps & AccessibleNameProps;

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  (
    {
      className,
      labelClassName,
      wrapperClassName,
      label,
      error,
      helperText,
      leftIcon,
      id,
      "aria-describedby": ariaDescribedBy,
      ...props
    },
    ref,
  ) => {
    const generatedId = useId();
    const inputId = id || generatedId;
    const errorId = `${inputId}-error`;
    const helperId = `${inputId}-helper`;
    const describedBy =
      [ariaDescribedBy, error ? errorId : undefined, helperText && !error ? helperId : undefined]
        .filter(Boolean)
        .join(" ") || undefined;

    return (
      <div className={cn("space-y-2 w-full group", wrapperClassName)}>
        {label && (
          <label
            htmlFor={inputId}
            className={cn(
              "block text-[10px] font-black text-slate-400 uppercase tracking-[0.2em] ml-4 group-focus-within:text-indigo-600 transition-colors",
              labelClassName,
            )}
          >
            {label}
          </label>
        )}
        <div className="relative">
          {leftIcon && (
            <div
              aria-hidden="true"
              className="absolute left-6 top-1/2 -translate-y-1/2 text-slate-400 group-focus-within:text-indigo-600 transition-colors pointer-events-none"
            >
              {leftIcon}
            </div>
          )}
          <input
            id={inputId}
            ref={ref}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            className={cn(
              "w-full bg-slate-50 border-[3px] border-slate-100 rounded-[1.5rem] px-6 py-5 font-bold text-slate-800 placeholder:text-slate-300 focus:outline-none focus:ring-4 focus:ring-indigo-100 focus:border-indigo-500 transition-all text-base",
              leftIcon && "pl-16",
              error &&
                "border-rose-200 focus:ring-rose-100 focus:border-rose-500",
              className,
            )}
            {...props}
          />
        </div>
        {error && (
          <p
            id={errorId}
            role="alert"
            className="text-[10px] font-black text-rose-500 ml-4 uppercase tracking-widest animate-in fade-in slide-in-from-top-1"
          >
            {error}
          </p>
        )}
        {helperText && !error && (
          <p
            id={helperId}
            className="text-[10px] font-black text-slate-400 ml-4 uppercase tracking-widest opacity-60"
          >
            {helperText}
          </p>
        )}
      </div>
    );
  },
);

Input.displayName = "Input";
