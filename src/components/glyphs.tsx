import type { ReactNode } from 'react'
// Solid two-tone icons. Each keeps one loose disc, the particle from the logo.
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg className="glyph" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {children}
    </svg>
  )
}
export const HomeGlyph = () => (
  <Glyph>
    <path
      fillRule="evenodd"
      d="M10.1 2.9a3 3 0 0 1 3.8 0l6 4.9A3 3 0 0 1 21 10.1V18a3.5 3.5 0 0 1-3.5 3.5h-11A3.5 3.5 0 0 1 3 18v-7.9a3 3 0 0 1 1.1-2.3zM12 11a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8z"
    />
  </Glyph>
)
export const TransfersGlyph = () => (
  <Glyph>
    <circle cx="7" cy="5.2" r="3.7" />
    <rect x="5" y="10.5" width="4" height="11" rx="2" opacity=".55" />
    <rect x="15" y="2.5" width="4" height="11" rx="2" opacity=".55" />
    <circle cx="17" cy="18.8" r="3.7" />
  </Glyph>
)
export const AppsGlyph = () => (
  <Glyph>
    <rect x="2.5" y="2.5" width="8.5" height="8.5" rx="3" opacity=".55" />
    <rect x="2.5" y="13" width="8.5" height="8.5" rx="3" />
    <rect x="13" y="13" width="8.5" height="8.5" rx="3" opacity=".55" />
    <circle cx="17.25" cy="6.75" r="4.5" />
  </Glyph>
)
export const SettingsGlyph = () => (
  <Glyph>
    <rect x="2" y="5.25" width="20" height="3.5" rx="1.75" opacity=".55" />
    <rect x="2" y="15.25" width="20" height="3.5" rx="1.75" opacity=".55" />
    <circle cx="16" cy="7" r="4.2" />
    <circle cx="8" cy="17" r="4.2" />
  </Glyph>
)
export const DriveGlyph = () => (
  <Glyph>
    <path
      fillRule="evenodd"
      d="M6.6 20A5.1 5.1 0 0 1 5.7 9.9 6.8 6.8 0 0 1 18.7 10.5 4.8 4.8 0 0 1 18 20zM12 10.7a3.1 3.1 0 1 0 0 6.2 3.1 3.1 0 0 0 0-6.2z"
    />
  </Glyph>
)
export const ServiceGlyph = () => (
  <Glyph>
    <path
      fillRule="evenodd"
      d="M10.5 2a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zm0 4.9a3.6 3.6 0 1 0 0 7.2 3.6 3.6 0 0 0 0-7.2z"
    />
    <circle cx="19" cy="19" r="3.5" />
  </Glyph>
)
