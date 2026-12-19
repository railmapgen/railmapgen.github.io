#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

const USAGE = `Usage: node tauri/scripts/prepare-ui.mjs --instance <Tauri|AppStore> [--host-dir <dir>] [--release-notes <path>]`;

function runGit(args, cwd) {
    const result = spawnSync('git', args, { cwd, stdio: 'inherit' });
    if (result.error) throw new Error(`Cannot run git: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed (${result.status ?? result.signal}).`);
}

function captureGit(args, cwd) {
    const result = spawnSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
    if (result.error) throw new Error(`Cannot run git: ${result.error.message}`);
    if (result.status !== 0) {
        const detail = typeof result.stderr === 'string' ? result.stderr.trim() : '';
        throw new Error(`git ${args[0]} failed (${result.status ?? result.signal}).${detail ? `\n${detail}` : ''}`);
    }
    return typeof result.stdout === 'string' ? result.stdout.trim() : '';
}

async function exists(filename) {
    return stat(filename).then(
        () => true,
        () => false
    );
}

export function loadAppsManifest(root = repoRoot) {
    const manifestPath = path.join(root, 'tauri/scripts/apps.json');
    const data = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
        !data ||
        typeof data !== 'object' ||
        typeof data.host !== 'string' ||
        !data.host.trim() ||
        !Array.isArray(data.children) ||
        data.children.length === 0 ||
        !data.children.every(name => typeof name === 'string' && name.trim())
    ) {
        throw new Error(`Invalid apps manifest: ${manifestPath}`);
    }
    return { host: data.host.trim(), children: data.children.map(name => name.trim()) };
}

export function renderDesktopReleaseNotes(manifest) {
    const entries = [manifest.host, ...manifest.sources];
    const rows = entries.map(entry => `| ${entry.component} | \`${entry.version}\` |`);
    return [
        "This application bundles all necessary resources into a single executable file, providing a seamless and self-contained experience whether you're offline or behind restrictive networks.",
        '',
        'Beyond fundamental access, it unlocks extra features, including enhanced large image rendering capabilities leveraging native architecture support for improved performance. Please note that some advanced features may require a subscription to access.',
        '',
        'This is built and published automatically, see the following table for the version of each component.',
        '',
        '| Component | Version |',
        '| --- | --- |',
        ...rows,
    ].join('\n');
}

