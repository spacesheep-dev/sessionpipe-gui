// SPDX-License-Identifier: Apache-2.0
// The skins every install has. Two are listed: sessionpipe, the default, in both schemes
// (the brand's ink, graphite and paper neutrals, its orange for needs you, a crimson for
// errors, nothing else coloured; the same values as tokens.css), and Paper (warm paper and
// ink, light only). Plain is the scheme's own tokens from tokens.css and sets nothing: the
// internal base, never listed in the appearance UI. Working, stale, idle and done are
// neutral tiers in every skin (tokens.css), so none sets them. A device on a built-in no
// longer listed (Spacesheep, the default before the brand) gets the default, silently
// (lib/theme.ts). docs/brand.md has the palette and why each value is what it is.
import type { InstalledSkin, SkinTokens } from "./skin-api.js";

/** The skin a device with no stored choice gets. */
export const DEFAULT_SKIN_ID = "machined";
/** The skin that sets no tokens: the scheme's own. Not listed in the appearance UI. */
export const PLAIN_SKIN_ID = "plain";

const builtin = (s: Omit<InstalledSkin, "source" | "version">): InstalledSkin => ({
  ...s,
  version: "",
  source: "builtin",
});

/** sessionpipe, light: white ground, cool control wells, ink text, blued-steel controls. */
const LIGHT: SkinTokens = {
  "--bg": "#ffffff",
  "--bg-2": "#ffffff",
  "--bg-3": "#f2f4f7",
  "--bg-4": "#e7ebf0",
  "--line": "#e4e4e1",
  "--line-2": "#dcdcd8",
  "--fg": "#141414",
  "--fg-2": "#454545",
  "--fg-3": "#5c5c5a",
  "--fg-4": "#858581",
  "--needs": "#ff5a1f",
  "--needs-fg": "#c13b01",
  "--needs-bg": "#fff4ec",
  "--needs-line": "#ffc5b1",
  "--needs-ink": "#141414",
  "--tint": "#406aa2",
  "--tint-fg": "#406aa2",
  "--work-fg": "#366fa8",
  "--stale": "#9e6700",
  "--stale-bg": "#efc971",
  "--ok": "oklch(0.6 0.12 155)",
  "--err": "#ad215f",
  "--err-soft": "#de7a9e",
  "--err-bg": "#ffe8ee",
  "--focus": "#141414",
  "--mark": "#b7b7b3",
  "--mark-fg": "#141414",
  "--shadow": "none",
};

/** sessionpipe, dark: neutral work ground, Hunt-compensated cool chrome, blued-steel controls. */
const DARK: SkinTokens = {
  "--bg": "#141414",
  "--bg-2": "#191c22",
  "--bg-3": "#20242c",
  "--bg-4": "#292e38",
  "--line": "#2a2a2a",
  "--line-2": "#3a3a39",
  "--fg": "#ece9e4",
  "--fg-2": "#c4c4c0",
  "--fg-3": "#9a9a96",
  "--fg-4": "#777672",
  "--needs": "#ff5a1f",
  "--needs-fg": "#ff5a1f",
  "--needs-bg": "#251b15",
  "--needs-line": "#662d18",
  "--needs-ink": "#141414",
  "--tint": "#5d88c2",
  "--tint-fg": "#96baeb",
  "--work-fg": "#6caee0",
  "--stale": "#efcc83",
  "--stale-bg": "#513c01",
  "--ok": "#81eadd",
  "--err": "#ee79a1",
  "--err-soft": "#a54069",
  "--err-bg": "#301820",
  "--focus": "#ece9e4",
  "--mark": "#4a4b4d",
  "--mark-fg": "#ece9e4",
  "--shadow": "none",
};

/** Machined, light (Satin Silver): derived directly from the CNC Machined Silver app icon. */
const MACHINED_LIGHT: SkinTokens = {
  "--bg": "#f8fafc",
  "--bg-2": "#ffffff",
  "--bg-3": "#e8eef5",
  "--bg-4": "#dce4ef",
  "--line": "#cad3e0",
  "--line-2": "#aeb8c8",
  "--fg": "#131720",
  "--fg-2": "#363e4d",
  "--fg-3": "#505a6b",
  "--fg-4": "#687386",
  "--needs": "#eb490f",
  "--needs-fg": "#b83600",
  "--needs-bg": "#faeee6",
  "--needs-line": "#f0b499",
  "--needs-ink": "#131720",
  "--tint": "#355e9b",
  "--tint-fg": "#2c528c",
  "--work-fg": "#2f6ea8",
  "--stale": "#9e6700",
  "--stale-bg": "#edd080",
  "--ok": "#1e7a5c",
  "--err": "#a81c5a",
  "--err-soft": "#d46e95",
  "--err-bg": "#f7e2ea",
  "--focus": "#131720",
  "--mark": "#a6b0bf",
  "--mark-fg": "#131720",
  "--shadow": "none",
};

