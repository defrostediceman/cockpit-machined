# Development

## Dependencies

```sh
sudo dnf install gettext git-core golang just nodejs npm podman
```

`just check` and the release recipes need only podman. They run in the image
that `packaging/Containerfile` pins.

## Build

```sh
just build
```

This fetches Cockpit's shared libraries into `pkg/lib`, installs the npm
modules at the versions in `package-lock.json`, and builds `dist/`,
`dist-storage/`, `dist-image/` and `dist-nftables/`, and with `just programs` the
Go programs of `programs/` into `bin/`. The first run needs the network.

## Run from the checkout

```sh
just devel-install
```

This links both builds into `~/.local/share/cockpit`. Rebuild and reload the
page to see changes. `just devel-uninstall` removes the links. The firewall
unit and the programs are not installed this way.

`just watch` rebuilds on every change. To upload to another host as well:

```sh
RSYNC=HOST just watch
RSYNC_DEVEL=HOST just watch
```

`RSYNC` uploads to `/usr/local/share/cockpit` and `RSYNC_DEVEL` to
`~/.local/share/cockpit` on that host.

## npm modules

`just deps` runs `npm ci`. To add or update a module, edit `package.json`,
run `npm install --ignore-scripts` and commit `package-lock.json` with it.

## Code checks

| Command | Checks |
| --- | --- |
| `npm run eslint` | TypeScript and JavaScript, config in `eslint.config.mjs` |
| `npm run stylelint` | SCSS, config in `.stylelintrc.json` |
| `test/common/typecheck` | TypeScript over `src/`, config in `tsconfig.json`. `test/common` comes with `just build` |
| `gofmt -l programs`, `go vet -C programs ./...` | Go |
| `just unit` | Unit tests |
| `just check` | All of the above, codespell and a production build, in a container |

`npm run eslint:fix` and `npm run stylelint:fix` fix what they can.

The code is TypeScript in strict mode. ESLint uses
[neostandard](https://github.com/neostandard/neostandard) and
typescript-eslint, with 4-space indents and semicolons.

## Commits

Commit titles follow [Conventional Commits](https://www.conventionalcommits.org/).
`just commitlint` checks the commits since `origin/main` with the shared
config of [defrostediceman/actions](https://github.com/defrostediceman/actions);
pull requests check their title, which becomes the squashed commit. The type decides the
release, see [releases.md](releases.md).

## Translations

The pages are in English only for now. Each package has its own catalogue.

- `just pot` writes `po/machined.pot`, `po/image.pot` and `po/nftables.pot`
  from the last build.
- Add a language with
  `msginit -l LANG -i po/PACKAGE.pot -o po/PACKAGE/LANG.po`.
- `just update-po` merges new strings into the existing `.po` files.

The build turns the `.po` files into `po.LANG.js` in the directory of each
page.

## Debugging

- An empty directory in `/var/lib/machines`, or an empty `.raw` file, counts
  as an image:

  ```sh
  sudo mkdir /var/lib/machines/test1
  sudo truncate -s 1G /var/lib/machines/test2.raw
  ```

- What the page sees:

  ```sh
  busctl call org.freedesktop.machine1 /org/freedesktop/machine1 org.freedesktop.machine1.Manager ListMachines
  busctl call org.freedesktop.machine1 /org/freedesktop/machine1 org.freedesktop.machine1.Manager ListImages
  ```

- Log the page's D-Bus calls: run `window.debugging = "machined"` in the
  browser console of the page's frame.
