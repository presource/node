# @presource/node Knowledge

Node.js-specific utilities for CLI tools — file system, network, and path resolution.

> **Last verified:** 2026-06-19
> **Package name:** `@presource/node`
> **Workspace dependencies:** `@presource/core`
> **Designed to be purely CLI**

---

## How to Update This File

1. Read `src/index.ts` for current exports
2. Check `files/`, `network/`, `resolve/` directories
3. Update the "Last verified" date

---

## Index

### Files
- [listFiles](#listfiles) — Recursive file listing with regex filter

### Network
- [killPort](#killport) — Kill process on a port

### Resolve
- [resolvePackagePath](#resolvepackagepath) — Resolve npm package to directory

---

## Files

### listFiles

Recursively walks the current working directory and returns files matching a regex pattern.

```ts
import { listFiles } from '@presource/node';

const files = listFiles('\\.ts$');  // all .ts files
// Returns: [{ file: 'index.ts', path: '/full/path/index.ts', size: 1024 }, ...]
```

**Key concepts:**
- Input is a regex pattern string
- Returns `{ file, path, size }` for each match
- Size is in bytes

---

## Network

### killPort

Kills any process listening on the specified port. Cross-platform.

```ts
import { killPort } from '@presource/node';

killPort(3000);  // kills process on port 3000
```

**Key concepts:**
- Windows: uses `netstat + taskkill`
- Other OS: uses `lsof + kill`

---

## Resolve

### resolvePackagePath

Resolves an npm package name to its root directory.

```ts
import { resolvePackagePath } from '@presource/node';

const path = resolvePackagePath('react');
// '/path/to/node_modules/react'
```

**Key concepts:**
- Walks up from `require.resolve()` until finding `package.json`
- Throws if not found
