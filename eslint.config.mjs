import tseslint from "typescript-eslint";
import regexp from "eslint-plugin-regexp";

export default [
  { ignores: ["dist/**", "node_modules/**", "coverage/**"] },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.scripts.json"],
      },
    },
    plugins: { "@typescript-eslint": tseslint.plugin, regexp },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "regexp/no-super-linear-backtracking": "error",
    },
  },
];
