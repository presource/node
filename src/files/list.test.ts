// Deterministic tests for listFiles (files/list.ts).
//
// The historic version called listFiles('list.ts') with NO root, forcing a
// full recursive walk of the MONOREPO ROOT (process.cwd() when vitest runs
// from the repo root) — 200k+ files across node_modules, which blew the 5s
// per-test timeout. listFiles now takes an optional rootDir parameter, so
// these tests build a tiny throwaway fixture tree (created in beforeAll below)
// and assert the exact filtered results instead of a loose length>0.
//
// listFiles uses fs.readdirSync/statSync (Node-only APIs), so this file must run
// in the node environment. The pragma is load-bearing for a repo-root run, which
// inherits the jsdom environment from the root vitest.config.ts; the pragma wins
// either way.
// @vitest-environment node

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll } from 'vitest';
import { listFiles } from '@presource/node';

// Fixture tree layout (created once per suite run under the OS temp dir):
//   <root>/nested/deep/target-file.ts     — matches the fragment
//   <root>/nested/other-file.txt          — name does NOT match
//   <root>/target-file.ts                 — matches the fragment
//   <root>/nested/in-root-name-dir/       — path-only match via dir name
// Only regular FILES are collected by walkDir; the directory names themselves
// are matched through the f.path regex branch.
let root: string;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'presource-list-'));
    fs.mkdirSync(path.join(root, 'nested', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, 'nested', 'in-root-name-dir'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nested', 'deep', 'target-file.ts'), 'export {}');
    fs.writeFileSync(path.join(root, 'nested', 'other-file.txt'), 'plain text');
    fs.writeFileSync(path.join(root, 'target-file.ts'), 'export {}');
    // Empty file so the exact byte size is deterministic
    fs.writeFileSync(path.join(root, 'nested', 'in-root-name-dir', 'note.md'), '');
});

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe('how to use search files', () => {
    it('should search for necessary files', () => {
        const list = listFiles('target-file', root);

        // Exactly the two fixture files whose NAMES match, with real
        // filesystem paths and byte sizes ('export {}' = 9 bytes).
        expect(list).toEqual([
            {
                file: 'target-file.ts',
                path: path.join(root, 'nested', 'deep', 'target-file.ts'),
                size: 9
            },
            {
                file: 'target-file.ts',
                path: path.join(root, 'target-file.ts'),
                size: 9
            }
        ]);
    });

    it('should match on the full path, not just the file name', () => {
        // The directory name contains the fragment even though the file name
        // does not — the `f.path` branch of listFiles' filter must surface it.
        const list = listFiles('in-root-name-dir', root);

        expect(list).toEqual([
            {
                file: 'note.md',
                path: path.join(root, 'nested', 'in-root-name-dir', 'note.md'),
                size: 0
            }
        ]);
    });

    it('should return an empty list when nothing matches', () => {
        expect(listFiles('no-such-fragment-anywhere', root)).toEqual([]);
    });
});
