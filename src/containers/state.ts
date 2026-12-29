/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import cockpit from 'cockpit';
import { EventEmitter } from 'cockpit/event';

import type { Machine } from '../types';
import { appState } from '../state';
import { errorMessage } from '../helpers';
import {
    type ContainerStore, type DownloadSupport, type HostDownload, type ImageVerification,
    cancelDownload, downloadFailure, emptyStore, forgetDownload, imageNameFor, isContainer, isImage, readContainerStore, readDownloads,
    readDownloadSupport, readLayeredSizes, startDownload, validateContainerName,
} from '../machinedApi/containers';

const _ = cockpit.gettext;

interface ContainerStateEvents {
    changed: () => void,
}

/* A download that runs or waits for its turn, on the host: it goes on when
 * the page is closed, and is there again when it is opened
 */
export interface PendingDownload {
    name: string;
    source: string;
    /* The last thing that it said; empty while it waits */
    progress: string;
    /* Cancel was clicked */
    cancelled: boolean;
}

/* How often to look at the downloads, while there are some and otherwise */
const DOWNLOAD_POLL = 1000;
const IDLE_POLL = 10000;

/* What the page for containers knows on top of the machines of appState:
 * the settings files, and the downloads that are running.
 */
class ContainerState extends EventEmitter<ContainerStateEvents> {
    store: ContainerStore = emptyStore();
    loaded = false;
    /* Did the last read of the files work?  The store keeps what an earlier
     * one found, to be shown, but nothing is deleted on its word alone.
     */
    #fresh = false;
    /* Total memory of the host in bytes, for the share that a container uses */
    memTotal = 0;
    /* The images that are being downloaded, in the order in which they run */
    downloads: PendingDownload[] = [];
    /* Started here and not on the host's list yet */
    #starting = new Set<string>();
    /* Who wants to know why a download failed, in place of a notification */
    #failures = new Map<string, (detail: string) => void>();
    /* What the systemd of the host can download; null until it has been asked */
    support: DownloadSupport | null = null;

    /* Bytes of the layered images, which machined does not measure */
    sizes: Record<string, number> = {};
    #measured = "";

    /* Measuring reads a lot, so only do it when there is something new */
    async #measure() {
        const names = this.images().filter(i => i.connectionName == "system" && i.image?.type == "mstack")
                .map(i => i.name)
                .sort();
        if (names.join("/") == this.#measured)
            return;
        this.#measured = names.join("/");
        this.sizes = await readLayeredSizes(names);
        this.emit("changed");
    }

    imageSize(image: Machine): number | null {
        return image.image?.usage ?? (image.connectionName == "system" ? this.sizes[image.name] ?? null : null);
    }

    #reading: Promise<void> | null = null;
    #again = false;

