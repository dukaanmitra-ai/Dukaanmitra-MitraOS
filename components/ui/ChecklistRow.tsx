import React from "react";
import { cn } from "../../lib/utils";

interface ChecklistRowProps {
  id: string;
  checked: boolean;
  label: string;
  onChange: () => void;
  className?: string;
}

export const ChecklistRow: React.FC<ChecklistRowProps> = ({
  id,
  checked,
  label,
  onChange,
  className,
}) => {
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex items-start gap-3 p-4 bg-white rounded-xl border border-slate-200/60 cursor-pointer hover:border-slate-300 transition-all focus-within:ring-2 focus-within:ring-indigo-500/40",
        className,
      )}
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={onChange}
        className="mt-1 rounded border-slate-300 text-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1"
      />
      <span
        className={cn(
          "text-xs font-bold text-slate-700",
          checked && "line-through text-slate-400",
        )}
      >
        {label}
      </span>
    </label>
  );
};

export default ChecklistRow;
