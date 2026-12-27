import js from '@eslint/js';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import neostandard from 'neostandard';
import tseslint from 'typescript-eslint';

export default [
    { ignores: ['dist/', 'dist-nftables/', 'dist-image/', 'dist-storage/', 'node_modules/', 'pkg/', 'test/common/', 'tmp/', '**/node_modules/'] },
    js.configs.recommended,
    ...neostandard({ semi: true, ts: true }),
    react.configs.flat.recommended,
    jsxA11y.flatConfigs.recommended,
    {
        plugins: { 'react-hooks': reactHooks },
        languageOptions: { globals: { ...globals.browser } },
        settings: { react: { version: 'detect' } },
        rules: {
            ...reactHooks.configs.recommended.rules,
            '@stylistic/indent': ['error', 4, {
                SwitchCase: 0,
                ObjectExpression: 'first',
                CallExpression: { arguments: 'first' },
                MemberExpression: 2,
                ignoredNodes: ['JSXAttribute'],
            }],
            '@stylistic/jsx-indent-props': 'off',
            '@stylistic/semi': ['error', 'always', { omitLastInOneLineBlock: true }],
            '@stylistic/newline-per-chained-call': ['error', { ignoreChainWithDepth: 2 }],
            '@stylistic/lines-between-class-members': ['error', 'always', { exceptAfterSingleLine: true }],
            'prefer-promise-reject-errors': ['error', { allowEmptyReject: true }],
            'no-var': 'error',
            'no-undef': 'error',
            camelcase: 'off',
            curly: 'off',
            eqeqeq: 'off',
            'no-console': 'off',
            '@stylistic/comma-dangle': 'off',
            '@stylistic/jsx-quotes': 'off',
            '@stylistic/quotes': 'off',
            '@stylistic/space-before-function-paren': 'off',
            '@stylistic/jsx-curly-spacing': 'off',
            '@stylistic/jsx-closing-bracket-location': 'off',
            '@stylistic/jsx-closing-tag-location': 'off',
            '@stylistic/jsx-first-prop-new-line': 'off',
            '@stylistic/jsx-curly-newline': 'off',
            'react/prop-types': 'off',
            'react/jsx-no-useless-fragment': 'error',
            'jsx-a11y/anchor-is-valid': 'off',
        },
    },
    ...tseslint.configs.recommended.map(config => ({ ...config, files: ['**/*.ts', '**/*.tsx'] })),
    {
        files: ['**/*.ts', '**/*.tsx'],
        languageOptions: { parserOptions: { project: ['./tsconfig.json'] } },
        rules: { 'no-undef': 'off' },
    },
    {
        files: ['test/**', 'build.js', 'eslint.config.mjs'],
        languageOptions: { globals: { ...globals.node } },
    },
    {
        files: ['test/browser/**'],
        rules: { '@stylistic/newline-per-chained-call': 'off' },
    },
    {
        files: ['src/nftables/**', 'src/shared/**'],
        rules: {
            'no-restricted-imports': ['error', {
                patterns: [{
                    group: ['../machinedApi/*', '../components/*', '../containers/*', '../network/*',
                        '../helpers*', '../state*', '../types*', '../app*'],
                    message: 'cockpit-nftables stands on its own: only what is in src/nftables and src/shared, and what nft and the kernel say.',
                }],
            }],
        },
    },
];
