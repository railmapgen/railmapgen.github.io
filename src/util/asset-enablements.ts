import { RmgEnv, RmgInstance } from '@railmapgen/rmg-runtime';

export type AssetType = 'app' | 'devtool' | 'link';

export const getAllowedAssetTypes = (isShowDevtools: boolean): AssetType[] => {
    return isShowDevtools ? ['app', 'devtool'] : ['app'];
};

interface AssetDetail {
    name: string;
    url: string;
    assetType: AssetType;
    allowedEnvs?: RmgEnv[];
    allowedInstances?: RmgInstance[];
    allowMultiInstances?: boolean;
    showContributors?: boolean;
    legacyContributors?: string;
    showDonators?: boolean;
    isTempAsset?: boolean;
    supportSafeAreaInset?: boolean;
}

export const assetEnablement: Record<string, AssetDetail> = {
    rmg: {
        name: 'Rail Map Generator',
        url: '/rmg/',
        assetType: 'app',
        allowMultiInstances: true,
        supportSafeAreaInset: true,
    },
    rmp: {
        name: 'Rail Map Painter',
        url: '/rmp/',
        assetType: 'app',
    },
    rmc: {
        name: 'Rail Map Chronicle',
        url: '/rmp/#/timeline',
        assetType: 'app',
    },
    rma: {
        name: 'Rail Map Announcer',
        url: '/rma/',
        assetType: 'app',
    },
    rsg: {
        name: 'Rail Sign Generator',
        url: '/rsg/',
        assetType: 'app',
    },
    'rmg-palette': {
        name: 'Palette',
        url: '/rmg-palette/',
        assetType: 'app',
        showContributors: true,
        legacyContributors: 'legacy-contributor-list.txt',
        supportSafeAreaInset: true,
    },
    'rmg-palette-upload': {
        name: 'Palette - Upload',
        url: '/rmg-palette/#/new',
        assetType: 'app',
        supportSafeAreaInset: true,
    },
    'rmg-templates': {
        name: 'RMG Templates',
        url: '/rmg-templates/',
        assetType: 'app',
        showContributors: true,
        legacyContributors: 'legacy-contributor-list.txt',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'Tauri', 'AppStore', 'localhost', 'unknown'],
        supportSafeAreaInset: true,
    },
    'rmg-templates-upload': {
        name: 'RMG Templates - Upload',
        url: '/rmg-templates/#/new',
        assetType: 'app',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'Tauri', 'AppStore', 'localhost', 'unknown'],
        supportSafeAreaInset: true,
    },
    'rmp-gallery': {
        name: 'RMP Gallery',
        url: '/rmp-gallery/',
        assetType: 'app',
        showContributors: true,
        showDonators: true,
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'Tauri', 'AppStore', 'localhost', 'unknown'],
    },
    'rmp-designer': {
        name: 'RMP Designer',
        url: '/rmp-designer/',
        assetType: 'app',
    },
    'mantine-components': {
        name: 'Components',
        url: '/mantine-components/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    'svg-assets': {
        name: 'SVG Assets',
        url: '/svg-assets/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    'rmg-translate': {
        name: 'Translate',
        url: '/rmg-translate/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    'seed-project': {
        name: 'Seed Project',
        url: '/__APP_NAME__/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
        supportSafeAreaInset: true,
    },
    'rmg-runtime': {
        name: 'Runtime Documentation',
        url: '/rmg-runtime/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
        supportSafeAreaInset: true,
    },
    'runtime-demo': {
        name: 'Runtime Demo',
        url: '/runtime-demo/',
        assetType: 'devtool',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
        allowMultiInstances: true,
        supportSafeAreaInset: true,
    },
    'official-website': {
        name: 'Official website',
        url: 'https://railmapgen.org',
        assetType: 'link',
        allowedInstances: ['GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    'github-pages': {
        name: 'GitHub Pages mirror',
        url: 'https://railmapgen.github.io',
        assetType: 'link',
        allowedInstances: ['Org', 'GitLab', 'localhost', 'unknown'],
    },
    'gitlab-pages': {
        name: 'GitLab Pages mirror',
        url: 'https://railmapgen.gitlab.io',
        assetType: 'link',
        allowedInstances: ['Org', 'GitHub', 'localhost', 'unknown'],
    },
    blog: {
        name: 'Blog',
        // Use a same-origin relative path so the embedded blog shares @railmapgen/rmg-runtime
        // language, colour mode, and nav-menu state across Org/GitHub/GitLab/localhost without
        // duplicating blog locale routing in the portal.
        url: '/rmt-blog/',
        assetType: 'link',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    tauri: {
        name: 'Download desktop app',
        url: '/download/',
        assetType: 'link',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
        supportSafeAreaInset: true,
    },
    privacy: {
        name: 'Privacy',
        url: '/privacy/',
        assetType: 'link',
        supportSafeAreaInset: true,
    },
    'community-review': {
        name: 'Community review',
        url: 'https://github.com/railmapgen/railmapgen.github.io/wiki/Earn-Subscriptions-Through-Community-Reviews',
        assetType: 'link',
        allowedInstances: ['Org', 'GitHub', 'GitLab', 'localhost', 'unknown'],
    },
    'mini-metro-web': {
        name: 'Mini Metro Web',
        url: 'https://mini-metro-web.gitlab.io/',
        assetType: 'link',
    },
    busLineDesigner: {
        name: 'Bus Line Designer',
        url: 'https://busline.design/',
        assetType: 'link',
    },
    njmetroRailmapCreator: {
        name: '南京地铁屏蔽门吊板生成器',
        url: 'https://njmetro-railmap-creator.umamichi.moe/',
        assetType: 'link',
    },
    metrowordle: {
        name: 'MetroWordle',
        url: 'https://metrowordle.fun',
        assetType: 'link',
    },
    MoeRTGuideGen: {
        name: 'MoeRT-GuideGen',
        url: 'https://guidegen.0v0.my/',
        assetType: 'link',
    },
    dotsmiletcu: {
        name: '多彩梦交通文化综合体',
        url: 'https://dotsmiletcu.github.io/',
        assetType: 'link',
    },
};

export const tempAssets: Record<string, string> = {
    contributors: '/contributors/',
    blog: assetEnablement.blog.url,
    tauri: assetEnablement.tauri.url,
    privacy: assetEnablement.privacy.url,
};

export const getAvailableAsset = (assetType: AssetType, env: RmgEnv, instance: RmgInstance): string[] => {
    return Object.entries(assetEnablement)
        .filter(([, component]) => {
            const typeOk = component.assetType === assetType;
            const envOk = !component.allowedEnvs || component.allowedEnvs.includes(env);
            const instanceOk = !component.allowedInstances || component.allowedInstances.includes(instance);
            return typeOk && envOk && instanceOk;
        })
        .map(([assetId]) => assetId);
};
