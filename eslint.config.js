import js from '@eslint/js';
import typescript from '@typescript-eslint/eslint-plugin';
import typescriptParser from '@typescript-eslint/parser';
import globals from 'globals';

import tseslint from 'typescript-eslint';

export default [
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        files: ['**/*.{js,ts,tsx,vue}', 'static/game-tools/**/*.cjs'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'commonjs',
            parser: typescriptParser,
            parserOptions: {
                ecmaFeatures: {
                    modules: false,
                },
            },
            globals: {
                ...globals.node,
                ...globals.commonjs,
                Atomics: 'readonly',
                SharedArrayBuffer: 'readonly',
                EditorExtends: 'readonly',
                cc: 'readonly',
                ccm: 'readonly',
                globalThis: 'readonly',
                // 项目特定的全局类型
                NodeJS: 'readonly',
                UUID: 'readonly',
                FilePath: 'readonly',
                MTime: 'readonly',
            },
        },
        plugins: {
            '@typescript-eslint': typescript,
        },
        rules: {
            // 引号规则 - 强制使用单引号
            quotes: ['error', 'single', { 
                avoidEscape: true,
                allowTemplateLiterals: true,
            }],
            'quote-props': ['error', 'as-needed', {
                keywords: false,
                unnecessary: true,
                numbers: false
              }],
            // 其他常用规则
            semi: ['error', 'always'],
            'no-unused-vars': 'off', // 关闭基础规则，使用 TypeScript 版本
            '@typescript-eslint/no-unused-vars': ['warn', { 
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_' 
            }],
            'no-console': 'off',
            'prefer-const': 'error',
            'no-var': 'error',
            'no-empty': ['warn', { 
                allowEmptyCatch: true 
            }], // 允许空的 catch 块
            
            // TypeScript 特定规则，确保语言服务正常工作
            '@typescript-eslint/no-unused-imports': 'off',
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/ban-ts-comment': 'off',
            '@typescript-eslint/no-require-imports': 'off',
            '@typescript-eslint/no-var-requires': 'off',
            // 允许重复的全局变量定义（当从模块导入时）
            'no-redeclare': 'off',
        },
    },
    {
        files: ['**/*.test.{js,ts}', '**/*.spec.{js,ts}', '**/test/**/*.{js,ts}'],
        languageOptions: {
            globals: {
                ...globals.jest,
                ...globals.node,
                ...globals.commonjs,
                ...globals.es2022,
                jest: 'readonly',
            },
        },
        rules: {
            'no-console': 'off', // 测试文件中允许 console
        },
    },
    {
        files: ['**/*.d.ts'],
        rules: {
            '@typescript-eslint/no-unused-vars': 'off',
            '@typescript-eslint/no-unsafe-function-type': 'off',
            '@typescript-eslint/no-empty-object-type': 'off',
            '@typescript-eslint/ban-types': 'off',
            '@typescript-eslint/no-duplicate-enum-values': 'off',
        },
    },
    {
        files: ['packages/cocos-cli-types/*.d.ts'],
        rules: {
            // Generated ambient declarations preserve mutable namespace members
            // and path references that load the engine's global augmentations.
            'no-var': 'off',
            '@typescript-eslint/triple-slash-reference': 'off',
        },
    },
    {
        ignores: [
            'dist/**',
            'node_modules/**',
            'build/**',
            'coverage/**',
            '*.min.js',
            '*.bundle.js',
            'packages/cocos-cli-types/cc.d.ts',
            'packages/cocos-cli-types/cc.editor.d.ts',
        ],
    },
];