/** Machined, dark (Anodized Gunmetal): bead-blasted space-black titanium, backlit jewel LED. */
const MACHINED_DARK: SkinTokens = {
  "--bg": "#0c0f14",
  "--bg-2": "#161c26",
  "--bg-3": "#1e2533",
  "--bg-4": "#262f40",
  "--line": "#273040",
  "--line-2": "#3b475c",
  "--fg": "#eef2f7",
  "--fg-2": "#c2cbd9",
  "--fg-3": "#92a0b5",
  "--fg-4": "#728096",
  "--needs": "#ff5a1f",
  "--needs-fg": "#ff6a33",
  "--needs-bg": "#241813",
  "--needs-line": "#6b2e16",
  "--needs-ink": "#101318",
  "--tint": "#5e8fd1",
  "--tint-fg": "#9cc1f5",
  "--work-fg": "#67b0e8",
  "--stale": "#f2cb78",
  "--stale-bg": "#4d3804",
  "--ok": "#7be8d8",
  "--err": "#f07ba3",
  "--err-soft": "#a8426c",
  "--err-bg": "#2e1620",
  "--focus": "#eef2f7",
  "--mark": "#454f5e",
  "--mark-fg": "#eef2f7",
  "--shadow": "none",
};

export const BUILTIN_SKINS: readonly InstalledSkin[] = [
  builtin({
    id: DEFAULT_SKIN_ID,
    name: "Machined",
    description: "CNC satin silver and anodized gunmetal with blued-steel controls and an orange jewel for needs you.",
    scheme: "both",
    tokens: { dark: MACHINED_DARK, light: MACHINED_LIGHT },
  }),
  builtin({
    id: PLAIN_SKIN_ID,
    name: "Plain",
    description: "The stock tokens; the base every skin starts from.",
    scheme: "both",
    tokens: {},
  }),
  builtin({
    id: "sessionpipe",
    name: "sessionpipe",
    description: "Ink, paper and the sessionpipe orange for needs you.",
    scheme: "both",
    tokens: { dark: DARK, light: LIGHT },
  }),
  builtin({
    id: "paper",
    name: "Paper",
    description: "Warm paper and ink, light only.",
    scheme: "light",
    tokens: {
      light: {
        "--bg": "#f5f4ef",
        "--bg-2": "#faf9f5",
        "--bg-3": "#ecebe4",
        "--bg-4": "#e4e2da",
        "--line": "#e4e2da",
        "--line-2": "#d9d7ce",
        "--fg": "#1f1e1d",
        "--fg-2": "#474643",
        "--fg-3": "#5c5b57",
        "--fg-4": "#83817b",
        // The orange's 3:1 cut: the brand's own on paper is 2.8:1, too faint for a dot alone.
        "--needs": "#f24d06",
        "--needs-fg": "#c13b01",
        "--needs-bg": "#fbece4",
        "--needs-line": "#f9bea6",
        "--needs-ink": "#1f1e1d",
        // The control tint stays cool slate, decoupled from signal orange.
        "--tint": "#406aa2",
        "--tint-fg": "#406aa2",
        "--work-fg": "#366fa8",
        "--stale": "#945f00",
        "--stale-bg": "#e9c26b",
        "--ok": "oklch(0.58 0.1 150)",
        "--err": "#ad215f",
        "--err-soft": "#d25989",
        "--err-bg": "#f6e2e7",
        "--focus": "#1f1e1d",
        "--mark": "#b1b0a8",
        "--mark-fg": "#1f1e1d",
        // The label dots, a shade warmer and quieter on paper.
        "--label-red": "oklch(0.6 0.12 26)",
        "--label-orange": "oklch(0.68 0.09 62)",
        "--label-yellow": "oklch(0.76 0.1 88)",
        "--label-green": "oklch(0.62 0.08 145)",
        "--label-blue": "oklch(0.58 0.08 245)",
        "--label-purple": "oklch(0.56 0.08 310)",
        "--label-grey": "oklch(0.64 0.01 70)",
      },
    },
  }),
];
