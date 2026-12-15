import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadAppsManifest, prepareUi } from './prepare-ui.mjs';
import { syncIosAssets } from './sync-ios-assets.mjs';

function initGitRepo(directory, branch) {
    mkdirSync(directory, { recursive: true });
    execFileSync('git', ['init', '-b', branch], { cwd: directory, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: directory, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: directory, stdio: 'ignore' });
}

function commitAll(directory) {
    execFileSync('git', ['add', '.'], { cwd: directory, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: directory, stdio: 'ignore' });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
}

function createFixture() {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-prepare-ui-'));
    const workspace = path.join(tmp, 'workspace');
    const repos = path.join(tmp, 'repos');
    const manifest = loadAppsManifest();

    initGitRepo(workspace, 'main');
    mkdirSync(path.join(workspace, 'tauri/scripts'), { recursive: true });
    mkdirSync(path.join(workspace, 'tauri/fonts'), { recursive: true });
    writeFileSync(path.join(workspace, 'tauri/scripts/apps.json'), JSON.stringify(manifest, null, 2));
    writeFileSync(path.join(workspace, 'tauri/fonts/Vegur-Regular.ttf'), 'ttf');
    writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ version: '3.2.52' }));
    writeFileSync(
        path.join(workspace, 'info.json'),
        JSON.stringify({ component: manifest.host, version: '9.9.9', environment: 'DEV', instance: 'localhost' })
    );
    const workspaceCommit = commitAll(workspace);

    const commits = new Map();
    const hostRepo = path.join(repos, `${manifest.host}.git`);
    initGitRepo(hostRepo, 'gh-pages');
    mkdirSync(path.join(hostRepo, 'fonts'), { recursive: true });
    writeFileSync(path.join(hostRepo, 'index.html'), '<!doctype html><html><body>gh-pages host</body></html>');
    writeFileSync(
        path.join(hostRepo, 'info.json'),
        JSON.stringify({ component: manifest.host, version: '3.2.51', environment: 'PRD', instance: 'GitHub' })
    );
    writeFileSync(
        path.join(hostRepo, 'fonts/config.json'),
        JSON.stringify({ Vegur: { url: "url('/fonts/Vegur-Regular.woff2')" } })
    );
    writeFileSync(path.join(hostRepo, 'fonts/Vegur-Regular.woff2'), 'woff2');
    commits.set(manifest.host, commitAll(hostRepo));

    const childHtml = '<!doctype html><html><head></head><body>child</body></html>';
    const childCss = 'body { padding-bottom: env(safe-area-inset-bottom, 20px); }';
    for (const [index, component] of manifest.children.entries()) {
        const childRepo = path.join(repos, `${component}.git`);
        initGitRepo(childRepo, 'gh-pages');
        writeFileSync(
            path.join(childRepo, 'info.json'),
            JSON.stringify({ component, version: `1.${index}.0`, environment: 'PRD', instance: 'GitHub' })
        );
        writeFileSync(path.join(childRepo, 'index.html'), childHtml);
        writeFileSync(path.join(childRepo, 'styles.css'), childCss);
        if (component === 'rmp') {
            mkdirSync(path.join(childRepo, 'fonts'), { recursive: true });
            writeFileSync(path.join(childRepo, 'fonts/sample.ttf'), 'ttf');
        }
        commits.set(component, commitAll(childRepo));
    }

    return {
        tmp,
        workspace,
        repos,
        repositoryBase: pathToFileURL(repos).href,
        manifest,
        commits,
        workspaceCommit,
        childHtml,
        childCss,
    };
}

test('prepareUi clones gh-pages host and children for AppStore and strips .git metadata', async () => {
    const fixture = createFixture();
    try {
        const result = await prepareUi({
            instance: 'AppStore',
            root: fixture.workspace,
            repositoryBase: fixture.repositoryBase,
        });

        assert.equal(result.instance, 'AppStore');
        assert.equal(result.host.component, fixture.manifest.host);
        assert.equal(result.host.version, '3.2.51');
        assert.equal(result.host.commit, fixture.commits.get(fixture.manifest.host));
        assert.equal(result.sources.length, fixture.manifest.children.length);

        const hostInfo = JSON.parse(readFileSync(path.join(fixture.workspace, 'tauri/ui/info.json'), 'utf8'));
        assert.equal(hostInfo.instance, 'AppStore');
        assert.equal(hostInfo.version, '3.2.51');
        assert.ok(!existsSync(path.join(fixture.workspace, 'tauri/ui/.git')));

        const rmpInfo = JSON.parse(readFileSync(path.join(fixture.workspace, 'tauri/ui/rmp/info.json'), 'utf8'));
        assert.equal(rmpInfo.instance, 'AppStore');
        assert.ok(!existsSync(path.join(fixture.workspace, 'tauri/ui/rmp/.git')));
        assert.equal(readFileSync(path.join(fixture.workspace, 'tauri/ui/rmp/index.html'), 'utf8'), fixture.childHtml);
        assert.equal(readFileSync(path.join(fixture.workspace, 'tauri/ui/rmp/styles.css'), 'utf8'), fixture.childCss);

        const saved = JSON.parse(
            readFileSync(path.join(fixture.workspace, 'tauri/.build/artifacts/ui-sources.json'), 'utf8')
        );
        assert.deepEqual(saved, result);
    } finally {
        rmSync(fixture.tmp, { recursive: true, force: true });
    }
});

