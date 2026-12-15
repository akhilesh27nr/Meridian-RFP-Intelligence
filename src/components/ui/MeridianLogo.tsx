import React from 'react';

interface MeridianLogoProps {
  compact?: boolean;
  className?: string;
}

export const MeridianLogo: React.FC<MeridianLogoProps> = ({ compact = false, className = '' }) => (
  <div className={`inline-flex items-center gap-2.5 select-none ${className}`}>
    <svg
      width="26"
      height="26"
      viewBox="0 0 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="shrink-0"
      aria-hidden="true"
    >
      <rect width="28" height="28" rx="6" fill="#0F766E" />
      <path
        d="M6.5 19.5V8.5L14 15.25L21.5 8.5V19.5"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14 15.25V20.5"
        stroke="#99F6E4"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
    {!compact && (
      <div className="min-w-0 leading-none">
        <span className="block font-display text-[14px] font-semibold tracking-tight text-slate-900">
          Meridian
        </span>
        <span className="block text-[10px] font-medium uppercase tracking-[0.12em] text-slate-500 mt-0.5">
          RFP Intelligence
        </span>
      </div>
    )}
  </div>
);
