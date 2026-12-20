import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "coverage/**", ".wrangler/**", ".cloudflare/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node, ...globals.vitest }
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error"
    }
  },
  {
    files: ["src/types.ts"],
    rules: { "@typescript-eslint/no-namespace": "off" }
  },
  {
    files: ["**/*.js"],
    languageOptions: { globals: { ...globals.node } }
  }
);
