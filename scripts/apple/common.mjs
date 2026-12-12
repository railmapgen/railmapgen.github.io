import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const tauriRoot = path.join(repoRoot, 'tauri');
export const appleRoot = path.join(tauriRoot, 'gen/apple');
export const buildRoot = path.join(tauriRoot, '.build/xcode');
export const workspace = path.join(tauriRoot, 'gen/xcode/RailMapToolkit.xcworkspace');
export const cli = path.join(repoRoot, 'node_modules/@tauri-apps/cli/tauri.js');

export const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

export function writeJson(file, value) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

export function run(command, args = [], options = {}) {
    const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit', ...options });
    if (result.error) throw new Error(`Cannot run ${command}: ${result.error.message}`);
    if (result.status !== 0)
        throw new Error(
            `${command} failed (${result.status ?? result.signal}).${typeof result.stderr === 'string' && result.stderr.trim() ? `\n${result.stderr.trim()}` : ''}`
        );
    return typeof result.stdout === 'string' ? result.stdout.trim() : '';
}

export const capture = (command, args = [], options = {}) =>
    run(command, args, { stdio: 'pipe', encoding: 'utf8', ...options });

export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export const xmlEscape = value =>
    String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function configuration(value) {
    if (value?.toLowerCase() === 'debug') return 'Debug';
    if (value?.toLowerCase() === 'release') return 'Release';
    throw new Error('Unsupported Xcode configuration. Choose Debug or Release.');
}

export function appleChannel(value = 'stable') {
    const channel = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    if (channel === 'stable' || channel === 'testflight') return channel;
    throw new Error('Unsupported Apple channel. Choose stable or TestFlight.');
}

export function appleBuildNumber(value = '1') {
    if (typeof value !== 'string' || value.trim() !== value || !/^[1-9]\d*(\.(0|[1-9]\d*)){0,2}$/.test(value))
        throw new Error(
            'Choose an Apple build number with one to three integers (starting with a positive integer), such as 4 or 84.1.'
        );
    return value;
}

export function resolveAppleBuildNumber(value, environment = {}) {
    return appleBuildNumber(value ?? environment.RMT_APPLE_BUILD_NUMBER);
}

export function iosTriple(platform, arch) {
    const triples = {
        'iphoneos/arm64': 'aarch64-apple-ios',
        'iphonesimulator/arm64': 'aarch64-apple-ios-sim',
        'iphonesimulator/x86_64': 'x86_64-apple-ios',
    };
    const triple = triples[`${platform}/${arch}`];
    if (!triple) throw new Error(`Unsupported iOS SDK/architecture: ${platform}/${arch}.`);
    return triple;
}

export function hostTriple(arch = process.arch) {
    if (['arm64', 'aarch64'].includes(arch)) return 'aarch64-apple-darwin';
    if (['x64', 'x86_64'].includes(arch)) return 'x86_64-apple-darwin';
    throw new Error(`Unsupported macOS architecture: ${arch}.`);
}

function isAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error.code === 'EPERM') return true;
        if (error.code === 'ESRCH') return false;
        throw error;
    }
}

/** Serialize downloads, frontend builds and resource swaps across Xcode processes. */
export async function withResourceLock(root, callback, { timeoutMs = 120_000, pollMs = 100 } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Resource lock timeout must be positive.');
    const directory = path.join(root, 'tauri/.build/apple-resources.lock');
    const ownerFile = path.join(directory, 'pid');
    await mkdir(path.dirname(directory), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            await mkdir(directory);
            await writeFile(ownerFile, `${process.pid}\n`);
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        const ownerPid = await readFile(ownerFile, 'utf8')
            .then(text => Number.parseInt(text.trim(), 10))
            .catch(() => Number.NaN);
        const stale =
            (Number.isSafeInteger(ownerPid) && !isAlive(ownerPid)) ||
            (Number.isNaN(ownerPid) &&
                (await stat(directory)
                    .then(info => Date.now() - info.mtimeMs > 30_000)
                    .catch(() => false)));
        if (stale) {
            await rm(directory, { recursive: true, force: true });
            continue;
        }
        if (Date.now() >= deadline) {
            throw new Error(
                `Timed out waiting for Apple resource preparation${Number.isSafeInteger(ownerPid) ? ` (PID ${ownerPid})` : ''}. Lock: ${directory}`
            );
        }
        await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    try {
        return await callback();
    } finally {
        const currentPid = await readFile(ownerFile, 'utf8')
            .then(text => Number.parseInt(text.trim(), 10))
            .catch(() => Number.NaN);
        if (currentPid === process.pid) await rm(directory, { recursive: true, force: true });
    }
}
