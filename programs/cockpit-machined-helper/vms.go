/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

var (
	validName  = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)
	otherImage = regexp.MustCompile(`^(-[qh]*[iDx]|--(image|directory|ephemeral)(=|$))`)
)

func unitOf(name string) string {
	return "systemd-vmspawn@" + name + ".service"
}

func isOff(ctx context.Context, name string) (bool, error) {
	active, err := activeState(ctx, unitOf(name))
	return active == "inactive" || active == "failed", err
}

func imageOf(name string) string {
	return images + "/" + name + ".raw"
}

func vmNames() ([]string, error) {
	files, err := list(images)
	var names []string
	for _, file := range files {
		name, isImage := strings.CutSuffix(file, ".raw")
		if isImage && validName.MatchString(name) && !isLink(imageOf(name)) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names, err
}

// What the unit starts, also with the drop-ins of the administrator
func commandLine(ctx context.Context, name string) ([]string, error) {
	text, err := output(ctx, "busctl", "--json=short", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
		"org.freedesktop.systemd1.Manager", "LoadUnit", "s", unitOf(name))
	if err != nil {
		return nil, err
	}
	var unit struct{ Data [1]string }
	if err := json.Unmarshal([]byte(text), &unit); err != nil {
		return nil, err
	}
	text, err = output(ctx, "busctl", "--json=short", "get-property", "org.freedesktop.systemd1", unit.Data[0],
		"org.freedesktop.systemd1.Service", "ExecStart")
	if err != nil {
		return nil, err
	}
	var commands struct{ Data [][]json.RawMessage }
	if err := json.Unmarshal([]byte(text), &commands); err != nil {
		return nil, err
	}
	if len(commands.Data) == 0 || len(commands.Data[0]) < 2 {
		return nil, problem{"ERROR", "the unit has no command"}
	}
	var argv []string
	err = json.Unmarshal(commands.Data[0][1], &argv)
	return argv, err
}

func runningCommandLine(ctx context.Context, name string) ([]string, error) {
	pid, err := output(ctx, "systemctl", "show", "-P", "MainPID", unitOf(name))
	if err != nil {
		return nil, err
	}
	text, err := os.ReadFile("/proc/" + strings.TrimSpace(pid) + "/cmdline")
	if errors.Is(err, fs.ErrNotExist) {
		return nil, problem{"CHANGED", "started or stopped"}
	}
	return strings.Split(strings.TrimSuffix(string(text), "\x00"), "\x00"), err
}

// The paths of --extra-drive=, in order.  A CD is one as well.
func drives(argv []string) []string {
	var paths []string
	for i, arg := range argv {
		value, found := strings.CutPrefix(arg, "--extra-drive=")
		if arg == "--extra-drive" && i+1 < len(argv) {
			value, found = argv[i+1], true
		}
		if found && value != "" {
			paths = append(paths, value[max(strings.Index(value, "/"), 0):])
		}
	}
	return paths
}

// Its own disks, image first.  The others are those that the page made for it, all of them raw.
func ownDisks(name string, argv []string) []disk {
	raw := slices.DeleteFunc(slices.Clone(argv), func(arg string) bool { return strings.HasPrefix(arg, "--extra-drive=qcow2:") })
	own := drives(raw)
	disks := []disk{{0, imageOf(name)}}
	for i, path := range drives(argv) {
		if filepath.Dir(path) == vmDisks+"/"+name && slices.Contains(own, path) {
			disks = append(disks, disk{i + 1, path})
		}
	}
	return disks
}

func checkImage(name string, argv []string) error {
	for _, arg := range argv[min(1, len(argv)):] {
		if otherImage.MatchString(arg) && arg != "--image="+imageOf(name) {
			return problem{"OTHER_IMAGE", ""}
		}
	}
	return nil
}

// Changes when one of the files does, or one below them.  Nothing when they are not there.
func describe(paths ...string) (found []string, err error) {
	for _, path := range paths {
		err = errors.Join(err, filepath.WalkDir(path, func(file string, _ fs.DirEntry, err error) error {
			if err == nil {
				var info fs.FileInfo
				if info, err = os.Stat(file); err == nil {
					s := info.Sys().(*syscall.Stat_t)
					found = append(found, fmt.Sprintln(file, s.Dev, s.Ino, s.Size, s.Mtim, s.Ctim))
				}
			}
			return ignoreMissing(err)
		}))
	}
	return found, err
}

// The EFI variables and the TPM.  Again when they change meanwhile.
func copyState(ctx context.Context, name, target string) error {
	for _, suffix := range []string{"efinvramstate", "tpmstate"} {
		source, saved := imageOf(name)+"."+suffix, target+"/"+suffix
		same := false
		for try := 0; try < 5 && !same; try++ {
			before, err := describe(source)
			if err != nil {
				return err
			}
			if err := os.RemoveAll(saved); err != nil {
				return err
			}
			if before != nil {
				if err := call(ctx, "cp", "-a", "-T", "--", source, saved); err != nil {
					return err
				}
			}
			after, err := describe(source)
			if err != nil {
				return err
			}
			same = slices.Equal(before, after)
		}
		if !same {
			return problem{"CHANGED", source}
		}
	}
	return nil
}

type savedFile struct {
	File      string `json:"file"`
	Size      int64  `json:"size"`
	Allocated int64  `json:"allocated"`
}

// What a backup says of its VM, in guest.json
type savedVM struct {
	Format    int         `json:"format"`
	Kind      string      `json:"kind"`
	Name      string      `json:"name"`
	Taken     int64       `json:"taken"`
	How       string      `json:"how"`
	Argv      []string    `json:"argv"`
	MachineID string      `json:"machineId"`
	Autostart bool        `json:"autostart"`
	Files     []savedFile `json:"files"`
	LeftOut   []string    `json:"leftOut"`
	// the files with its settings
	Config map[string]string `json:"config"`
}

func vmSettings(name string) (map[string]string, error) {
	files, err := listPaths(units + "/" + unitOf(name) + ".d")
	cards, failed := listPaths(networks)
	if err := errors.Join(err, failed); err != nil {
		return nil, err
	}
	card := regexp.MustCompile("/50-cockpit-vm-" + regexp.QuoteMeta(name) + `(@.*)?\.network$`)
	files = append(files, slices.DeleteFunc(cards, func(file string) bool { return !card.MatchString(file) })...)
	settings := map[string]string{}
	for _, file := range files {
		if isFile(file) {
			text, err := os.ReadFile(file)
			if err != nil {
				return nil, err
			}
			settings[filepath.Base(file)] = string(text)
		}
	}
	return settings, nil
}

// Everything of a VM in one directory, with empty files where its disks go.  Returns these, and the size of all.
func stageVM(ctx context.Context, guest savedVM, disks []disk) (places []string, size int64, err error) {
	if err := errors.Join(os.RemoveAll(stage), os.MkdirAll(stage+"/image", 0o700), os.MkdirAll(stage+"/disks", 0o700)); err != nil {
		return nil, 0, err
	}
	if err := copyState(ctx, guest.Name, stage+"/image"); err != nil {
		return nil, 0, err
	}
	if guest.Config, err = vmSettings(guest.Name); err != nil {
		return nil, 0, err
	}
	for i, d := range disks {
		info, err := os.Stat(d.path)
		if err != nil {
			return nil, 0, err
		}
		file := "image/disk.raw"
		if i > 0 {
			file = "disks/" + filepath.Base(d.path)
		}
		if err := writeFile(stage+"/"+file, "", 0o600); err != nil {
			return nil, 0, err
		}
		guest.Files = append(guest.Files, savedFile{file, info.Size(), info.Sys().(*syscall.Stat_t).Blocks * 512})
		places = append(places, stage+"/"+file)
		size += info.Size()
	}
	machineID, err := os.ReadFile(root + "/etc/machine-id")
	if err != nil {
		return nil, 0, err
	}
	guest.MachineID = strings.TrimSpace(string(machineID))
	guest.Autostart = exec.CommandContext(ctx, "systemctl", "-q", "is-enabled", unitOf(guest.Name)).Run() == nil
	guest.Taken = time.Now().Unix()
	if err := writeJSON(stage+"/guest.json", guest); err != nil {
		return nil, 0, err
	}
	err = filepath.WalkDir(stage, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		info, err := entry.Info()
		if err == nil {
			size += info.Size()
		}
		return err
	})
	return places, size, err
}

