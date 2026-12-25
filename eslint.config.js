import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Shared by every app and package. Legacy app/ and backend/ are not linted here.
export default tseslint.config(
  { ignores: ['**/dist/**', '**/coverage/**', '**/reports/**', '**/.venv/**', '**/node_modules/**', 'app/**', 'backend/**', 'services/**', '.claude/**', '**/public/mockServiceWorker.js', '**/test-results/**', '**/playwright-report/**', '**/src/api/schema.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The browser apps' security rules ("Security rules" in each app's README). The vendor portal holds
    // a vendor's token, the Vendors module an admin's vendor-api token, and Shazlo One an admin's
    // identity-api token and every module token, so the same rules apply to all three.
    files: ['apps/vendor-portal/src/**/*.{ts,tsx}', 'apps/vendor-admin/src/**/*.{ts,tsx}', 'apps/shazlo-one/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', '**/test/**'],
    rules: {
      // A token, password or e-mail in web storage can be read by any script on the page. The
      // access token stays in memory; the refresh token is an HttpOnly cookie.
      'no-restricted-globals': [
        'error',
        ...['localStorage', 'sessionStorage', 'indexedDB'].map((name) => ({
          name,
          message: 'The app must not use web storage: keep tokens in memory (see "Security rules" in its README).',
        })),
      ],
      'no-restricted-properties': [
        'error',
        ...['localStorage', 'sessionStorage', 'indexedDB'].flatMap((name) =>
          ['window', 'globalThis', 'self'].map((object) => ({
            object,
            property: name,
            message: 'The app must not use web storage: keep tokens in memory (see "Security rules" in its README).',
          })),
        ),
      ],
      // Never render a string as HTML: a vendor typed it, or a framed module sent it.
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'dangerouslySetInnerHTML is forbidden: what a vendor, an admin or a module sent must never be rendered as HTML.',
        },
        {
          selector: "Property[key.name='dangerouslySetInnerHTML']",
          message: 'dangerouslySetInnerHTML is forbidden: what a vendor, an admin or a module sent must never be rendered as HTML.',
        },
        {
          selector: "AssignmentExpression[left.property.name=/^(innerHTML|outerHTML)$/]",
          message: 'Do not assign HTML: what a vendor, an admin or a module sent must never be rendered as HTML.',
        },
        {
          selector: "MemberExpression[property.name='insertAdjacentHTML']",
          message: 'Do not insert HTML: what a vendor, an admin or a module sent must never be rendered as HTML.',
        },
      ],
      // A log line is where tokens and passwords leak. Errors may be reported; nothing else.
      'no-console': ['error', { allow: ['error'] }],
      'no-eval': 'error',
      'no-implied-eval': 'off',
      'no-new-func': 'error',
    },
  },
  {
    files: ['apps/*/scripts/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', URL: 'readonly' } },
  },
  { files: ['apps/**/*.tsx', 'packages/**/*.tsx'], ...reactHooks.configs.flat['recommended-latest'] },
  { rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' }] } },
  { files: ['test/**/*.js'], languageOptions: { globals: { structuredClone: 'readonly' } } },
  // #267: the shared pill's default words are the admin's. Seller screens use their own pill, which
  // names every status in the seller's words (apps/vendor-portal/src/copy/status.ts).
  {
    files: ['apps/vendor-portal/src/**/*.{ts,tsx}'],
    ignores: ['apps/vendor-portal/src/components/StatusPill.tsx', 'apps/vendor-portal/src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@shazlo/ui',
              importNames: ['StatusPill', 'statusPillLabel'],
              message: 'Use StatusPill from src/components/StatusPill, which shows the seller words for each status (#267).',
            },
          ],
        },
      ],
    },
  },
)
