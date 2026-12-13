import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { capture, cli, iosProject, run, tauriRoot } from './common.mjs';
import { build } from './build.mjs';
import { prepareResources } from './resources.mjs';

const help = `Usage: node scripts/apple/apple.mjs <command> [options]

Commands:
  resources  Prepare offline iOS resources (--refresh-assets, --offline, --skip-host-build)
  open       Open the iOS Xcode project
  build      Build for Xcode (ios, ios-resources)
  tauri      Forward arguments to the pinned Tauri CLI
`;

export async function main([command, ...args] = process.argv.slice(2)) {
    switch (command) {
        case undefined:
        case '--help':
        case '-h':
            console.log(help);
            return;
        case 'open': {
            parseArgs({ args, options: {}, allowPositionals: false });
            if (process.platform !== 'darwin') throw new Error('Opening Xcode requires macOS.');
            if (!existsSync(iosProject)) throw new Error(`iOS Xcode project is missing: ${iosProject}`);
            return run('/usr/bin/open', [
                '-a',
                path.resolve(capture('/usr/bin/xcode-select', ['-p']), '../..'),
                iosProject,
            ]);
        }
        case 'build': {
            const { positionals } = parseArgs({
                args,
                options: {},
                allowPositionals: true,
            });
            if (positionals.length !== 1 || !['ios', 'ios-resources'].includes(positionals[0]))
                throw new Error('Choose an Apple build operation: ios, ios-resources.');
            return build(positionals[0]);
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
