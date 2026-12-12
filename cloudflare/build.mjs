import { cp, mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const outputDirectory = join(projectRoot, '.cloudflare-dist');

const frontendFiles = [
    'index.html',
    'manifest.json',
    'robots.txt',
    'style.css',
    'sw.js'
];

const copyIntoOutput = async (sourcePath, destinationPath = sourcePath) => {
    const destination = join(outputDirectory, destinationPath);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(projectRoot, sourcePath), destination, {
        recursive: true,
        filter: path => basename(path) !== '.DS_Store'
    });
};

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

for (const frontendFile of frontendFiles) {
    await copyIntoOutput(frontendFile);
}

await copyIntoOutput('assets');
await copyIntoOutput('js');
await copyIntoOutput('cloudflare/config.official.js', 'config.js');
await copyIntoOutput('cloudflare/_headers', '_headers');

console.log(`Built Cloudflare frontend in ${outputDirectory}`);
