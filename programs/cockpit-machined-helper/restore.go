/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// The disks of a backup, as those of a VM that is not there yet.  Its settings are for the page to write.
// A container has no other name.
func restore(ctx context.Context, args []string) (any, error) {
	vm, container, err := readGuest(ctx, args[0])
	if err != nil {
		return nil, err
	}
	c, err := loadConfig()
	if err != nil {
		return nil, err
	}
	if container != nil {
		if len(args) > 1 {
			return nil, problem{"SETTINGS", ""}
		}
		return nil, container.restore(ctx, c, args[0])
	}
	if len(args) < 2 || !validName.MatchString(args[1]) || len(args[1]) > 64 || len(args) > 2 && args[2] != "autostart" {
		return nil, problem{"SETTINGS", ""}
	}
	return nil, restoreVM(ctx, c, args[0], vm.Files, args[1], len(args) > 2)
}

// The image, or the other disks
type restoredPart struct {
	name, target string
	files        []savedFile
}

func restoreVM(ctx context.Context, c config, id string, files []savedFile, name string, autostart bool) error {
	image, disks := imageOf(name), vmDisks+"/"+name
	checkFree := func() error {
		if isThere(image) || isThere(disks) {
			return problem{"EXISTS", ""}
		}
		return nil
	}
	if err := checkFree(); err != nil {
		return err
	}
	hidden := "/.cockpit-restore-" + name
	parts := []restoredPart{{name: "image", target: images + hidden}, {name: "disks", target: vmDisks + hidden}}
	for _, file := range files {
		i := 0
		if strings.HasPrefix(file.File, "disks/") {
			i = 1
		}
		parts[i].files = append(parts[i].files, file)
	}
	if len(parts[0].files) == 0 {
		return problem{"FORMAT", ""}
	}
	if len(parts[1].files) == 0 {
		parts = parts[:1]
	}
	lock, err := lockRestore()
	if err != nil {
		return err
	}
	defer lock.Close()
	progressFile := running + "/restore-" + name + ".json"
	defer func() {
		for _, part := range parts {
			os.RemoveAll(part.target)
		}
		os.Remove(progressFile)
	}()

	room := roomFor{}
	for _, part := range parts {
		if err := errors.Join(os.RemoveAll(part.target), os.MkdirAll(part.target, 0o700)); err != nil {
			return err
		}
		needed := int64(0)
		for _, file := range part.files {
			needed += file.Allocated
		}
		if err := room.add(part.target, needed); err != nil {
			return err
		}
	}
	for i, part := range parts {
		if err := part.fetch(ctx, c, id, func(percent float64) error {
			return writeJSON(progressFile, map[string]float64{"percent": (float64(i) + percent) / float64(len(parts))})
		}); err != nil {
			return err
		}
	}
	// it took a while
	if err := checkFree(); err != nil {
		return err
	}
	if len(parts) > 1 {
		if err := os.Rename(parts[1].target, disks); err != nil {
			return err
		}
	}
	// the image last: without it there is no VM
	for _, suffix := range []string{"efinvramstate", "tpmstate"} {
		if err := os.RemoveAll(image + "." + suffix); err != nil {
			return err
		}
		if err := ignoreMissing(os.Rename(parts[0].target+"/"+suffix, image+"."+suffix)); err != nil {
			return err
		}
	}
	if err := os.Link(parts[0].target+"/disk.raw", image); err != nil {
		return err
	}
	// here, as the page can be closed by now
	if autostart && call(ctx, "systemctl", "enable", "machines.target", unitOf(name)) != nil {
		return problem{"AUTOSTART", name}
	}
	return nil
}

func (p restoredPart) fetch(ctx context.Context, c config, id string, progress func(float64) error) error {
	if err := resticRestore(ctx, c, progress, nil, id+":/"+p.name, "--target", p.target, "--sparse", "--exclude-xattr", "security.selinux"); err != nil {
		return err
	}
	if err := makePrivate(p.target); err != nil {
		return err
	}
	for _, file := range p.files {
		info, err := os.Lstat(p.target + "/" + filepath.Base(file.File))
		if err != nil || !info.Mode().IsRegular() || info.Size() != file.Size {
			return problem{"INCOMPLETE", file.File}
		}
	}
	return call(ctx, "sync", "-f", p.target)
}

func resticRestore(ctx context.Context, c config, progress func(float64) error, files []*os.File, args ...string) error {
	command, err := resticCommand(append([]string{"restore"}, args...)...)
	if err != nil {
		return err
	}
	cmd := exec.Command(command[0], command[1:]...)
	cmd.Dir, cmd.ExtraFiles = "/", files
	if cmd.Env, err = resticEnv(c, data); err != nil {
		return err
	}
	_, err = resticWatched(ctx, cmd, callbacks{progress: progress})
	return err
}

// Files and directories, for root only, whatever the backup says: no links, devices or set-uid programs
func makePrivate(directory string) error {
	return filepath.WalkDir(directory, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || path == directory {
			return err
		}
		mode := fs.FileMode(0o600)
		if entry.IsDir() {
			mode = 0o700
		} else if !entry.Type().IsRegular() {
			return problem{"FORMAT", ""}
		}
		return errors.Join(os.Lchown(path, os.Geteuid(), os.Getegid()), os.Chmod(path, mode))
	})
}