    refresh(): Promise<void> {
        if (this.#reading) {
            this.#again = true;
            return this.#reading;
        }
        const doit = async () => {
            try {
                do {
                    this.#again = false;
                    const store = await readContainerStore();
                    this.#fresh = store.readable;
                    // a read that fails after one that worked says nothing new
                    if (store.readable || !this.store.readable)
                        this.store = store;
                    this.loaded = true;
                    this.emit("changed");
                    await this.#measure();
                } while (this.#again);
            } catch (ex) {
                this.#fresh = false;
                console.warn("Failed to read the settings of containers:", errorMessage(ex));
            } finally {
                // whatever happened, the next refresh reads again
                this.#reading = null;
            }
        };
        this.#reading = doit();
        return this.#reading;
    }

    /* Read the files again, and what machined knows */
    async refreshAll(): Promise<void> {
        await Promise.all([this.refresh(), appState.refresh("system")]);
    }

    #initialized = false;

    init() {
        if (this.#initialized)
            return;
        this.#initialized = true;

        // the list of machines changes whenever something worth a look happened
        appState.on("changed", () => { this.refresh() });
        this.refresh();

        this.#pollDownloads();

        readDownloadSupport().then(support => {
            this.support = support;
            this.emit("changed");
        }, () => null);

        cockpit.file("/proc/meminfo").read()
                .then(content => {
                    const match = content?.match(/MemTotal:\s+(\d+)/);
                    if (match)
                        this.memTotal = Number(match[1]) * 1024;
                })
                .catch(() => null);
    }

    containers(): Machine[] {
        return appState.listedMachines().filter(m => isContainer(m, this.store));
    }

    images(): Machine[] {
        return appState.listedMachines().filter(m => isImage(m, this.store));
    }

    /* The containers that were made from an image */
    usedBy(image: Machine): Machine[] {
        if (image.connectionName != "system")
            return [];
        return this.containers().filter(c =>
            c.connectionName == "system" && this.store.containers[c.name]?.image == image.name);
    }

    /* What "Prune unused images" deletes: the images that this page
     * downloaded and that no container was made from.  Any other tree in
     * /var/lib/machines is an image here as well, and may be anything to
     * whoever put it there.  It is used by any container whose settings say
     * so, whether machined lists that one or not.  Only the last read of the
     * files counts, and nothing that is being downloaded is pruned.
     */
    prunable(image: Machine): boolean {
        return image.connectionName == "system" && this.#fresh && !!this.store.sources[image.name] &&
            !this.isDownloading(image.name) &&
            !Object.values(this.store.containers).some(c => c.image == image.name) && this.usedBy(image).length == 0;
    }

    isDownloading(name: string): boolean {
        return this.#starting.has(name) || this.downloads.some(d => d.name == name);
    }

    #polling = false;

    /* Look at the downloads of the host now and then, as long as the page is
     * open; a download that started in another session turns up as well.
     */
    async #pollDownloads() {
        if (this.#polling)
            return;
        this.#polling = true;
        try {
            await this.readDownloads();
        } finally {
            this.#polling = false;
            this.#timer = window.setTimeout(() => this.#pollDownloads(), this.downloads.length ? DOWNLOAD_POLL : IDLE_POLL);
        }
    }

    #timer: number | undefined;

    /* What the host says about the downloads.  One that has ended is taken
     * off its list here, and its failure told, by the one session that gets
     * to take it.
     */
    async readDownloads() {
        const host = await readDownloads();
        const running: HostDownload[] = [];
        let ended = false;
        for (const download of host) {
            if (download.state == "running") {
                running.push(download);
                continue;
            }
            if (!await forgetDownload(download.name))
                continue;
            ended = true;
            const failure = downloadFailure(download);
            if (failure)
                this.#failed(download.name, download.source, failure);
        }
        // the host lists them by name: the ones known here keep their place
        const known = this.downloads.map(d => d.name);
        const order = (d: HostDownload) => { const i = known.indexOf(d.name); return i < 0 ? known.length : i };
        const next = running.sort((a, b) => order(a) - order(b)).map(d => {
            const before = this.downloads.find(p => p.name == d.name);
            return { name: d.name, source: d.source, progress: d.output[d.output.length - 1] ?? "", cancelled: before?.cancelled ?? false };
        });
        const changed = JSON.stringify(next) != JSON.stringify(this.downloads);
        const idle = this.downloads.length == 0;
        this.downloads = next;
        // the next look was far off while there were none
        if (idle && next.length && !this.#polling && this.#timer !== undefined) {
            window.clearTimeout(this.#timer);
            this.#timer = window.setTimeout(() => this.#pollDownloads(), DOWNLOAD_POLL);
        }
        if (changed)
            this.emit("changed");
        if (ended) {
            this.#measured = "";
            await this.refreshAll();
        }
    }

    /* Start a download on the host.  They run one at a time there: they
     * share layers, and what one has not linked to yet looks unused to the
     * other.  False when an image of that name is being downloaded already,
     * and nothing was started.
     */
    pull(source: string, name: string, verify: ImageVerification, again = false): boolean {
        if (this.isDownloading(name))
            return false;
        this.#starting.add(name);
        this.emit("changed");
        this.#start(source, name, verify, again).finally(() => {
            this.#starting.delete(name);
            this.emit("changed");
        });
        return true;
    }

    async #start(source: string, name: string, verify: ImageVerification, again: boolean) {
        try {
            if (again && !await this.#stillTheSame(name, source))
                throw new Error(cockpit.format(_("$0 is no longer the image that was downloaded from $1."), name, source));
            await startDownload(source, name, verify, again);
        } catch (ex) {
            this.#failed(name, source, errorMessage(ex));
        }
        await this.readDownloads();
    }

    #failed(name: string, source: string, detail: string) {
        const tell = this.#failures.get(name);
        if (tell)
            tell(detail);
        else
            appState.addNotification({ text: cockpit.format(_("Image $0 could not be downloaded"), source), detail });
    }

    /* The image of a source: the one that was downloaded from there already,
     * or a new one, once it is here.  Its name is free, and not "reserved".
     */
    async fetch(source: string, reserved: string, onName: (name: string) => void): Promise<Machine> {
        const find = () => this.images().find(i => i.connectionName == "system" && this.store.sources[i.name]?.source == source);
        await this.refreshAll();
        const present = find();
        if (present)
            return present;

        const base = imageNameFor(source) || "image";
        let name = base;
        for (let i = 2; name == reserved || validateContainerName(name, appState.machines) || this.isDownloading(name); i++)
            name = `${base}-${i}`;

        let failure: string | null = null;
        this.#failures.set(name, detail => { failure = detail });
        onName(name);
        try {
            await new Promise<void>(resolve => {
                const off = this.on("changed", () => {
                    if (!this.isDownloading(name)) {
                        off();
                        resolve();
                    }
                });
                this.pull(source, name, "checksum");
            });
        } finally {
            this.#failures.delete(name);
        }
        if (failure !== null)
            throw new Error(failure);
        await this.refreshAll();
        const image = find();
        if (!image)
            throw new Error(_("The image was not downloaded."));
        return image;
    }

    /* Stop a download, which may wait for its turn */
    async cancel(download: PendingDownload) {
        download.cancelled = true;
        this.emit("changed");
        try {
            await cancelDownload(download.name);
        } catch (ex) {
            // a look at the host may have put a copy of it in the list by now
            for (const d of [download, ...this.downloads.filter(d => d.name == download.name)])
                d.cancelled = false;
            appState.addNotification({
                text: cockpit.format(_("The download of $0 could not be cancelled"), download.name),
                detail: errorMessage(ex),
            });
        }
        await this.readDownloads();
    }

    /* Is the image that is to be pulled again still the one that came from
     * there?  It may have been deleted, and its name given to a container.
     * The host checks once more under its lock.
     */
    async #stillTheSame(name: string, source: string): Promise<boolean> {
        await this.refresh();
        return this.#fresh && this.store.sources[name]?.source == source &&
            !(name in this.store.containers) &&
            !this.containers().some(c => c.connectionName == "system" && c.name == name);
    }
}

export const containerState = new ContainerState();
