set shell := ["bash", "-euo", "pipefail", "-c"]
set positional-arguments

import 'just/build.just'
import 'just/ci.just'
import 'just/i18n.just'
import 'just/install.just'
import 'just/package.just'
import 'just/release.just'
import 'just/test.just'
import 'just/vm.just'

root := justfile_directory()
name := "cockpit-machined"
version := `if t=$(git describe 2>/dev/null); then echo "${t#v}" | tr - .; elif [ -s .release ]; then sed -n 1p .release; else echo 0; fi`
release_date := `if git rev-parse -q --verify HEAD >/dev/null 2>&1; then git show -s --format=%cs HEAD; elif [ -s .release ]; then sed -n 2p .release; fi`
spec := name + ".spec"
metainfo_machined := "io.github.defrostediceman.cockpit_machined.metainfo.xml"
metainfo_image := "io.github.defrostediceman.cockpit_image.metainfo.xml"
metainfo_nftables := "io.github.defrostediceman.cockpit_nftables.metainfo.xml"

[private]
default:
    @just --list