// What is needed on each file system.  Several places are mostly on one.
type roomFor map[uint64]int64

func (r roomFor) add(path string, bytes int64) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	r[deviceOf(info)] += bytes
	free, err := freeSpace(path)
	if err == nil && free < r[deviceOf(info)]+spare {
		err = problem{"RESTORE_SPACE", ""}
	}
	return err
}

// Beside what is there, and in its place only when there is nothing.  It starts and stops nothing.
func (g *restorableContainer) restore(ctx context.Context, c config, id string) error {
	owner, err := findUser(ctx, g.User)
	if err != nil {
		return err
	}
	if owner.name == "" || owner.uid != g.UID {
		return problem{"USER", g.User}
	}
	paths := slices.DeleteFunc(g.Paths, func(path restorablePath) bool { return path.Target == nil })
	lock, err := lockRestore()
	if err != nil {
		return err
	}
	defer lock.Close()
	progressFile := running + "/restore-" + id + ".json"
	defer func() {
		os.Remove(downloadFile)
		os.Remove(progressFile)
	}()
	if err := removeDownload(); err != nil {
		return err
	}
	room := roomFor{}
	for _, path := range paths {
		if *path.Target != path.Path && isThere(*path.Target) {
			return problem{"THERE", *path.Target}
		}
		above := *path.Target
		for !exists(above) {
			above = filepath.Dir(above)
		}
		needed := int64(0)
		if path.Size != nil {
			needed = *path.Size
		}
		if err := room.add(above, needed); err != nil {
			return err
		}
	}
	for _, path := range paths {
		if path.Volume != nil && !isThere(path.Path) {
			if _, err := podman(ctx, g.User, "volume", "create", "--ignore", "--", *path.Volume); err != nil {
				return err
			}
		}
	}
	for i, path := range paths {
		if err := path.restore(ctx, c, id, func(percent float64) error {
			return writeJSON(progressFile, map[string]float64{"percent": (float64(i) + percent) / float64(len(paths))})
		}); err != nil {
			return err
		}
	}
	// or systemd does not know its unit yet
	if hasManager(g.User, g.UID) && slices.ContainsFunc(paths, func(path restorablePath) bool { return path.Kind == "settings" }) {
		call(ctx, "systemctl", append(managerOf(g.User), "daemon-reload")...)
	}
	return nil
}

// Into a hidden directory beside the target, that only root can open, and from there to its name
func (p restorablePath) restore(ctx context.Context, c config, id string, progress func(float64) error) error {
	target, hidden := *p.Target, ".cockpit-restore-"+id[:8]
	mode := uint32(0o700)
	if p.Kind == "settings" {
		// systemd of a user has to read them
		mode = 0o755
	}
	parent, err := openParent(target, mode)
	if err != nil {
		return err
	}
	defer parent.Close()
	if err := writeJSON(downloadFile, filepath.Dir(target)+"/"+hidden); err != nil {
		return err
	}
	defer os.RemoveAll(in(parent, hidden))
	if err := syscall.Mkdirat(int(parent.Fd()), hidden, 0o700); err != nil {
		return &fs.PathError{Op: "mkdir", Path: filepath.Dir(target) + "/" + hidden, Err: err}
	}
	fd, err := openAt(int(parent.Fd()), hidden, openDirectory)
	if err != nil {
		return &fs.PathError{Op: "open", Path: filepath.Dir(target) + "/" + hidden, Err: err}
	}
	made := os.NewFile(uintptr(fd), hidden)
	defer made.Close()
	if info, err := made.Stat(); err != nil {
		return err
	} else if int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return problem{"LINK", target}
	}

	directory, name := filepath.Dir(p.Path), filepath.Base(p.Path)
	// of a directory that it is asked for itself, restic does not restore the owner
	pattern := "/" + strings.NewReplacer("[", `\[`, "]", `\]`, "*", `\*`, "?", `\?`, `\`, `\\`).Replace(name)
	if err := resticRestore(ctx, c, progress, []*os.File{made},
		id+":/data"+directory, "--target", inherited(0)+"/new", "--include", pattern, "--sparse"); err != nil {
		return err
	}
	sync := exec.CommandContext(ctx, "sync", "-f", inherited(0))
	sync.ExtraFiles = []*os.File{made}
	if err := sync.Run(); err != nil {
		return fmt.Errorf("sync: %w", err)
	}
	from, to := in(made, "new/"+name), in(parent, filepath.Base(target))
	info, err := os.Lstat(from)
	if err == nil {
		if info.IsDir() {
			// os.Rename does not replace an empty directory
			err = syscall.Rename(from, to)
		} else {
			err = os.Link(from, to)
		}
	}
	if errors.Is(err, fs.ErrNotExist) {
		return problem{"INCOMPLETE", p.Path}
	}
	if err != nil {
		return problem{"THERE", target}
	}
	return nil
}

// What a restore of a container has left that was cut short
func removeDownload() error {
	var path string
	if _, err := readJSON(downloadFile, &path); err != nil {
		return err
	}
	if path == "" {
		return nil
	}
	parent, err := openParent(path, 0)
	if err == nil {
		os.RemoveAll(in(parent, filepath.Base(path)))
		parent.Close()
	} else if !isProblem(err) && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return os.Remove(downloadFile)
}
