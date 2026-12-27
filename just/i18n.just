[group('i18n')]
pot: build cockpit-lib
    #!/usr/bin/env bash
    set -euo pipefail
    echo "po/machined.pot, po/image.pot and po/nftables.pot: each package has a catalogue of its own, po/PACKAGE/LANG.po"
    declare -A html=([machined]="src/index.html src/containers.html src/network.html src/units.html src/backups.html src/storage/index.html" [image]="src/extensions/index.html src/system-image/index.html" [nftables]="src/nftables/index.html")
    declare -A manifest=([machined]="src/manifest.json src/storage/manifest.json" [image]="src/extensions/manifest.json src/system-image/manifest.json" [nftables]=src/nftables/manifest.json)
    declare -A metainfo=([machined]={{ metainfo_machined }} [image]={{ metainfo_image }} [nftables]={{ metainfo_nftables }})
    mkdir -p po
    for p in machined image nftables; do
        mapfile -t sources < <(node -e '
            const meta = JSON.parse(require("fs").readFileSync("metafile.json", "utf8"));
            const files = new Set();
            for (const [output, info] of Object.entries(meta.outputs))
                if ((/^dist\/(nftables|extensions|system-image)\//.exec(output)?.[1] ?? "machined").replace(/^(extensions|system-image)$/, "image") == process.argv[1])
                    for (const input of Object.keys(info.inputs))
                        if (/^(src|pkg\/lib)\/.*\.[jt]sx?$/.test(input)) files.add(input);
            console.log([...files].sort().join("\n"))' "$p")
        xgettext --output=- --language=C --keyword= \
            --keyword=_:1,1t --keyword=_:1c,2,2t --keyword=C_:1c,2 \
            --keyword=N_ --keyword=NC_:1c,2 \
            --keyword=gettext:1,1t --keyword=gettext:1c,2,2t \
            --keyword=ngettext:1,2,3t --keyword=ngettext:1c,2,3,4t \
            --keyword=gettextCatalog.getString:1,3c --keyword=gettextCatalog.getPlural:2,3,4c \
            --from-code=UTF-8 "${sources[@]}" | sed '/^#/ s/, c-format//; s/charset=CHARSET/charset=UTF-8/g' > "po/$p.js.pot"
        pkg/lib/html2po -o "po/$p.html.pot" ${html[$p]}
        pkg/lib/manifest2po -o "po/$p.manifest.pot" ${manifest[$p]}
        xgettext --output="po/$p.metainfo.pot" "${metainfo[$p]}"
        sed -i 's/charset=CHARSET/charset=UTF-8/g' "po/$p.metainfo.pot"
        xgettext --package-name="cockpit-$p" --output="po/$p.pot" po/$p.{html,js,manifest,metainfo}.pot
        rm -f po/$p.{html,js,manifest,metainfo}.pot
    done

[group('i18n')]
update-po: pot
    #!/usr/bin/env bash
    set -euo pipefail
    shopt -s nullglob
    for p in machined image nftables; do
        for f in po/$p/*.po; do msgmerge --update --backup=none "$f" "po/$p.pot"; done
    done
