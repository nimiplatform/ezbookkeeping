import fs from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'node:url';

import { type UserConfig, type Plugin, defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import vuetify from 'vite-plugin-vuetify';
import { minify } from 'terser';
import git from 'git-rev-sync';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

import packageFile from './package.json' with { type: 'json' };
import contributorsFile from './contributors.json' with { type: 'json' };
import thirdPartyLicenseFile from './third-party-dependencies.json' with { type: 'json' };

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));
const SRC_DIR = resolve(REPO_ROOT, './src');
const PUBLIC_DIR = resolve(REPO_ROOT, './public');
const BUILD_DIR = resolve(REPO_ROOT, './dist/renderer');

function resolveGitShortHash(): string {
    try {
        return git.short();
    } catch {
        return 'nimi';
    }
}

function minifyWorkerWithTerser(): Plugin {
    const minifyOptionsHash = `terser-${packageFile.devDependencies.terser}-compress-mangle-no-comments`;

    return {
        name: 'minify-worker-with-terser',
        apply: 'build',
        augmentChunkHash(): string {
            return minifyOptionsHash;
        },
        generateBundle(_, bundle): Promise<void> {
            const minifyPromises: Promise<void>[] = [];

            for (const output of Object.values(bundle)) {
                if (output.type !== 'chunk') {
                    continue;
                }

                minifyPromises.push(minify(output.code, {
                    compress: true,
                    format: {
                        comments: false
                    },
                    mangle: true
                }).then(result => {
                    if (!result.code) {
                        throw new Error(`Terser failed to minify worker ${output.fileName}.`);
                    }

                    output.code = result.code;
                    output.map = null;
                }));
            }

            return Promise.all(minifyPromises).then(() => undefined);
        }
    };
}

