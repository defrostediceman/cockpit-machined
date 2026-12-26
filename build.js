#!/usr/bin/env node
/* SPDX-License-Identifier: LGPL-2.1-or-later */

import child_process from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { sassPlugin } from 'esbuild-sass-plugin';

import { cockpitPoEsbuildPlugin } from './pkg/lib/cockpit-po-plugin.js';
import { cockpitRsyncEsbuildPlugin } from './pkg/lib/cockpit-rsync-plugin.js';
import { cleanPlugin } from './pkg/lib/esbuild-cleanup-plugin.js';
import { cockpitCompressPlugin } from './pkg/lib/esbuild-compress-plugin.js';

const srcdir = import.meta.dirname;
const useWasm = os.arch() !== 'x64';

const esbuild = await (async () => {
    try {
        // Try node_modules first for installs with devDependencies
        return (await import(useWasm ? 'esbuild-wasm' : 'esbuild')).default;
    } catch (e) {
        if (e.code !== 'ERR_MODULE_NOT_FOUND')
            throw e;

        // Fall back to distro package (e.g. Debian's /usr/lib/*/nodejs/esbuild)
        // Use createRequire to leverage Node's module resolution which searches system paths
        // Use require.resolve to find esbuild in system paths, then import it
        const require = createRequire(import.meta.url);
        return (await import(require.resolve('esbuild'))).default;
    }
})();

const production = process.env.NODE_ENV === 'production';
// List of directories to use when using import statements
const nodePaths = [`${srcdir}/pkg/lib`];

// Obtain package name from package.json
const packageJson = JSON.parse(fs.readFileSync(`${srcdir}/package.json`));

const parser = (await import('argparse')).default.ArgumentParser();
parser.add_argument('-o', '--outdir', { help: "base output directory", default: ".", metavar: "DIR" });
parser.add_argument('-r', '--rsync', { help: "rsync bundles to ssh target after build", metavar: "HOST" });
parser.add_argument('-w', '--watch', { action: 'store_true', help: "Enable watch mode", default: process.env.ESBUILD_WATCH === "true" });
const args = parser.parse_args();

const outdir = path.join(args.outdir, 'dist');
// the firewall's package
const nftablesOutdir = `${outdir}-nftables`;
// The package for image-based hosts.  Its pages have a directory and a manifest each, as Cockpit shows
// or hides all pages of a manifest together.
const imageOutdir = `${outdir}-image`;
const imagePages = ['extensions', 'system-image'];

if (args.rsync)
    process.env.RSYNC = args.rsync;

// The rsync plugin of pkg/lib uploads dist/ alone.  This uploads the
// other packages to the same host, next to that one.
function rsyncOthers() {
    const host = process.env.RSYNC || process.env.RSYNC_DEVEL;
    if (!host)
        return;
    const dir = process.env.RSYNC ? "/usr/local/share/cockpit/" : "~/.local/share/cockpit/";
    for (const [from, name] of [[nftablesOutdir, 'nftables'], ...imagePages.map(page => [`${imageOutdir}/${page}`, page])]) {
        const proc = child_process.spawn("rsync", ["--recursive", "--info=PROGRESS2", "--delete",
            `${from}/`, `${host}:${dir}${name}`], { stdio: "inherit" });
        proc.on('close', code => {
            if (code !== 0)
                process.exit(1);
        });
    }
}

function notifyEndPlugin() {
    return {
        name: 'notify-end',
        setup(build) {
            let startTime;

            build.onStart(() => {
                startTime = new Date();
            });

            build.onEnd(() => {
                const endTime = new Date();
                const timeStamp = endTime.toTimeString().split(' ')[0];
                console.log(`${timeStamp}: Build finished in ${endTime - startTime} ms`);
            });
        }
    };
}

// similar to fs.watch(), but recursively watches all subdirectories
function watch_dirs(dir, on_change) {
    const callback = (ev, dir, fname) => {
        // only listen for "change" events, as renames are noisy
        // ignore hidden files
        if (ev !== "change" || fname.startsWith('.')) {
            return;
        }
        on_change(path.join(dir, fname));
    };

    fs.watch(dir, {}, (ev, path) => callback(ev, dir, path));

    // watch all subdirectories in dir
    const d = fs.opendirSync(dir);
    let dirent;

    while ((dirent = d.readSync()) !== null) {
        if (dirent.isDirectory())
            watch_dirs(path.join(dir, dirent.name), on_change);
    }
    d.closeSync();
}

