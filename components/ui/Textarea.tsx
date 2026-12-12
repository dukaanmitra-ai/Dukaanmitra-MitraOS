import React, { useId } from "react";
import { cn } from "../../lib/utils";

type AccessibleNameProps =
  | { label: string; "aria-label"?: string; "aria-labelledby"?: string }
  | { label?: undefined; "aria-label": string; "aria-labelledby"?: string }
  | { label?: undefined; "aria-label"?: string; "aria-labelledby": string };

interface BaseTextareaProps
  extends Omit<
    React.TextareaHTMLAttributes<HTMLTextAreaElement>,
    "aria-label" | "aria-labelledby"
  > {
  error?: string;
  helperText?: string;
  labelClassName?: string;
  wrapperClassName?: string;
}

export type TextareaProps = BaseTextareaProps & AccessibleNameProps;

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  (
    {
      className,
      labelClassName,
      wrapperClassName,
      label,
      error,
      helperText,
      id,
      "aria-describedby": ariaDescribedBy,
      ...props
    },
    ref,
  ) => {
    const generatedId = useId();
    const textareaId = id || generatedId;
    const errorId = `${textareaId}-error`;
    const helperId = `${textareaId}-helper`;
    const describedBy =
      [ariaDescribedBy, error ? errorId : undefined, helperText && !error ? helperId : undefined]
        .filter(Boolean)
        .join(" ") || undefined;

    return (
      <div className={cn("space-y-2 w-full group", wrapperClassName)}>
        {label && (
          <label
            htmlFor={textareaId}
            className={cn(
              "block text-[10px] font-black text-slate-400 uppercase tracking-[0.2em] ml-2 group-focus-within:text-indigo-600 transition-colors",
              labelClassName,
            )}
          >
            {label}
          </label>
        )}
        <textarea
          id={textareaId}
          ref={ref}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cn(
            "w-full bg-slate-50 border-2 border-slate-100 rounded-3xl p-6 font-medium text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition-all",
            error && "border-rose-200 focus:ring-rose-100 focus:border-rose-500",
            className,
          )}
          {...props}
        />
        {error && (
          <p
            id={errorId}
            role="alert"
            className="text-[10px] font-black text-rose-500 ml-2 uppercase tracking-widest animate-in fade-in slide-in-from-top-1"
          >
            {error}
          </p>
        )}
        {helperText && !error && (
          <p
            id={helperId}
            className="text-[10px] font-black text-slate-400 ml-2 uppercase tracking-widest opacity-60"
          >
            {helperText}
          </p>
        )}
      </div>
    );
  },
);

Textarea.displayName = "Textarea";
