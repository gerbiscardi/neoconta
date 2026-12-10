import { register } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = process.cwd();

const hookCode = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const rootDir = ${JSON.stringify(rootDir)};

export async function resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
        return nextResolve('next/server.js', context);
    }
    if (specifier.startsWith('@/')) {
        const target = path.join(rootDir, specifier.slice(2));
        const withExt = target.endsWith('.js') || target.endsWith('.mjs') ? target : target + '.js';
        return nextResolve(pathToFileURL(withExt).href, context);
    }
    return nextResolve(specifier, context);
}
`;

register('data:text/javascript,' + encodeURIComponent(hookCode), pathToFileURL(path.join(rootDir, 'package.json')));
