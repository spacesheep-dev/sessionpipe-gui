// SPDX-License-Identifier: Apache-2.0
// The app icon as Settings › About and the App icon picker show it: the mark on its ink
// tile ("default", matching web/public/brand/favicon.svg) or on the two-piece CNC
// machined silver chassis ("silver", matching apps/desktop/src-tauri/icons/src/app-icon-silver.svg).
// Its own module, so only the lazy Settings chunk carries it.
import { useId } from "react";

export type AppIconVariant = "default" | "silver";

export function AppIcon({ size = 64, variant = "default" }: { size?: number; variant?: AppIconVariant }) {
  const id = useId();
  if (variant === "silver") {
    const outer = `${id}-outer`;
    const inner = `${id}-inner`;
    const radial = `${id}-radial`;
    const groove = `${id}-groove`;
    const dot = `${id}-dot`;
    const dotShadow = `${id}-dotshadow`;
    return (
      <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <defs>
          <linearGradient id={outer} x1="0" y1="0" x2="0.92" y2="1">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="28%" stopColor="#DDE4EE" />
            <stop offset="54%" stopColor="#96A1B3" />
            <stop offset="80%" stopColor="#C8D1DF" />
            <stop offset="100%" stopColor="#F1F5FA" />
          </linearGradient>
          <linearGradient id={inner} x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stopColor="#ECF0F6" />
            <stop offset="38%" stopColor="#CCD4E1" />
            <stop offset="72%" stopColor="#ADB8C8" />
            <stop offset="100%" stopColor="#C6CFD9" />
          </linearGradient>
          <radialGradient id={radial} cx="32%" cy="20%" r="74%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.76" />
            <stop offset="46%" stopColor="#FFFFFF" stopOpacity="0.06" />
            <stop offset="100%" stopColor="#3A4354" stopOpacity="0.26" />
          </radialGradient>
          <linearGradient id={groove} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#586375" stopOpacity="0.6" />
            <stop offset="48%" stopColor="#8994A6" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.92" />
          </linearGradient>
          <radialGradient id={dotShadow} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#6B1E02" stopOpacity="0.4" />
            <stop offset="65%" stopColor="#6B1E02" stopOpacity="0.1" />
            <stop offset="100%" stopColor="#6B1E02" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={dot} cx="36%" cy="28%" r="72%">
            <stop offset="0%" stopColor="#FF925A" />
            <stop offset="44%" stopColor="#FF5A1F" />
            <stop offset="100%" stopColor="#CC3604" />
          </radialGradient>
        </defs>
        <rect width="64" height="64" rx="15" fill={`url(#${outer})`} />
        <rect x="2.75" y="2.75" width="58.5" height="58.5" rx="12.6" fill={`url(#${inner})`} />
        <rect x="2.75" y="2.75" width="58.5" height="58.5" rx="12.6" fill={`url(#${radial})`} />
        <rect
          x="2.75"
          y="2.75"
          width="58.5"
          height="58.5"
          rx="12.6"
          fill="none"
          stroke={`url(#${groove})`}
          strokeWidth="0.9"
        />
        <rect x="0.5" y="0.5" width="63" height="63" rx="14.5" fill="none" stroke="#FFFFFF" strokeOpacity="0.55" />
        <g transform="translate(9 9) scale(.71875)">
          <g fill="none" stroke="#505A6B" strokeLinecap="round" strokeWidth="7">
            <path d="M9 47C20 47 19 32 29 32M9 32H29M9 17C20 17 19 32 29 32" />
            <path d="M29 32H36" stroke="#131720" />
          </g>
          <circle cx="51" cy="33.4" r="9.6" fill={`url(#${dotShadow})`} />
          <circle cx="51" cy="32" r="7.5" fill={`url(#${dot})`} />
          <ellipse
            cx="48.8"
            cy="29.3"
            rx="2.6"
            ry="1.5"
            transform="rotate(-24 48.8 29.3)"
            fill="#FFFFFF"
            fillOpacity="0.52"
          />
        </g>
      </svg>
    );
  }
  return (
    <svg className="app-icon" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="#141414" />
      <rect x="0.5" y="0.5" width="63" height="63" rx="14.5" fill="none" stroke="var(--brand-edge)" />
      <g transform="translate(9 9) scale(.71875)">
        <g fill="none" stroke="#454545" strokeLinecap="round" strokeWidth="7">
          <path d="M9 47C20 47 19 32 29 32M9 32H29M9 17C20 17 19 32 29 32" />
          <path d="M29 32H36" stroke="#dadada" />
        </g>
        <circle cx="51" cy="32" r="7.5" fill="#ff5a1f" />
      </g>
    </svg>
  );
}
