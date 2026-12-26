// Use native CSS light-dark() via `:root { color-scheme: var(--mantine-color-scheme, light dark) }`
// instead of JS theme branching; fallback rendering on iOS 16–17.4 is acceptable without raising iOS min version.
export const guideColors = {
    surface: 'light-dark(#ffffff, #1c212b)',
    text: 'light-dark(#263044, #e3e8ef)',
    muted: 'light-dark(#778091, #97a1b2)',
    border: 'light-dark(#e8ebef, #333b48)',
    soft: 'light-dark(#f7f8fa, #252c37)',
    ultimate: 'light-dark(#8d6728, #dfc083)',
};

export const primaryButtonVars = () => ({
    root: {
        '--button-bg': 'light-dark(#344c68, #86a9d1)',
        '--button-hover': 'light-dark(#263c56, #86a9d1)',
        '--button-color': 'light-dark(#ffffff, #15263b)',
        '--button-hover-color': 'light-dark(#ffffff, #15263b)',
    },
});
