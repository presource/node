import * as fs from 'fs';
import * as path from 'path';

// Absolute path of an installed package's ROOT directory — the folder holding its
// package.json. Throws when the walk reaches the filesystem root without finding
// one (a resolvable package whose package.json is missing).
export const resolvePackagePath = (packageName: string): string => {
    // require.resolve gives the package's entry FILE; dirname steps into the folder
    // that holds it (e.g. ...\packages\underload\service\src for a source-only pkg).
    let resolvedPath = path.dirname(require.resolve(packageName));

    // Walk up until a directory contains package.json — that directory is the
    // package ROOT, and it is what this function returns (e.g.
    // ...\packages\underload\service, not the entry file it resolved through).
    while (!fs.existsSync(path.join(resolvedPath, 'package.json'))) {
        const parentPath = path.dirname(resolvedPath);
        // Prevent infinite loop if we somehow reach the filesystem root
        if (parentPath === resolvedPath) {
            throw new Error(`Could not find package.json for package: ${packageName}`);
        }
        resolvedPath = parentPath;
    }

    return resolvedPath;
};
