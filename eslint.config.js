// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', 'docs/**', 'loadtest/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // The web app runs in the browser.
    files: ['apps/web/src/**'],
    languageOptions: { globals: globals.browser },
  },
  {
    // Platform time only (ADR-006): read the clock from @ph/platform so tests and scenarios can move it. The web
    // app shows the browser's time and never decides with it.
    files: ['**/*.ts'],
    ignores: [
      'packages/platform/src/clock.ts',
      'packages/platform/src/testing.ts',
      '**/*.test.ts',
      'apps/web/**',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message: 'Use the platform clock (clock.now()) instead of Date.now().',
        },
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: 'Use the platform clock (clock.now()) instead of new Date().',
        },
      ],
    },
  },
  prettier,
);
