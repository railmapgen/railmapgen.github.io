import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicFontsDir = path.join(root, 'public', 'fonts');
const tauriFontsDir = path.join(root, 'tauri', 'fonts');
const configPath = path.join(publicFontsDir, 'config.json');
const sourcesPath = path.join(root, 'scripts', 'font-sources.json');

const RAW_FONT_EXT = /\.(ttf|otf|ttc|otc)$/i;
const ALLOWED_STATIC_FILES = new Set(['config.json', 'README.md']);

const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));

const errors = [];
const referencedFiles = new Set();

for (const [family, definition] of Object.entries(config)) {
    for (const entry of definition.configs ?? []) {
        const faces = Array.isArray(entry) ? entry : [entry];
        for (const face of faces) {
            const match = face.source?.match(/url\(['"]\/fonts\/([^'"]+)['"]\)/);
            if (!match) continue;
            const fileName = match[1];
            referencedFiles.add(fileName);
            if (RAW_FONT_EXT.test(fileName)) {
                errors.push(
                    `public/fonts/config.json references raw font "${fileName}" for "${family}". ` +
                        `Put source fonts in tauri/fonts/, register them in scripts/font-sources.json, and run "npm run fonts:build".`
                );
            }
            if (!fs.existsSync(path.join(publicFontsDir, fileName))) {
                errors.push(`Missing font asset referenced by public/fonts/config.json: public/fonts/${fileName}`);
            }
        }
    }
}

for (const entry of fs.readdirSync(publicFontsDir)) {
    if (ALLOWED_STATIC_FILES.has(entry) || /-LICENSE\.txt$/i.test(entry) || referencedFiles.has(entry)) {
        continue;
    }
    errors.push(
        `Unexpected file in public/fonts/: "${entry}". ` +
            `public/fonts/ only contains generated web fonts and manifests. ` +
            `Put source fonts in tauri/fonts/, register them in scripts/font-sources.json, and run "npm run fonts:build".`
    );
}

for (const [family, metadata] of Object.entries(sources)) {
    const sourceFile = path.join(tauriFontsDir, metadata.file);
    if (!fs.existsSync(sourceFile)) {
        errors.push(`Missing source font for "${family}": tauri/fonts/${metadata.file}`);
    }
}

if (errors.length > 0) {
    console.error('Font directory check failed:\n- ' + errors.join('\n- '));
    process.exit(1);
}
