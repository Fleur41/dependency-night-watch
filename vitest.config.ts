import { defineConfig } from "vitest/config";

// The target repo is cloned into work/, and its tests are not ours to run here.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
