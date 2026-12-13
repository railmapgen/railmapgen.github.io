import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { capture, repoRoot, run, withResourceLock } from './common.mjs';

export { repoRoot };

export const childApplications = [
    'rmg',
    'rmg-palette',
    'rmg-templates',
    'rmp',
    'rmp-gallery',
    'rmp-designer',
    'rma',
    'rsg',
];

async function exists(filename) {
    return stat(filename).then(
        () => true,
        () => false
    );
}

async function inspectApplication(directory, component) {
    const info = JSON.parse(await readFile(path.join(directory, 'info.json'), 'utf8'));
    if (info.component !== component || typeof info.version !== 'string') {
        throw new Error(`${component}: invalid info.json component/version`);
    }
    if (!(await exists(path.join(directory, 'index.html'))))
        throw new Error(`${component}@${info.version}: missing index.html`);
    return { info };
}

/** Optional checkout-local override for testing an unpublished local RMP build. */
async function loadLocalApplications(root) {
    const filename = path.join(root, 'tauri/.build/apple-local-resources.json');
    let source;
    try {
        source = await readFile(filename, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
    const config = JSON.parse(source);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Invalid apple-local-resources.json: expected a JSON object.');
    }
    if (!Object.hasOwn(config, 'rmp')) return {};
    const override = config.rmp;
    if (!override || typeof override.directory !== 'string' || !path.isAbsolute(override.directory)) {
        throw new Error('Invalid local rmp override: directory must be an absolute path.');
    }
    const { info } = await inspectApplication(override.directory, 'rmp');
    console.log(
        `Using local RMP test resources (${info.version}). Remove apple-local-resources.json to restore published RMP.`
    );
    return {
        rmp: {
            cache: override.directory,
            component: 'rmp',
            version: info.version,
            kind: 'local',
        },
    };
}

async function loadCachedApplication(root, component, { refreshAssets, offline }) {
    const cache = path.join(root, 'tauri/.build/apple-cache/repos', component);
    const valid = (await exists(path.join(cache, '.git'))) && (await exists(path.join(cache, 'index.html')));
    if (offline && (!valid || refreshAssets)) {
        throw new Error(
            `${component}: offline resource cache is missing. Run npm run apple:resources in Terminal first.`
        );
    }
    const repository = `https://github.com/railmapgen/${component}.git`;
    if (!valid || refreshAssets) {
        await mkdir(path.dirname(cache), { recursive: true });
        const temporary = `${cache}.download-${process.pid}`;
        await rm(temporary, { recursive: true, force: true });
        try {
            run(
                'git',
                [
                    'clone',
                    '--depth',
                    '1',
                    '--single-branch',
                    '--branch',
                    'gh-pages',
                    '--no-tags',
                    repository,
                    temporary,
                ],
                { cwd: root }
            );
            await inspectApplication(temporary, component);
            await rm(cache, { recursive: true, force: true });
            await rename(temporary, cache);
        } finally {
            await rm(temporary, { recursive: true, force: true });
        }
    }
    const { info } = await inspectApplication(cache, component);
    const commit = capture('git', ['-C', cache, 'rev-parse', 'HEAD'], { cwd: root });
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error(`${component}: invalid cached commit`);
    if (capture('git', ['-C', cache, 'status', '--porcelain', '--untracked-files=all'], { cwd: root })) {
        throw new Error(
            `${component}@${info.version}: resource cache has local changes; regenerate with --refresh-assets.`
        );
    }
    return {
        cache,
        component,
        version: info.version,
        commit,
        repository,
    };
}

async function copyApplication(source, destination) {
    await cp(source, destination, { recursive: true, filter: filename => path.basename(filename) !== '.git' });
}

async function setAppStoreInstance(directory) {
    const infoPath = path.join(directory, 'info.json');
    const info = JSON.parse(await readFile(infoPath, 'utf8'));
    info.instance = 'AppStore';
    await writeFile(infoPath, JSON.stringify(info, null, 2) + '\n');
}

/**
 * Prepare a complete Apple resource tree. CLI may download; Xcode must use offline:true.
 */
export async function prepareResources({
    refreshAssets = false,
    buildHost = true,
    offline = false,
    root = repoRoot,
    lockTimeoutMs,
} = {}) {
    return withResourceLock(root, () => prepareResourcesLocked({ refreshAssets, buildHost, offline, root }), {
        timeoutMs: lockTimeoutMs,
    });
}

async function prepareResourcesLocked({ refreshAssets, buildHost, offline, root }) {
    const localApplications = await loadLocalApplications(root);
    const applications = [];
    for (const component of childApplications) {
        applications.push(
            localApplications[component] ?? (await loadCachedApplication(root, component, { refreshAssets, offline }))
        );
    }
    if (buildHost) run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: root });
    const host = path.join(root, 'dist');
    if (!(await exists(path.join(host, 'index.html'))))
        throw new Error('Local host build is missing. Run npm run build before preparing resources.');
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const stage = path.join(root, `tauri/.build/apple-ui-stage-${process.pid}`);
    const output = path.join(root, 'tauri/ui');
    const backup = `${output}.previous`;
    await rm(stage, { recursive: true, force: true });
    try {
        await copyApplication(host, stage);
        const hostInfo = JSON.parse(await readFile(path.join(root, 'info.json'), 'utf8'));
        Object.assign(hostInfo, { version: pkg.version, environment: 'PRD', instance: 'AppStore' });
        await writeFile(path.join(stage, 'info.json'), JSON.stringify(hostInfo, null, 2) + '\n');
        for (const application of applications) {
            const destination = path.join(stage, application.component);
            await copyApplication(application.cache, destination);
            await setAppStoreInstance(destination);
        }

        const fontConfig = JSON.parse(await readFile(path.join(stage, 'fonts/config.json'), 'utf8'));
        if (fontConfig == null || typeof fontConfig !== 'object') throw new Error('Invalid host font manifest');
        const strings = value =>
            typeof value === 'string'
                ? [value]
                : value && typeof value === 'object'
                  ? Object.values(value).flatMap(strings)
                  : [];
        for (const source of strings(fontConfig)) {
            for (const match of source.matchAll(/url\(['"]?(\/[^)'"\s]+)['"]?\)/g)) {
                const relative = decodeURIComponent(match[1]).replace(/^\//, '').split(/[?#]/)[0];
                const filename = path.resolve(stage, relative);
                if (!filename.startsWith(stage + path.sep) || !(await exists(filename))) {
                    throw new Error(`Missing required font resource: ${relative}`);
                }
            }
        }
        const tauriFontsDir = path.join(root, 'tauri/fonts');
        if (
            !(await exists(tauriFontsDir)) ||
            !(await readdir(tauriFontsDir)).some(filename => /\.(?:ttf|otf)$/i.test(filename))
        ) {
            throw new Error('Missing native resvg font resources in tauri/fonts');
        }
        if (!(await readdir(path.join(stage, 'rmp/fonts'))).some(filename => /\.(?:ttf|otf|woff2?)$/i.test(filename))) {
            throw new Error('Missing RMP native font resources');
        }
        const manifest = {
            appVersion: pkg.version,
            host: {
                repository: 'https://github.com/railmapgen/railmapgen.github.io.git',
                commit: capture('git', ['rev-parse', 'HEAD'], { cwd: root }),
                dirty: Boolean(capture('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root })),
            },
            sources: applications.map(({ cache, ...application }) => application),
        };
        await rm(backup, { recursive: true, force: true });
        const hadOutput = await exists(output);
        if (hadOutput) await rename(output, backup);
        try {
            await rename(stage, output);
        } catch (error) {
            if (hadOutput) await rename(backup, output);
            throw error;
        }
        await rm(backup, { recursive: true, force: true });
        await mkdir(path.join(root, 'tauri/.build/artifacts'), { recursive: true });
        await writeFile(
            path.join(root, 'tauri/.build/artifacts/ui-sources.json'),
            JSON.stringify(manifest, null, 2) + '\n'
        );
        console.log(
            `Prepared Apple offline resources: local host ${pkg.version}, ${applications.length} child applications (${Object.keys(localApplications).length} local).`
        );
        return manifest;
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}
