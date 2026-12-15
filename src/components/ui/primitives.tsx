import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Info,
  Loader2,
  Search,
  X,
} from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle';
export type ButtonSize = 'xs' | 'sm' | 'md';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  iconLeft?: React.ReactNode;
  iconRight?: React.ReactNode;
}

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'bg-[#0f766e] text-white border border-[#0f766e] hover:bg-[#115e59] hover:border-[#115e59] active:bg-[#134e4a] shadow-[0_1px_2px_rgba(15,23,42,0.08)]',
  secondary:
    'bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 hover:border-slate-400 hover:text-slate-900 shadow-[0_1px_1px_rgba(15,23,42,0.04)]',
  subtle:
    'bg-slate-100 text-slate-700 border border-transparent hover:bg-slate-200/80 hover:text-slate-900',
  ghost:
    'bg-transparent text-slate-600 border border-transparent hover:bg-slate-100 hover:text-slate-900',
  danger:
    'bg-red-700 text-white border border-red-700 hover:bg-red-800 hover:border-red-800 shadow-[0_1px_2px_rgba(15,23,42,0.08)]',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: 'h-7 px-2.5 text-xs gap-1.5 rounded-md',
  sm: 'h-8 px-3 text-xs gap-1.5 rounded-md',
  md: 'h-9 px-3.5 text-[13px] gap-2 rounded-md',
};

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'sm',
  loading = false,
  iconLeft,
  iconRight,
  disabled,
  className = '',
  children,
  type = 'button',
  ...rest
}) => (
  <button
    type={type}
    disabled={disabled || loading}
    className={`inline-flex items-center justify-center font-medium transition-colors duration-150 whitespace-nowrap shrink-0 disabled:opacity-45 disabled:pointer-events-none cursor-pointer ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
    {...rest}
  >
    {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" /> : iconLeft}
    {children}
    {!loading && iconRight}
  </button>
);

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: 'xs' | 'sm' | 'md';
}

export const IconButton: React.FC<IconButtonProps> = ({
  label,
  size = 'sm',
  className = '',
  children,
  type = 'button',
  ...rest
}) => {
  const dims = size === 'xs' ? 'w-7 h-7' : size === 'md' ? 'w-9 h-9' : 'w-8 h-8';
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors duration-150 shrink-0 disabled:opacity-45 cursor-pointer ${dims} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
};

export type StatusTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral' | 'accent';

const TONE_MAP: Record<StatusTone, { dot: string; text: string }> = {
  success: { dot: 'bg-emerald-600', text: 'text-emerald-700' },
  info: { dot: 'bg-blue-600', text: 'text-blue-700' },
  warning: { dot: 'bg-amber-600', text: 'text-amber-700' },
  danger: { dot: 'bg-red-600', text: 'text-red-700' },
  accent: { dot: 'bg-[#0f766e]', text: 'text-[#0f766e]' },
  neutral: { dot: 'bg-slate-400', text: 'text-slate-600' },
};

export interface StatusIndicatorProps {
  label: string;
  tone?: StatusTone;
  icon?: 'dot' | 'check' | 'warn' | 'error' | 'clock' | 'info' | 'none';
  className?: string;
}

/**
 * Quiet enterprise status indicator: crisp text + semantic dot/icon,
 * avoiding heavy boxed pill clutter in dense tables and headers.
 */
export const StatusIndicator: React.FC<StatusIndicatorProps> = ({
  label,
  tone = 'neutral',
  icon = 'dot',
  className = '',
}) => {
  const colors = TONE_MAP[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${colors.text} ${className}`}
    >
      {icon === 'dot' && (
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${colors.dot}`} aria-hidden="true" />
      )}
      {icon === 'check' && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      {icon === 'warn' && <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      {icon === 'error' && <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      {icon === 'clock' && <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      {icon === 'info' && <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
      <span>{label}</span>
    </span>
  );
};

export interface ProgressBarProps {
  value: number;
  max?: number;
  tone?: 'accent' | 'success' | 'warning' | 'danger';
  size?: 'xs' | 'sm';
  showLabel?: boolean;
  className?: string;
}

export const ProgressBar: React.FC<ProgressBarProps> = ({
  value,
  max = 100,
  tone = 'accent',
  size = 'xs',
  showLabel = false,
  className = '',
}) => {
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : 0;
  const fill =
    tone === 'success'
      ? 'bg-emerald-600'
      : tone === 'warning'
        ? 'bg-amber-500'
        : tone === 'danger'
          ? 'bg-red-600'
          : 'bg-[#0f766e]';

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <div
        className={`flex-1 bg-slate-200/80 rounded-full overflow-hidden ${size === 'sm' ? 'h-2' : 'h-1.5'}`}
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full rounded-full transition-all duration-300 ${fill}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {showLabel && (
        <span className="text-[11px] font-mono tabular-nums text-slate-600 w-8 text-right shrink-0">
          {pct}%
        </span>
      )}
    </div>
  );
};

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  className?: string;
  inputClassName?: string;
  shortcut?: string;
}

export const SearchInput: React.FC<SearchInputProps> = ({
  value,
  onChange,
  placeholder = 'Search...',
  ariaLabel = 'Search',
  id,
  className = '',
  inputClassName = '',
  shortcut,
}) => (
  <div className={`relative flex items-center ${className}`}>
    <Search
      className="w-3.5 h-3.5 text-slate-400 absolute left-3 pointer-events-none"
      aria-hidden="true"
    />
    <input
      id={id}
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className={`w-full h-8 pl-8 pr-8 text-xs text-slate-900 placeholder:text-slate-400 bg-white border border-slate-300 rounded-md focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] transition-colors ${inputClassName}`}
    />
    {value ? (
      <button
        type="button"
        onClick={() => onChange('')}
        aria-label="Clear search"
        className="absolute right-2 p-0.5 text-slate-400 hover:text-slate-700 rounded"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    ) : shortcut ? (
      <kbd className="absolute right-2.5 text-[10px] font-mono text-slate-400 pointer-events-none">
        {shortcut}
      </kbd>
    ) : null}
  </div>
);

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectFieldProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  ariaLabel: string;
  id?: string;
  className?: string;
  size?: 'xs' | 'sm' | 'md';
  disabled?: boolean;
}

export const SelectField: React.FC<SelectFieldProps> = ({
  value,
  onChange,
  options,
  ariaLabel,
  id,
  className = '',
  size = 'sm',
  disabled = false,
}) => {
  const height = size === 'xs' ? 'h-7 text-xs' : size === 'md' ? 'h-9 text-[13px]' : 'h-8 text-xs';
  return (
    <div className={`relative inline-flex items-center ${className}`}>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label={ariaLabel}
        className={`w-full appearance-none pl-2.5 pr-7 font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:border-slate-400 focus:border-[#0f766e] focus:ring-1 focus:ring-[#0f766e] transition-colors disabled:opacity-50 cursor-pointer ${height}`}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
      <ChevronDown
        className="w-3.5 h-3.5 text-slate-400 absolute right-2 pointer-events-none"
        aria-hidden="true"
      />
    </div>
  );
};

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: SegmentedOption<T>[];
  ariaLabel?: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  className = '',
}: SegmentedControlProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`inline-flex items-center bg-slate-100 p-0.5 rounded-md border border-slate-200/80 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={`inline-flex items-center gap-1.5 px-2.5 h-7 text-xs font-medium rounded-[5px] transition-all whitespace-nowrap shrink-0 cursor-pointer ${
              active
                ? 'bg-white text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <span>{opt.label}</span>
            {typeof opt.count === 'number' && (
              <span
                className={`text-[11px] font-mono tabular-nums ${
                  active ? 'text-[#0f766e]' : 'text-slate-400'
                }`}
              >
                {opt.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface PageHeaderProps {
  title: string;
  meta?: string[];
  actions?: React.ReactNode;
  className?: string;
}

export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  meta,
  actions,
  className = '',
}) => (
  <div className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${className}`}>
    <div className="min-w-0">
      <h1 className="text-[20px] font-semibold text-slate-900 tracking-tight leading-snug">
        {title}
      </h1>
      {meta && meta.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-xs text-slate-500">
          {meta.map((item, idx) => (
            <React.Fragment key={`${item}-${idx}`}>
              {idx > 0 && (
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
              )}
              <span className="tabular-nums">{item}</span>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
    {actions && <div className="flex items-center gap-2 shrink-0 flex-wrap">{actions}</div>}
  </div>
);

export interface EmptyStateProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
  secondaryAction?: React.ReactNode;
  compact?: boolean;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon,
  title,
  description,
  action,
  secondaryAction,
  compact = false,
}) => (
  <div
    className={`flex flex-col items-center justify-center text-center bg-white border border-slate-200/90 rounded-lg ${
      compact ? 'px-5 py-8' : 'px-6 py-12'
    }`}
  >
    <div className="w-10 h-10 rounded-lg bg-slate-100 border border-slate-200/80 flex items-center justify-center text-slate-500 mb-3">
      {icon}
    </div>
    <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
    <p className="text-xs text-slate-500 max-w-md mt-1 leading-relaxed">{description}</p>
    {(action || secondaryAction) && (
      <div className="flex items-center justify-center gap-2 mt-4 flex-wrap">
        {action}
        {secondaryAction}
      </div>
    )}
  </div>
);

export const TableSkeleton: React.FC<{ rows?: number; cols?: number }> = ({
  rows = 5,
  cols = 5,
}) => (
  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
    <div className="h-9 bg-slate-50 border-b border-slate-200 px-4 flex items-center gap-4">
      {Array.from({ length: cols }).map((_, idx) => (
        <div key={idx} className="h-2.5 bg-slate-200 rounded w-20" />
      ))}
    </div>
    <div className="divide-y divide-slate-100">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="h-12 px-4 flex items-center gap-4">
          {Array.from({ length: cols }).map((_, c) => (
            <div
              key={c}
              className={`h-2.5 bg-slate-100 rounded ${c === 1 ? 'flex-1 max-w-xs' : 'w-20'}`}
            />
          ))}
        </div>
      ))}
    </div>
  </div>
);

export interface PaginationBarProps {
  page: number;
  pageSize: number;
  totalItems: number;
  onPageChange: (nextPage: number) => void;
  itemLabel?: string;
}

export const PaginationBar: React.FC<PaginationBarProps> = ({
  page,
  pageSize,
  totalItems,
  onPageChange,
  itemLabel = 'items',
}) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const start = totalItems === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(totalItems, page * pageSize);

  return (
    <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50/70 border-t border-slate-200 text-xs text-slate-600">
      <span className="tabular-nums">
        {totalItems === 0
          ? `0 ${itemLabel}`
          : `${start}–${end} of ${totalItems} ${itemLabel}`}
      </span>
      <div className="flex items-center gap-1.5">
        <span className="text-[11px] font-mono tabular-nums text-slate-500 mr-1">
          Page {page} / {totalPages}
        </span>
        <button
          type="button"
          onClick={() => onPageChange(Math.max(1, page - 1))}
          disabled={page <= 1}
          aria-label="Previous page"
          className="w-7 h-7 inline-flex items-center justify-center rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          disabled={page >= totalPages}
          aria-label="Next page"
          className="w-7 h-7 inline-flex items-center justify-center rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
