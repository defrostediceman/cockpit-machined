/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	// the package syscall does not have it
	oPath = 0x200000
	// of a directory, and never of a link to one
	openDirectory = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_NOFOLLOW | syscall.O_CLOEXEC
)

// Whether there is such a file, with what is expected in it
func readJSON(path string, value any) (bool, error) {
	text, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return json.Unmarshal(text, value) == nil, nil
}

// All of it or nothing, also after a power cut
func writeFile(path, text string, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	file, err := os.OpenFile(path+".new", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = file.WriteString(text)
	if err := errors.Join(err, file.Chmod(mode), file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

func writeJSON(path string, value any) error {
	text, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeFile(path, string(text), 0o600)
}

// A file without a name
func tempFile(directory string) (*os.File, error) {
	file, err := os.CreateTemp(directory, "cockpit-machined-")
	if err != nil {
		return nil, err
	}
	return file, os.Remove(file.Name())
}

func openAt(directory int, name string, flags int) (int, error) {
	for {
		fd, err := syscall.Openat(directory, name, flags, 0)
		if err != syscall.EINTR {
			return fd, err
		}
	}
}

// The directory of a file, opened from the top: a user who owns one of them could put a link there.
// With a mode, those that are missing are made.
func openParent(path string, mode uint32) (*os.File, error) {
	failed := func(err error) error {
		if err == syscall.ENOTDIR {
			return problem{"LINK", path}
		}
		return &fs.PathError{Op: "open", Path: filepath.Dir(path), Err: err}
	}
	current, err := syscall.Open(root+"/", openDirectory, 0)
	if err != nil {
		return nil, failed(err)
	}
	for _, name := range strings.Split(strings.TrimPrefix(filepath.Dir(path), root), "/") {
		if name == "" {
			continue
		}
		next, err := openAt(current, name, openDirectory)
		if err == syscall.ENOENT && mode != 0 {
			next, err = makeDirectory(current, name, mode)
		}
		syscall.Close(current)
		if err != nil {
			return nil, failed(err)
		}
		current = next
	}
	return os.NewFile(uintptr(current), filepath.Dir(path)), nil
}

// For the owner of the one above
func makeDirectory(above int, name string, mode uint32) (int, error) {
	if err := syscall.Mkdirat(above, name, 0o700); err != nil {
		return -1, err
	}
	made, err := openAt(above, name, openDirectory)
	if err != nil {
		return -1, err
	}
	var s syscall.Stat_t
	if err = syscall.Fstat(above, &s); err == nil {
		err = syscall.Fchown(made, int(s.Uid), int(s.Gid))
	}
	if err == nil {
		err = syscall.Fchmod(made, mode)
	}
	if err != nil {
		syscall.Close(made)
	}
	return made, err
}

func openFile(path string, flags int) (*os.File, error) {
	parent, err := openParent(path, 0)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	fd, err := openAt(int(parent.Fd()), filepath.Base(path), flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC)
	if err != nil {
		return nil, &fs.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	info, err := file.Stat()
	if err == nil && info.Mode()&fs.ModeSymlink != 0 {
		err = problem{"LINK", path}
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

// The path of a name in a directory that is open, wherever that is by now
func in(directory *os.File, name string) string {
	return fmt.Sprintf("/proc/self/fd/%d/%s", directory.Fd(), name)
}

// Of a program that is started with open files, the path of one of them
func inherited(index int) string {
	return fmt.Sprintf("/proc/self/fd/%d", 3+index)
}

// Only one at a time
func lockRestore() (*os.File, error) {
	if err := os.MkdirAll(running, 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(running+"/restore.lock", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		lock.Close()
		return nil, problem{"RESTORING", ""}
	}
	return lock, nil
}
