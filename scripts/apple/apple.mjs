import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { appleBuildNumber, appleChannel, capture, cli, run, tauriRoot, workspace } from './common.mjs';
import { generate } from './project.mjs';
import { build } from './build.mjs';
import { prepareResources } from './resources.mjs';

const help = `Usage: node scripts/apple/apple.mjs <command> [options]

Commands:
  generate   Generate Xcode projects (--ios-only, --ci, --refresh-assets, --channel stable|TestFlight, --build-number NUMBER)
  open       Open the generated Xcode workspace
  build      Build for Xcode (ios, macos, ios-resources; --channel stable|TestFlight)
  resources  Prepare offline resources (--refresh-assets, --offline, --skip-host-build)
  tauri      Forward arguments to the pinned Tauri CLI
`;

export async function main([command, ...args] = process.argv.slice(2)) {
    switch (command) {
        case undefined:
        case '--help':
        case '-h':
            console.log(help);
            return;
        case 'generate': {
            const { values, positionals } = parseArgs({
                args,
                options: {
                    'ios-only': { type: 'boolean', default: false },
                    ci: { type: 'boolean', default: false },
                    'refresh-assets': { type: 'boolean', default: false },
                    channel: { type: 'string' },
                    'build-number': { type: 'string' },
                },
                allowPositionals: false,
            });
            void positionals;
            return generate({
                iosOnly: values['ios-only'],
                ci: values.ci,
                refreshAssets: values['refresh-assets'],
                channel: values.channel !== undefined ? appleChannel(values.channel) : undefined,
                buildNumber: values['build-number'] !== undefined ? appleBuildNumber(values['build-number']) : undefined,
            });
        }
        case 'open': {
            parseArgs({ args, options: {}, allowPositionals: false });
            if (process.platform !== 'darwin') throw new Error('Opening Xcode requires macOS.');
            if (!existsSync(workspace))
                throw new Error('Xcode workspace is missing. Run npm run apple:generate first.');
            return run('/usr/bin/open', [
                '-a',
                path.resolve(capture('/usr/bin/xcode-select', ['-p']), '../..'),
                workspace,
            ]);
        }
        case 'build': {
            const { values, positionals } = parseArgs({
                args,
                options: { channel: { type: 'string' } },
                allowPositionals: true,
            });
            if (positionals.length !== 1 || !['ios', 'macos', 'ios-resources'].includes(positionals[0]))
                throw new Error('Choose an Apple build operation: ios, macos, ios-resources.');
            return build(positionals[0], {
                channel: values.channel !== undefined ? appleChannel(values.channel) : undefined,
            });
        }
        case 'resources': {
            const { values } = parseArgs({
                args,
                options: {
                    'refresh-assets': { type: 'boolean', default: false },
                    offline: { type: 'boolean', default: false },
                    'skip-host-build': { type: 'boolean', default: false },
                },
                allowPositionals: false,
            });
            return prepareResources({
                refreshAssets: values['refresh-assets'],
                offline: values.offline,
                buildHost: !values['skip-host-build'],
            });
        }
        case 'tauri':
            return run(process.execPath, [cli, ...args], { cwd: tauriRoot });
        default:
            throw new Error(`Unknown Apple command: ${command}. Run node scripts/apple/apple.mjs --help.`);
    }
}

if (
    process.argv[1] &&
    existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
}
