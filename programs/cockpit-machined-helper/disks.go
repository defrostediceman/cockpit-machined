/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"syscall"
	"time"
)

// Whether nothing on this host uses a device: mounts, LVM, RAID and swap claim it, or the disk that it is on
func isUnused(_ context.Context, args []string) (any, error) {
	fd, err := syscall.Open(args[0], syscall.O_RDONLY|syscall.O_EXCL|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: args[0], Err: err}
	}
	return nil, syscall.Close(fd)
}

// The disks of a VM that runs, for vmstorage.ts

// QEMU has one client at a time there, so nothing else works on the disks while this does
func attach(ctx context.Context, name string) (*qmp, []string, error) {
	q, err := openQMP(name)
	if err != nil {
		return nil, nil, err
	}
	// it only answers when what it does with the disks is done
	q.timeout = 0
	// so that a signal does not wait for that
	defer context.AfterFunc(ctx, q.close)()
	argv, err := runningCommandLine(ctx, name)
	if err == nil {
		err = checkImage(name, argv)
	}
	if err == nil {
		err = q.thaw()
	}
	if err != nil {
		q.close()
	}
	return q, argv, err
}

func growDisk(ctx context.Context, args []string) (any, error) {
	name, path := args[0], args[1]
	size, err := strconv.ParseInt(args[2], 10, 64)
	if err != nil {
		return nil, err
	}
	q, argv, err := attach(ctx, name)
	if err != nil {
		return nil, err
	}
	defer q.close()
	defer context.AfterFunc(ctx, q.close)()
	disks := ownDisks(name, argv)
	i := slices.IndexFunc(disks, func(d disk) bool { return d.path == path })
	if i < 0 {
		return nil, problem{"NOT_ATTACHED", path}
	}
	sizes, err := q.nodes()
	if err != nil {
		return nil, err
	}
	// QEMU would cut the disk off
	if size <= sizes[disks[i].device()] {
		return nil, problem{"NOT_LARGER", fmt.Sprintf("%d bytes", size)}
	}
	return nil, q.do("block_resize", options{"node-name": disks[i].device(), "size": size})
}

type copiedDisk struct {
	disk
	copy string
}

var secureBoot = regexp.MustCompile(`^--firmware-features=(.*,)?enrolled-keys(,|$)`)

// With the same files as those that the script in vmstorage.ts makes
func takeSnapshot(ctx context.Context, args []string) (_ any, err error) {
	name, description := args[0], args[1]
	q, argv, err := attach(ctx, name)
	if err != nil {
		return nil, err
	}
	defer q.close()
	// to stop between a command and its answer, or during the pause, would leave QEMU as it is then
	stopped := ctx.Err
	ctx = context.WithoutCancel(ctx)

	work := snapshots + "/" + name + "/.0"
	var disks []copiedDisk
	sync := []string{"--"}
	for i, d := range ownDisks(name, argv) {
		saved := work + "/image"
		if i > 0 {
			saved = work + "/disks/" + filepath.Base(d.path)
		}
		disks = append(disks, copiedDisk{d, saved})
		sync = append(sync, d.path)
	}
	share := func() bool {
		return !slices.ContainsFunc(disks, func(d copiedDisk) bool {
			return exec.CommandContext(ctx, "cp", "-a", "--reflink=always", "-T", "--", d.path, d.copy).Run() != nil
		})
	}
	watch := func(needed int64) error {
		if stopped() != nil {
			return problem{"ERROR", "stopped"}
		}
		free, err := freeSpace(work)
		if err == nil && free < needed+spare {
			err = problem{"LOCAL_SPACE", ""}
		}
		return err
	}

	if err := errors.Join(os.RemoveAll(work), os.MkdirAll(work+"/disks", 0o700)); err != nil {
		return nil, err
	}
	defer func() {
		// fails when QEMU has ended
		q.thaw()
		err = errors.Join(err, os.RemoveAll(work))
	}()
	shared := share()
	needed := int64(0)
	for _, d := range disks {
		// to replace them takes longer than to make them, and the VM waits
		if err := os.RemoveAll(d.copy); err != nil {
			return nil, err
		}
		info, err := os.Stat(d.path)
		if err != nil {
			return nil, err
		}
		needed += info.Sys().(*syscall.Stat_t).Blocks * 512
	}
	if !shared {
		if err := watch(needed); err != nil {
			return nil, err
		}
		if err := q.mirror(ctx, disks, func() error { return watch(0) }); err != nil {
			return nil, err
		}
	}
	// QEMU does it as well when it stops, which should not take long
	if err := call(ctx, "sync", sync...); err != nil {
		return nil, err
	}
	moment, err := q.whilePaused(func() error {
		if err := copyState(ctx, name, work); err != nil {
			return err
		}
		if shared && !share() {
			return problem{"LOCAL_SPACE", ""}
		}
		return q.finishMirror()
	})
	if err != nil {
		return nil, err
	}
	if err := writeFile(work+"/description", description+"\n", 0o600); err != nil {
		return nil, err
	}
	if slices.ContainsFunc(argv, secureBoot.MatchString) {
		if err := writeFile(work+"/secure-boot", "", 0o600); err != nil {
			return nil, err
		}
	}
	if err := call(ctx, "sync", "-f", work); err != nil {
		return nil, err
	}
	return nil, os.Rename(work, snapshots+"/"+name+"/"+moment.UTC().Format("20060102T150405Z"))
}

// One that was paused before stays so
func (q *qmp) whilePaused(do func() error) (moment time.Time, err error) {
	runs, err := q.isRunning()
	if err != nil {
		return moment, err
	}
	if runs {
		defer func() {
			if failed := q.do("cont", nil); failed != nil {
				err = failed
			}
		}()
		if err := q.do("stop", nil); err != nil {
			return moment, err
		}
	}
	moment = time.Now()
	if err := do(); err != nil {
		return moment, err
	}
	// by the page, or by cockpit-machined-vm-stop: the copies are not of one moment then
	if resumed, err := q.isRunning(); err != nil {
		return moment, err
	} else if resumed {
		return moment, problem{"CHANGED", "resumed"}
	}
	return moment, nil
}
