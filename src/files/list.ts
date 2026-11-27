// File discovery for Node callers: `listFiles` walks a directory tree and keeps
// the entries a regex matches.
import * as fs from 'fs';
import * as path from 'path';

// One matched file: its bare name, the path it was found at, and its size.
export interface FileResult {
    file: string;
    path: string;
    size: number; // in bytes
}

// Recursive directory walk. Collects every regular file's {file, path, size}
// into `results`; statSync runs per file so sizes are always real filesystem
// values (never estimated). Results append in `readdirSync` order — nothing is
// sorted — and directories are descended into rather than collected.
const walkDir = (dir: string, results: FileResult[]): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            walkDir(fullPath, results);
        } else if (entry.isFile()) {
            const { size } = fs.statSync(fullPath);
            results.push({ file: entry.name, path: fullPath, size });
        }
    }
};

// List every file under `rootDir` (default: the process working directory)
// whose name OR path matches the `fragments` regex (case-insensitive).
//
// The optional second parameter exists because the default cwd walk is a full
// recursive scan of whatever tree the caller happens to run from — at a
// monorepo root that includes node_modules and can exceed tens of seconds.
// Callers (and tests) that need a bounded scan pass an explicit root.
export const listFiles = (fragments: string, rootDir: string = process.cwd()): FileResult[] => {
    // `fragments` is a regex source (case-insensitive), not a literal substring —
    // an unescaped '.' or '[' in a caller's file name is part of the pattern.
    const regex = new RegExp(fragments, 'i');
    const allFiles: FileResult[] = [];

    walkDir(rootDir, allFiles);

    return allFiles.filter((f) => regex.test(f.file) || regex.test(f.path));
};