const context = await esbuild.context({
    ...!production ? { sourcemap: "linked" } : {},
    bundle: true,
    entryPoints: [`${srcdir}/src/index.js`, `${srcdir}/src/containers.js`, `${srcdir}/src/network.js`, `${srcdir}/src/extensions/extensions.js`, `${srcdir}/src/units.js`, `${srcdir}/src/backups.js`, `${srcdir}/src/system-image/system-image.js`, `${srcdir}/src/nftables/nftables.js`],
    // Allow external font files which live in ../../static/fonts
    external: ['*.woff', '*.woff2', '*.jpg', '*.svg', '../../assets*'],
    // Move all legal comments to a .LEGAL.txt file
    legalComments: 'external',
    loader: {
        ".js": "jsx",
        ".py": "text",
        ".sh": "text",
    },
    minify: production,
    nodePaths,
    outdir,
    metafile: true,
    target: ['es2020'],
    plugins: [
        cleanPlugin(),
        // Esbuild will only copy assets that are explicitly imported and used in the code.
        // Copy the other files here.
        {
            name: 'copy-assets',
            setup(build) {
                build.onEnd((output, _outputFiles) => {
                    if (output?.errors.length === 0) {
                        fs.copyFileSync(`${srcdir}/src/manifest.json`, `${outdir}/manifest.json`);
                        fs.copyFileSync(`${srcdir}/src/index.html`, `${outdir}/index.html`);
                        fs.copyFileSync(`${srcdir}/src/containers.html`, `${outdir}/containers.html`);
                        fs.copyFileSync(`${srcdir}/src/network.html`, `${outdir}/network.html`);
                        fs.copyFileSync(`${srcdir}/src/units.html`, `${outdir}/units.html`);
                        fs.copyFileSync(`${srcdir}/src/backups.html`, `${outdir}/backups.html`);
                    }
                });
            }
        },

        sassPlugin({
            loadPaths: [...nodePaths, `${srcdir}/node_modules`],
            filter: /\.scss/,
            quietDeps: true,
            silenceDeprecations: [
                "if-function" // https://github.com/patternfly/patternfly/issues/8077
            ],
        }),

        // Each package has catalogues of its own, from its own .po files:
        // the firewall's go into its directory, and move with it.  The
        // plugin keeps the options of a run in one place for all, so it
        // runs for one package after the other.
        {
            name: 'po',
            setup(build) {
                build.onEnd(output => {
                    for (const [podir, dir] of [['machined', outdir], ...imagePages.map(page => ['image', `${outdir}/${page}`]), ['nftables', `${outdir}/nftables`]]) {
                        cockpitPoEsbuildPlugin({ podir: `${srcdir}/po/${podir}` })
                                .setup({ initialOptions: { outdir: dir }, onEnd: callback => callback(output) });
                    }
                });
            }
        },
        ...production ? [cockpitCompressPlugin()] : [],
        // The firewall and the pages for image-based hosts are packages of
        // their own.  Once the files are all there, theirs move into
        // directories next to dist/, with their own manifests.
        {
            name: 'split-packages',
            setup(build) {
                build.onEnd(output => {
                    if (output?.errors.length !== 0)
                        return;
                    // its bundle is in a directory of dist/, named like the one in src/
                    fs.rmSync(nftablesOutdir, { recursive: true, force: true });
                    fs.renameSync(`${outdir}/nftables`, nftablesOutdir);
                    fs.copyFileSync(`${srcdir}/src/nftables/index.html`, `${nftablesOutdir}/index.html`);
                    fs.copyFileSync(`${srcdir}/src/nftables/manifest.json`, `${nftablesOutdir}/manifest.json`);
                    fs.rmSync(imageOutdir, { recursive: true, force: true });
                    fs.mkdirSync(imageOutdir);
                    for (const page of imagePages) {
                        fs.renameSync(`${outdir}/${page}`, `${imageOutdir}/${page}`);
                        fs.copyFileSync(`${srcdir}/src/${page}/index.html`, `${imageOutdir}/${page}/index.html`);
                        fs.copyFileSync(`${srcdir}/src/${page}/manifest.json`, `${imageOutdir}/${page}/manifest.json`);
                    }
                });
            }
        },
        // after the split, so that dist/ is uploaded without the others in it
        cockpitRsyncEsbuildPlugin({ dest: packageJson.name }),
        {
            name: 'rsync-others',
            setup(build) {
                build.onEnd(output => {
                    if (output?.errors.length === 0)
                        rsyncOthers();
                });
            }
        },
        notifyEndPlugin(),
    ]
});

try {
    const result = await context.rebuild();

    // skip metafile and runtime module calculation in watch mode
    if (!args.watch) {
        fs.writeFileSync(`${args.outdir}/metafile.json`, JSON.stringify(result.metafile));

        // Extract bundled npm packages for dependency tracking, for each of
        // the packages: the firewall's bundle is the one in nftables/
        const bundledPackages = { '': new Set(), '-nftables': new Set(), '-image': new Set() };
        for (const [output, info] of Object.entries(result.metafile.outputs)) {
            const [page] = path.relative(outdir, output).split('/');
            const suffix = page == 'nftables' ? '-nftables' : imagePages.includes(page) ? '-image' : '';
            for (const inputPath of Object.keys(info.inputs)) {
                const rel = path.relative(srcdir, inputPath);
                // Match paths like node_modules/package-name/ or node_modules/@scope/package-name/
                const match = rel.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)\//);
                if (match)
                    bundledPackages[suffix].add(match[1]);
            }
        }

        // Look up versions from package-lock.json and output simple format
        const packageLock = JSON.parse(fs.readFileSync(`${srcdir}/package-lock.json`, 'utf8'));
        for (const [suffix, packages] of Object.entries(bundledPackages)) {
            const deps = [];
            for (const pkgName of Array.from(packages).sort()) {
                const lockKey = `node_modules/${pkgName}`;
                const pkgInfo = packageLock.packages?.[lockKey];
                if (pkgInfo?.version)
                    deps.push(`${pkgName} ${pkgInfo.version}`);
                else
                    console.error(`Warning: Could not find version for ${pkgName}`);
            }
            fs.writeFileSync(`${args.outdir}/runtime-npm-modules${suffix}.txt`, deps.join('\n') + '\n');
        }
    }
} catch (e) {
    // esbuild has printed its own errors
    if (!e.errors)
        console.error(e);
    if (!args.watch)
        process.exit(1);
    // ignore errors in watch mode
}

if (args.watch) {
    const on_change = async path => {
        console.log("change detected:", path);
        await context.cancel();

        try {
            await context.rebuild();
        } catch (e) {} // ignore in watch mode
    };

    watch_dirs(`${srcdir}/src`, on_change);

    // wait forever until Control-C
    await new Promise(() => {});
}

context.dispose();