export default defineConfig(() => {
    const licenseContent = fs.readFileSync(resolve(REPO_ROOT, './LICENSE'), { encoding: 'utf-8' });
    const buildUnixTime = process.env['buildUnixTime'] || '';

    const options: UserConfig = {
        root: SRC_DIR,
        publicDir: PUBLIC_DIR,
        base: './',
        cacheDir: resolve(REPO_ROOT, '.vite'),
        define: {
            __EZBOOKKEEPING_IS_PRODUCTION__: process.env['NODE_ENV'] === 'production',
            __EZBOOKKEEPING_VERSION__: JSON.stringify(packageFile.version),
            __EZBOOKKEEPING_BUILD_UNIX_TIME__: JSON.stringify(buildUnixTime),
            __EZBOOKKEEPING_BUILD_COMMIT_HASH__: JSON.stringify(resolveGitShortHash()),
            __EZBOOKKEEPING_CONTRIBUTORS__: JSON.stringify(contributorsFile),
            __EZBOOKKEEPING_LICENSE__: JSON.stringify(licenseContent),
            __EZBOOKKEEPING_THIRD_PARTY_LICENSES__: JSON.stringify(thirdPartyLicenseFile)
        },
        plugins: [
            nimiAppVitePlugin({ root: REPO_ROOT }),
            vue({
                template: {
                    compilerOptions: {
                        isCustomElement: tag => tag.includes('swiper-') || tag === 'nimi-shell' || tag === 'nimi-model-pill'
                    }
                }
            }),
            vuetify({
                styles: {
                    configFile: 'styles/desktop/settings.scss'
                }
            })
        ],
        worker: {
            plugins: () => [
                minifyWorkerWithTerser()
            ],
            rolldownOptions: {
                output: {
                    chunkFileNames: 'js/[name]-[hash].js',
                    entryFileNames: chunkInfo => {
                        if (chunkInfo.name === 'editor.worker') {
                            return 'js/sw.monaco-editor-[hash].js';
                        } else if (chunkInfo.name === 'ts.worker') {
                            return 'js/sw.monaco-editor-lang-ts-[hash].js';
                        }

                        return 'js/[name]-[hash].js';
                    }
                }
            }
        },
        build: {
            target: [
                'chrome119',
                'edge119',
                'firefox128',
                'safari16.4'
            ],
            minify: 'terser',
            outDir: BUILD_DIR,
            sourcemap: false,
            assetsInlineLimit: 0,
            emptyOutDir: true,
            rolldownOptions: {
                input: {
                    index: resolve(SRC_DIR, 'index.html')
                },
                output: {
                    assetFileNames: assetInfo => {
                        const fileExt = assetInfo.names[0]?.split('.')[1];

                        if (!fileExt) {
                            throw new Error('Invalid asset file name.');
                        }

                        let assetType = fileExt;

                        if (/png|jpe?g|gif|tiff|bmp|ico/i.test(fileExt)) {
                            assetType = 'img';
                        } else if (/ttf|woff|woff2|svg|eot/i.test(fileExt)) {
                            assetType = 'fonts';
                        }

                        return `${assetType}/[name]-[hash][extname]`;
                    },
                    chunkFileNames: chunkInfo => {
                        if (chunkInfo.facadeModuleId && /[\\/]src[\\/]locales[\\/][^\\/]+\.json$/i.test(chunkInfo.facadeModuleId)) {
                            return 'js/locale-[name]-[hash].js';
                        }

                        return 'js/[name]-[hash].js';
                    },
                    entryFileNames: 'js/[name]-[hash].js',
                    codeSplitting: {
                        includeDependenciesRecursively: false,
                        groups: [
                            {
                                name: 'leaflet',
                                test: /[\\/]node_modules[\\/]leaflet[\\/]/i
                            },
                            {
                                name: 'moment',
                                test: /[\\/]node_modules[\\/](moment|moment-timezone)[\\/]/i
                            },
                            {
                                name: 'echarts',
                                test: /[\\/]node_modules[\\/](echarts|zrender|tslib|resize-detector)[\\/]/i
                            },
                            {
                                name: 'ua-parser',
                                test: /[\\/]node_modules[\\/]ua-parser-js[\\/]/i
                            },
                            {
                                name: 'chardet',
                                test: /[\\/]node_modules[\\/]chardet[\\/]/i
                            },
                            {
                                name: 'monaco-editor',
                                test: /[\\/]node_modules[\\/](monaco-editor|monaco-editor-core)[\\/]/i
                            },
                            {
                                name: 'vendor-desktop',
                                test: id => {
                                    if (/[\\/]node_modules[\\/](vuetify|vue-router|vue3-perfect-scrollbar|perfect-scrollbar|vuedraggable|sortablejs|@mdi.*)[\\/]/i.test(id)) {
                                        return true;
                                    } else if (/[\\/]node_modules[\\/]vue-echarts[\\/]/i.test(id)) {
                                        return true;
                                    } else if (/plugin-vuetify:/i.test(id)) {
                                        return true;
                                    } else {
                                        return false;
                                    }
                                }
                            },
                            {
                                name: 'vendor-common',
                                test: /[\\/]node_modules[\\/]/i
                            },
                            {
                                name: 'common',
                                test: id => {
                                    if (/[\\/]src[\\/](core|consts|models|stores)[\\/]/i.test(id)) {
                                        return true;
                                    } else if (/[\\/]src[\\/]lib[\\/](map[\\/]|ui[\\/]common|calendar[\\/]|[a-zA-Z0-9-_]+\.(js|ts))/i.test(id)) {
                                        return true;
                                    } else if (/[\\/]src[\\/]components[\\/](base|common)[\\/]/i.test(id)) {
                                        return true;
                                    } else if (/[\\/]src[\\/]views[\\/]base[\\/]/i.test(id)) {
                                        return true;
                                    } else if (/[\\/]src[\\/]locales[\\/](helpers|index)\.(js|ts)/i.test(id)) {
                                        return true;
                                    } else {
                                        return false;
                                    }
                                }
                            }
                        ]
                    }
                },
                treeshake: false
            },
        },
        resolve: {
            alias: {
                '@': SRC_DIR,
            },
        },
        server: {
            host: '127.0.0.1',
            port: 4425,
            strictPort: true,
        },
    };

    return options;
});
