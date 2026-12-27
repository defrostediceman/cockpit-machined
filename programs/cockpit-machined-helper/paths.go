/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// For the tests: --root DIRECTORY is in the place of /
var root = func() string {
	if len(os.Args) > 2 && os.Args[1] == "--root" {
		return os.Args[2]
	}
	return ""
}()

var (
	images    = root + "/var/lib/machines"
	vmDisks   = root + "/var/lib/cockpit-machined/disks"
	snapshots = root + "/var/lib/cockpit-machined/snapshots"
	data      = root + "/var/lib/cockpit-machined/backup"
	running   = root + "/run/cockpit-machined/backup"
	units     = root + "/etc/systemd/system"
	networks  = root + "/etc/systemd/network"
	nspawn    = root + "/etc/systemd/nspawn"
	cgroups   = root + "/sys/fs/cgroup"
	// where the images of containers came from
	notes = root + "/var/lib/cockpit-machined/images"
	// VMs and containers that other software has started are there as well
	machines = root + "/run/systemd/machines"

	configFile   = data + "/config.json"
	stateFile    = data + "/state.json"
	requestFile  = running + "/request.json"
	progressFile = running + "/progress.json"
	// backups that are no good, until they are deleted
	discardFile = data + "/discard.json"
	// the hidden directory of a restore of a container
	downloadFile = data + "/download.json"

	stage   = running + "/stage"
	exports = running + "/export"
	copies  = data + "/cow"

	// directories of the system: never data of a container, nor is anything below the second ones
	shared = under(root, "/", "/etc", "/usr", "/var", "/var/lib", "/home", "/root", "/srv", "/mnt")
	system = under(root, "/usr", "/proc", "/sys", "/dev", "/run")
)

func under(directory string, paths ...string) []string {
	all := make([]string, len(paths))
	for i, path := range paths {
		all[i] = directory + path
	}
	return all
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// Also a link that leads nowhere
func isThere(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func isLink(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode()&fs.ModeSymlink != 0
}

// From the top and without links, also when it is not there, or not all of it.  Links in a circle stay.
func realPath(path string) string {
	// the kernel does not take longer ones
	if len(path) >= syscall.PathMax {
		return filepath.Clean("/" + path)
	}
	real, left := "/", strings.Split(path, "/")
	for links := 0; len(left) > 0; {
		next := filepath.Join(real, left[0])
		left = left[1:]
		target, err := os.Readlink(next)
		if err != nil {
			real = next
			continue
		}
		// the kernel does not follow more of them
		if links++; links > 40 {
			return filepath.Clean("/" + path)
		}
		if filepath.IsAbs(target) {
			real = "/"
		}
		left = append(strings.Split(target, "/"), left...)
	}
	return real
}

// Also the directory itself
func isBelow(path string, directories ...string) bool {
	return slices.ContainsFunc(directories, func(directory string) bool {
		return strings.HasPrefix(path+"/", directory+"/")
	})
}

func isShared(path string) bool {
	return slices.ContainsFunc(shared, func(directory string) bool { return realPath(directory) == path })
}

// The names in a directory without the hidden ones, or nothing when there is no such directory
func list(directory string) ([]string, error) {
	entries, err := os.ReadDir(directory)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return nil, nil
	}
	var names []string
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), ".") {
			names = append(names, entry.Name())
		}
	}
	return names, err
}

func listPaths(directory string) ([]string, error) {
	names, err := list(directory)
	return under(directory+"/", names...), err
}

// To be left free
const spare = 1 << 30

func freeSpace(path string) (int64, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		return 0, &fs.PathError{Op: "statfs", Path: path, Err: err}
	}
	return int64(s.Bavail) * s.Frsize, nil
}

func deviceOf(info fs.FileInfo) uint64 {
	return info.Sys().(*syscall.Stat_t).Dev
}
