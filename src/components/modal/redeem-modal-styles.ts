export interface GuideColors {
    surface: string;
    text: string;
    muted: string;
    border: string;
    soft: string;
    ultimate: string;
}

export const getGuideColors = (isDark: boolean): GuideColors => {
    const ld = (light: string, dark: string) => (isDark ? dark : light);
    return {
        surface: ld('#ffffff', '#1c212b'),
        text: ld('#263044', '#e3e8ef'),
        muted: ld('#778091', '#97a1b2'),
        border: ld('#e8ebef', '#333b48'),
        soft: ld('#f7f8fa', '#252c37'),
        ultimate: ld('#8d6728', '#dfc083'),
    };
};

export const getPrimaryButtonVars = (isDark: boolean) => {
    const ld = (light: string, dark: string) => (isDark ? dark : light);
    return () => ({
        root: {
            '--button-bg': ld('#344c68', '#86a9d1'),
            '--button-hover': ld('#263c56', '#86a9d1'),
            '--button-color': ld('#ffffff', '#15263b'),
            '--button-hover-color': ld('#ffffff', '#15263b'),
        },
    });
};
