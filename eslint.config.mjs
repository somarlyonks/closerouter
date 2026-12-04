// @ts-check

import configs from '@somarlyonks/eslint'

export default [
    {ignores: ['**/*.html.ts', '**/*.json.ts', 'dist/**', '**/.scriptc/**']},
    ...configs,
    {
        rules: {
            'eslint-plugin-no-null/no-null': 'off',
        },
    },
]