async function readPreviousCommits(manifestPath) {
    const commits = new Map();
    try {
        const previous = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (Array.isArray(previous.sources)) {
            for (const source of previous.sources) {
                if (typeof source?.component === 'string' && typeof source?.commit === 'string' && source.commit) {
                    commits.set(source.component, source.commit);
                }
            }
        }
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    return commits;
}

async function copyDirectory(source, destination) {
    await cp(source, destination, {
        recursive: true,
        filter: filename => path.basename(filename) !== '.git',
    });
}

async function validateFonts(stage, root) {
    const fontConfigPath = path.join(stage, 'fonts/config.json');
    if (await exists(fontConfigPath)) {
        const fontConfig = JSON.parse(await readFile(fontConfigPath, 'utf8'));
        if (fontConfig == null || typeof fontConfig !== 'object') {
            throw new Error('Invalid host font manifest');
        }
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
    }

    const tauriFontsDir = path.join(root, 'tauri/fonts');
    if (
        !(await exists(tauriFontsDir)) ||
        !(await readdir(tauriFontsDir)).some(filename => /\.(?:ttf|otf)$/i.test(filename))
    ) {
        throw new Error('Missing native resvg font resources in tauri/fonts');
    }

    const rmpFontsDir = path.join(stage, 'rmp/fonts');
    if (
        !(await exists(rmpFontsDir)) ||
        !(await readdir(rmpFontsDir)).some(filename => /\.(?:ttf|otf|woff2?)$/i.test(filename))
    ) {
        throw new Error('Missing RMP native font resources');
    }
}

export async function prepareUi({
    instance,
    hostDir,
    releaseNotesPath,
    root = repoRoot,
    repositoryBase = 'https://github.com/railmapgen',
} = {}) {
    if (instance !== 'Tauri' && instance !== 'AppStore') {
        throw new Error('Choose Tauri or AppStore for --instance.');
    }

    const { host, children } = loadAppsManifest(root);
    const normalizedBase = repositoryBase.replace(/\/$/, '');
    const output = path.join(root, 'tauri/ui');
    const stage = path.join(root, `tauri/.build/ui-stage-${process.pid}`);
    const backup = `${output}.previous`;
    const manifestPath = path.join(root, 'tauri/.build/artifacts/ui-sources.json');
    const previousCommits = await readPreviousCommits(manifestPath);

    async function cloneGhPages(component, destination, { checkComponentName }) {
        const repository = `${normalizedBase}/${component}.git`;
        await mkdir(path.dirname(destination), { recursive: true });
        runGit(
            ['clone', '--depth', '1', '--single-branch', '--branch', 'gh-pages', '--no-tags', repository, destination],
            root
        );
        const commit = captureGit(['-C', destination, 'rev-parse', 'HEAD'], root);
        if (!/^[a-f0-9]{40}$/.test(commit)) {
            throw new Error(`${component}: invalid cloned commit`);
        }
        await rm(path.join(destination, '.git'), { recursive: true, force: true, maxRetries: 3 });

        if (!(await exists(path.join(destination, 'index.html')))) {
            throw new Error(`${component}: missing index.html`);
        }
        const infoPath = path.join(destination, 'info.json');
        const info = JSON.parse(await readFile(infoPath, 'utf8'));
        if (typeof info.version !== 'string' || !info.version.trim()) {
            throw new Error(`${component}: invalid info.json version`);
        }
        if (checkComponentName && info.component !== component) {
            throw new Error(`${component}: invalid info.json component`);
        }
        info.instance = instance;
        await writeFile(infoPath, JSON.stringify(info, null, 2) + '\n');
        return {
            component,
            version: info.version,
            commit,
            repository,
        };
    }

    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    try {
        let hostEntry;
        if (hostDir) {
            const resolvedHostDir = path.resolve(root, hostDir);
            if (!(await exists(path.join(resolvedHostDir, 'index.html')))) {
                throw new Error(`Local host build is missing index.html: ${resolvedHostDir}`);
            }
            await copyDirectory(resolvedHostDir, stage);
            const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
            const hostInfo = JSON.parse(await readFile(path.join(root, 'info.json'), 'utf8'));
            Object.assign(hostInfo, { version: pkg.version, environment: 'PRD', instance });
            await writeFile(path.join(stage, 'info.json'), JSON.stringify(hostInfo, null, 2) + '\n');
            let commit = 'local';
            try {
                const head = captureGit(['rev-parse', 'HEAD'], root);
                if (/^[a-f0-9]{40}$/.test(head)) commit = head;
            } catch {
                // Non-git directory fallback
            }
            hostEntry = {
                component: host,
                version: pkg.version,
                commit,
                repository: `${normalizedBase}/${host}.git`,
            };
        } else {
            hostEntry = await cloneGhPages(host, stage, { checkComponentName: false });
        }

        const sources = [];
        for (const component of children) {
            const destination = path.join(stage, component);
            const existingChild = path.join(output, component);
            if (
                hostDir &&
                (await exists(path.join(existingChild, 'index.html'))) &&
                (await exists(path.join(existingChild, 'info.json')))
            ) {
                await copyDirectory(existingChild, destination);
                const infoPath = path.join(destination, 'info.json');
                const info = JSON.parse(await readFile(infoPath, 'utf8'));
                if (info.component !== component || typeof info.version !== 'string' || !info.version.trim()) {
                    throw new Error(`${component}: invalid existing info.json`);
                }
                info.instance = instance;
                await writeFile(infoPath, JSON.stringify(info, null, 2) + '\n');
                sources.push({
                    component,
                    version: info.version,
                    commit: previousCommits.get(component) ?? 'local',
                    repository: `${normalizedBase}/${component}.git`,
                });
            } else {
                sources.push(await cloneGhPages(component, destination, { checkComponentName: true }));
            }
        }

        await validateFonts(stage, root);

        const manifest = {
            instance,
            host: hostEntry,
            sources,
        };

        await rm(backup, { recursive: true, force: true, maxRetries: 3 });
        const hadOutput = await exists(output);
        if (hadOutput) await rename(output, backup);
        try {
            await rename(stage, output);
        } catch (error) {
            if (hadOutput) await rename(backup, output);
            throw error;
        }
        await rm(backup, { recursive: true, force: true, maxRetries: 3 });

        await mkdir(path.dirname(manifestPath), { recursive: true });
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

        if (releaseNotesPath) {
            const resolvedNotes = path.resolve(root, releaseNotesPath);
            await mkdir(path.dirname(resolvedNotes), { recursive: true });
            await writeFile(resolvedNotes, renderDesktopReleaseNotes(manifest) + '\n');
        }

        console.log(
            `Prepared ${instance} offline UI resources: ${hostEntry.component} ${hostEntry.version}, ${sources.length} child applications.`
        );
        return manifest;
    } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
}

async function main(argv = process.argv.slice(2)) {
    const { values } = parseArgs({
        args: argv,
        options: {
            instance: { type: 'string' },
            'host-dir': { type: 'string' },
            'release-notes': { type: 'string' },
            help: { type: 'boolean', short: 'h', default: false },
        },
        allowPositionals: false,
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    await prepareUi({
        instance: values.instance,
        hostDir: values['host-dir'],
        releaseNotesPath: values['release-notes'],
    });
}

function isMainModule() {
    if (!process.argv[1]) return false;
    const entry = existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : path.resolve(process.argv[1]);
    return entry === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
    main().catch(error => {
        console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
        process.exit(1);
    });
}