test('prepareUi supports desktop Tauri instance and generates GitHub release notes', async () => {
    const fixture = createFixture();
    try {
        const notesRel = 'tauri/.build/artifacts/release-notes.md';
        await prepareUi({
            instance: 'Tauri',
            releaseNotesPath: notesRel,
            root: fixture.workspace,
            repositoryBase: fixture.repositoryBase,
        });

        const hostInfo = JSON.parse(readFileSync(path.join(fixture.workspace, 'tauri/ui/info.json'), 'utf8'));
        assert.equal(hostInfo.instance, 'Tauri');

        const notes = readFileSync(path.join(fixture.workspace, notesRel), 'utf8');
        assert.match(notes, /single executable file/);
        assert.match(notes, /\| railmapgen\.github\.io \| `3\.2\.51` \|/);
        for (const [index, component] of fixture.manifest.children.entries()) {
            assert.match(notes, new RegExp(`\\| ${component} \\| \`1\\.${index}\\.0\` \\|`));
        }
    } finally {
        rmSync(fixture.tmp, { recursive: true, force: true });
    }
});

test('prepareUi --host-dir replaces host build locally and reuses existing child apps without network', async () => {
    const fixture = createFixture();
    try {
        await prepareUi({
            instance: 'AppStore',
            root: fixture.workspace,
            repositoryBase: fixture.repositoryBase,
        });

        // Remove all fake remote repos to prove reusing existing children needs no cloning.
        rmSync(fixture.repos, { recursive: true, force: true });

        const distDir = path.join(fixture.workspace, 'dist');
        mkdirSync(path.join(distDir, 'fonts'), { recursive: true });
        writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>local host</body></html>');
        writeFileSync(
            path.join(distDir, 'fonts/config.json'),
            JSON.stringify({ Vegur: { url: "url('/fonts/Vegur-Regular.woff2')" } })
        );
        writeFileSync(path.join(distDir, 'fonts/Vegur-Regular.woff2'), 'woff2');

        const result = await prepareUi({
            instance: 'AppStore',
            hostDir: 'dist',
            root: fixture.workspace,
            repositoryBase: fixture.repositoryBase,
        });

        assert.equal(result.host.version, '3.2.52');
        assert.equal(result.host.commit, fixture.workspaceCommit);
        assert.equal(
            readFileSync(path.join(fixture.workspace, 'tauri/ui/index.html'), 'utf8'),
            '<!doctype html><html><body>local host</body></html>'
        );
        const hostInfo = JSON.parse(readFileSync(path.join(fixture.workspace, 'tauri/ui/info.json'), 'utf8'));
        assert.equal(hostInfo.instance, 'AppStore');
        assert.equal(hostInfo.version, '3.2.52');
        assert.equal(result.sources[0].commit, fixture.commits.get(fixture.manifest.children[0]));
    } finally {
        rmSync(fixture.tmp, { recursive: true, force: true });
    }
});

test('syncIosAssets copies ui and fonts into .app bundle and removes stale assets', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'rmt-sync-ios-'));
    try {
        const uiSource = path.join(tmp, 'ui');
        const tauriFonts = path.join(tmp, 'fonts');
        const appPath = path.join(tmp, 'Rail Map Toolkit.app');
        mkdirSync(path.join(uiSource, 'rmp/fonts'), { recursive: true });
        mkdirSync(tauriFonts, { recursive: true });
        mkdirSync(path.join(appPath, 'assets/ui'), { recursive: true });
        mkdirSync(path.join(appPath, 'assets/fonts'), { recursive: true });
        writeFileSync(path.join(appPath, 'assets/ui/stale.txt'), 'old');
        writeFileSync(path.join(appPath, 'assets/fonts/stale.ttf'), 'old');
        writeFileSync(path.join(uiSource, 'index.html'), '<html></html>');
        writeFileSync(path.join(uiSource, 'rmp/fonts/rmp.ttf'), 'rmp-font');
        writeFileSync(path.join(tauriFonts, 'host.ttf'), 'host-font');

        syncIosAssets(appPath, { uiSource, tauriFonts });

        assert.ok(existsSync(path.join(appPath, 'assets/ui/index.html')));
        assert.ok(existsSync(path.join(appPath, 'assets/fonts/host.ttf')));
        assert.ok(existsSync(path.join(appPath, 'assets/fonts/rmp.ttf')));
        assert.ok(!existsSync(path.join(appPath, 'assets/ui/stale.txt')));
        assert.ok(!existsSync(path.join(appPath, 'assets/fonts/stale.ttf')));

        rmSync(path.join(uiSource, 'index.html'));
        assert.throws(() => syncIosAssets(appPath, { uiSource, tauriFonts }), /Offline resources are missing/);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
