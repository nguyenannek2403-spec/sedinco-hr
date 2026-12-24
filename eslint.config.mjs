// Minimal ESLint 9 flat config for Sedinco HR (zero extra npm devDependencies).
// Focuses on real bugs and security footguns across backend & frontend without style churn.

const baseRules = {
    'no-undef': 'error',
    'no-unreachable': 'error',
    'no-dupe-keys': 'error',
    'no-eval': 'error',
    'no-implied-eval': 'error',
    'no-new-func': 'error',
    'no-constant-condition': ['error', { checkLoops: false }],
    'no-empty': ['error', { allowEmptyCatch: false }],
    'no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_'
    }],
    'eqeqeq': ['warn', 'smart']
};

const nodeGlobals = {
    AbortController: 'readonly',
    Buffer: 'readonly',
    Intl: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
    __dirname: 'readonly',
    __filename: 'readonly',
    clearInterval: 'readonly',
    clearTimeout: 'readonly',
    console: 'readonly',
    exports: 'writable',
    fetch: 'readonly',
    global: 'readonly',
    module: 'writable',
    process: 'readonly',
    queueMicrotask: 'readonly',
    require: 'readonly',
    setInterval: 'readonly',
    setTimeout: 'readonly'
};

const browserGlobals = {
    AbortController: 'readonly',
    Blob: 'readonly',
    CustomEvent: 'readonly',
    Event: 'readonly',
    File: 'readonly',
    FileReader: 'readonly',
    FormData: 'readonly',
    Headers: 'readonly',
    Image: 'readonly',
    IntersectionObserver: 'readonly',
    Intl: 'readonly',
    MutationObserver: 'readonly',
    Request: 'readonly',
    ResizeObserver: 'readonly',
    Response: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    WebSocket: 'readonly',
    atob: 'readonly',
    btoa: 'readonly',
    cancelAnimationFrame: 'readonly',
    clearInterval: 'readonly',
    clearTimeout: 'readonly',
    console: 'readonly',
    crypto: 'readonly',
    document: 'readonly',
    fetch: 'readonly',
    history: 'readonly',
    localStorage: 'readonly',
    location: 'readonly',
    matchMedia: 'readonly',
    navigator: 'readonly',
    requestAnimationFrame: 'readonly',
    sessionStorage: 'readonly',
    setInterval: 'readonly',
    setTimeout: 'readonly',
    structuredClone: 'readonly',
    window: 'readonly'
};

export default [
    {
        ignores: [
            '**/node_modules/**',
            '**/www/**',
            '**/dist/**',
            'backups/**',
            'reports/**',
            'docs/**',
            'AI-ENGINEERING-FACTORY/**',
            '.project-intelligence/**',
            '.superpowers/**'
        ]
    },
    {
        files: [
            'sedinco_backend/server.js',
            'sedinco_backend/src/**/*.js',
            'sedinco_backend/scripts/**/*.js'
        ],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'commonjs',
            globals: nodeGlobals
        },
        rules: baseRules
    },
    {
        files: ['zalo-miniapp-frontend/src/**/*.{js,jsx}'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            parserOptions: {
                ecmaFeatures: {
                    jsx: true
                }
            },
            globals: browserGlobals
        },
        rules: baseRules
    }
];
