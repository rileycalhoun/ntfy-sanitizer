// Enforces the mechanically checkable rules from STYLE_GUIDE.md.
// Section numbers below refer to that file. Anything not listed here is a
// review-time judgement, not a lint rule -- see STYLE_GUIDE.md section 9.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

/** Fields whose value is a secret; comparison must be constant-time (3.2). */
const SECRET_NAME = "/(secret|token|hmac|signature|password)/i";

export default [
  { ignores: ["worker-configuration.d.ts", "node_modules/**", ".wrangler/**", "coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ["**/*.ts", "**/*.mjs"],
    rules: {
      // 2.3 braces: same-line single statement needs none, a multi-line body always does.
      curly: ["error", "multi-line"],

      // 2.4 const by default.
      "prefer-const": "error",
      "no-var": "error",
      "prefer-object-spread": "error",

      // 3.2 never compare a secret with loose or direct equality.
      eqeqeq: ["error", "always"],

      // 7 no any / @ts-ignore / non-null assertions.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "@typescript-eslint/no-non-null-assertion": "error",

      // 2.7 / 3.7 object shapes are interfaces; unions stay type aliases.
      "@typescript-eslint/consistent-type-definitions": ["error", "interface"],

      // 3.7 naming: no single letters, PascalCase types. Abbreviations stay review-only.
      "@typescript-eslint/naming-convention": [
        "error",
        { selector: "typeLike", format: ["PascalCase"] },
        { selector: "variable", format: ["camelCase", "UPPER_CASE"] },
        { selector: "function", format: ["camelCase"] },
        { selector: "parameter", format: ["camelCase"] },
      ],

      "no-restricted-syntax": [
        "error",
        // 2.5 no negated ternary: swap the branches instead.
        {
          selector: 'ConditionalExpression[test.type="UnaryExpression"][test.operator="!"]',
          message: "2.5: negated ternary -- swap the branches instead of inverting the condition.",
        },
        // 2.5 Boolean(x), never !!x.
        {
          selector: 'UnaryExpression[operator="!"] > UnaryExpression[operator="!"]',
          message: "2.5: use Boolean(x) instead of !!x.",
        },
        // 3.2 constant-time comparison for secrets.
        {
          selector: `BinaryExpression[operator=/^[!=]==$/] > :matches(Identifier, MemberExpression)[name=${SECRET_NAME}]`,
          message: "3.2: compare secrets in constant time, never with === or !==.",
        },
        // 3.7 no single-letter identifiers.
        {
          selector: "Identifier[name=/^[a-zA-Z]$/]",
          message: "3.7: no single-letter identifiers -- name the thing.",
        },
        // 3.6 a truncated value must be a named limit, not an inline number.
        {
          selector: 'CallExpression[callee.property.name="slice"][arguments.length=2] > Literal[value!=0]',
          message: "3.6: name the limit (TITLE_LIMIT, MESSAGE_LIMIT, ...) instead of inlining a number.",
        },
      ],
    },
  },
  {
    files: ["test/**/*.mjs"],
    languageOptions: {
      globals: {
        Request: "readonly",
        Response: "readonly",
        ReadableStream: "readonly",
        TextDecoder: "readonly",
        TextEncoder: "readonly",
        console: "readonly",
        fetch: "readonly",
      },
    },
    rules: {
      // HTTP status codes and fixture sizes are expected data, not policy limits.
      "no-restricted-syntax": "off",
      "@typescript-eslint/naming-convention": "off",
    },
  },
];