func backUpVM(ctx context.Context, c config, name string, progress func(float64) error) (saved Saved, err error) {
	off, err := isOff(ctx, name)
	if err != nil {
		return saved, err
	}
	if off && exists(machines+"/"+name) {
		return saved, problem{"OTHER_UNIT", ""}
	}
	how, read := "running", runningCommandLine
	if off {
		how, read = "off", commandLine
	}
	argv, err := read(ctx, name)
	if err != nil {
		return saved, err
	}
	if err := checkImage(name, argv); err != nil {
		return saved, err
	}
	disks := ownDisks(name, argv)
	leftOut := slices.DeleteFunc(drives(argv), func(path string) bool {
		return slices.ContainsFunc(disks, func(d disk) bool { return d.path == path })
	})
	guest := savedVM{Format: 1, Kind: "vm", Name: name, How: how, Argv: argv, LeftOut: append([]string{}, leftOut...)}
	places, size, err := stageVM(ctx, guest, disks)
	if err != nil {
		return saved, err
	}
	var sources []string
	for _, d := range disks {
		sources = append(sources, d.path)
	}
	before, err := describe(sources...)
	if err != nil {
		return saved, err
	}
	if err := os.MkdirAll(copies, 0o700); err != nil {
		return saved, err
	}

	var q *qmp
	watch := func() error {
		if now, err := isOff(ctx, name); err != nil {
			return err
		} else if now != off {
			return problem{"CHANGED", "started or stopped"}
		}
		if q != nil {
			if free, err := freeSpace(copies); err != nil {
				return err
			} else if free < spare {
				return problem{"LOCAL_SPACE", ""}
			}
		}
		return nil
	}
	if !off {
		if q, err = openQMP(name); err != nil {
			return saved, err
		}
		defer q.close()
	}
	var last summary
	defer func() {
		if err == nil {
			return
		}
		if q != nil && isProblem(err) {
			// CHANGED when QEMU has ended, which its unit says later
			if _, ended := q.isRunning(); ended != nil {
				err = ended
			}
		}
		if failed := discardLater(last.Snapshot); failed != nil {
			err = failed
		}
	}()

	if err := watch(); err != nil {
		return saved, err
	}
	if q != nil {
		if sources, err = q.freeze(disks); err != nil {
			return saved, err
		}
	}
	var binds []bind
	for i, source := range sources {
		binds = append(binds, bind{source, places[i], source})
	}
	b := stageBackup{tag: tagOf(name), how: how, binds: binds, callbacks: callbacks{progress: progress, watch: watch}}
	if last, err = b.run(ctx, c); err != nil {
		return saved, err
	}
	if err := watch(); err != nil {
		return saved, err
	}
	if off {
		if after, err := describe(sources...); err != nil {
			return saved, err
		} else if !slices.Equal(before, after) {
			return saved, problem{"CHANGED", "the disks"}
		}
	}
	// QEMU that ends takes its files along, and restic then reads empty ones without an error
	if last.Processed != size {
		return saved, problem{"INCOMPLETE", fmt.Sprintf("%d of %d bytes", last.Processed, size)}
	}
	isCD := func(path string) bool {
		return slices.ContainsFunc(argv, func(arg string) bool { return strings.HasSuffix(arg, "scsi-cd:"+path) })
	}
	return Saved{Snapshot: last.Snapshot, How: how, Added: last.Added, LeftOut: slices.DeleteFunc(guest.LeftOut, isCD)}, nil
}
