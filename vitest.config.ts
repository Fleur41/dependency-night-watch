import { defineConfig } from "vitest/config";

// The target repo is cloned into work/, and its tests are not ours to run here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The lcov report is what SonarQube Cloud reads.
    coverage: { include: ["src/**/*.ts"], reporter: ["text", "lcov"] }
  }
});
