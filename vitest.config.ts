import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        // Purely CLI package: fs/child_process only, no DOM, so the plain node
        // environment is used (and CI installs no jsdom/happy-dom for it).
        environment: 'node',
        globals: true,
        include: ['**/*.{test,spec}.{ts,tsx,js,jsx}'],
        passWithNoTests: true,
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/index.ts', 'src/index.ts'],
            reportsDirectory: 'coverage'
        }
    }
});
