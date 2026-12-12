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
              "block text-[10px] font-black text-slate-600 uppercase tracking-[0.2em] ml-4 group-focus-within:text-indigo-600 transition-colors",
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
              className={cn(
                "absolute left-6 top-1/2 -translate-y-1/2 text-slate-600 group-focus-within:text-indigo-600 transition-colors pointer-events-none",
                error && "text-rose-700 group-focus-within:text-rose-700",
              )}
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
              "w-full bg-slate-50 border-[3px] border-slate-500 rounded-[1.5rem] px-6 py-5 font-bold text-slate-800 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-600 focus:ring-offset-1 focus:border-indigo-600 transition-all text-base",
              leftIcon && "pl-16",
              error &&
                "border-rose-700 focus:ring-rose-700 focus:border-rose-700",
              className,
            )}
            {...props}
          />
        </div>
        {error && (
          <p
            id={errorId}
            role="alert"
            className="text-[10px] font-black text-rose-700 ml-4 uppercase tracking-widest animate-in fade-in slide-in-from-top-1"
          >
            {error}
          </p>
        )}
        {helperText && !error && (
          <p
            id={helperId}
            className="text-[10px] font-black text-slate-600 ml-4 uppercase tracking-widest"
          >
            {helperText}
          </p>
        )}
      </div>
    );
  },
);

Input.displayName = "Input";
