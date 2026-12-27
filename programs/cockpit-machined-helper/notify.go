/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

// cockpit-machined-notify@UNIT.service sends a message when UNIT has failed, and cockpit-machined-notify@good.service calls
// another address after backups without a failure.  The Backups page sets it up.

var notifyCommands = map[string]command{
	"send":   {1, 1, sendFailure},
	"test":   {0, 0, sendTest},
	"setup":  {0, 0, setUpNotifications},
	"status": {0, 0, notificationStatus},
	"off":    {0, 0, turnOffNotifications},
}

// not in /etc, which goes back to an older state together with the system image
var notifyFile = root + "/var/lib/cockpit-machined/notify.json"

// four to eight minutes in all, for a network that is not up yet
var retry = []string{"--retry", "8", "--retry-all-errors", "--retry-max-time", "600"}

var (
	validURL   = regexp.MustCompile(`^https?://[!-~]+$`)
	validToken = regexp.MustCompile(`^[!-~]*$`)
	curlQuotes = strings.NewReplacer(`\`, `\\`, `"`, `\"`)
)

type notifications struct {
	Address string `json:"address"`
	Token   string `json:"token"`
	// what is called after good backups, or nothing
	Good string `json:"good"`
}

// Nothing when it is not set up
func loadNotifications() (*notifications, error) {
	text, err := os.ReadFile(notifyFile)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var n *notifications
	err = json.Unmarshal(text, &n)
	return n, err
}

// The addresses and the token go through standard input, as every user can read command lines
func curl(ctx context.Context, settings [][2]string, args ...string) error {
	input := ""
	for _, setting := range settings {
		input += setting[0] + ` = "` + curlQuotes.Replace(setting[1]) + "\"\n"
	}
	args = append(append([]string{"-q", "--silent", "--show-error", "--fail", "--globoff", "--max-time", "20", "--output", "/dev/null",
		"--write-out", "%{http_code}"}, args...), "--config", "-")
	cmd := exec.CommandContext(ctx, "curl", args...)
	var said strings.Builder
	cmd.Stdin, cmd.Stderr = strings.NewReader(input), &said
	status, err := cmd.Output()
	if err != nil {
		detail := "curl: " + err.Error()
		// of each try, and advice follows for a certificate
		for line := range strings.Lines(said.String()) {
			if strings.HasPrefix(line, "curl: (") {
				detail = strings.TrimSpace(line)
			}
		}
		return problem{"DELIVERY", detail}
	}
	// a redirection is no error for curl, and nothing has arrived
	if !strings.HasPrefix(string(status), "2") {
		return problem{"DELIVERY", "The server answered with status " + string(status)}
	}
	return nil
}

func (n notifications) send(ctx context.Context, title, text string, args ...string) error {
	settings := [][2]string{{"url", n.Address}, {"header", "Title: " + title}, {"header", "Content-Type: text/plain; charset=utf-8"}}
	if n.Token != "" {
		settings = append(settings, [2]string{"header", "Authorization: Bearer " + n.Token})
	}
	return curl(ctx, append(settings, [2]string{"data-raw", text}), args...)
}

func sendFailure(ctx context.Context, args []string) (any, error) {
	n, err := loadNotifications()
	if n == nil || err != nil {
		return exitStatus(0), err
	}
	unit := args[0]
	if unit == "good" {
		if n.Good == "" {
			return exitStatus(0), nil
		}
		return exitStatus(0), curl(ctx, [][2]string{{"url", n.Good}}, retry...)
	}
	host, err := os.Hostname()
	if err != nil {
		return nil, err
	}
	shown, _ := exec.CommandContext(ctx, "systemctl", "show", "-P", "Description", "--", unit).Output()
	name := strings.TrimSpace(string(shown))
	if name == "" {
		name = unit
	}
	why := unit
	if result := os.Getenv("MONITOR_SERVICE_RESULT"); result != "" {
		why += ", " + result
	}
	return exitStatus(0), n.send(ctx, host+": "+unit+" failed", fmt.Sprintf("%s failed on %s (%s).", name, host, why), retry...)
}

func sendTest(ctx context.Context, _ []string) (any, error) {
	n, err := loadNotifications()
	if err != nil {
		return nil, err
	}
	if n == nil {
		return nil, problem{"SETTINGS", ""}
	}
	host, err := os.Hostname()
	if err != nil {
		return nil, err
	}
	return nil, n.send(ctx, host+": test message", "This is a test message from "+host+", which reports failed backups and system updates here.")
}

// The server of an address, or nothing when it is not valid
func serverOf(address string) string {
	if !validURL.MatchString(address) {
		return ""
	}
	_, server, _ := strings.Cut(address, "://")
	if end := strings.IndexAny(server, "/?#"); end >= 0 {
		server = server[:end]
	}
	// a password can have characters that are not valid there, and works all the same
	parsed, err := url.Parse("//" + server[strings.LastIndex(server, "@")+1:])
	if err != nil {
		return ""
	}
	return strings.ToLower(parsed.Hostname())
}

// The settings come on standard input
func setUpNotifications(ctx context.Context, _ []string) (any, error) {
	// reading does not end on a signal by itself
	defer context.AfterFunc(ctx, func() { os.Exit(1) })()
	var n notifications
	text, err := io.ReadAll(os.Stdin)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(text, &n) != nil || serverOf(n.Address) == "" || n.Good != "" && serverOf(n.Good) == "" || !validToken.MatchString(n.Token) {
		return nil, problem{"SETTINGS", ""}
	}
	if err := os.MkdirAll(filepath.Dir(notifyFile), 0o777); err != nil {
		return nil, err
	}
	return nil, writeJSON(notifyFile, n)
}

// Only the servers: the rest of an address is often as good as a password
func notificationStatus(context.Context, []string) (any, error) {
	n, err := loadNotifications()
	if n == nil || err != nil {
		return nil, err
	}
	answer := map[string]any{"server": serverOf(n.Address), "token": n.Token != "", "good": nil}
	if n.Good != "" {
		answer["good"] = serverOf(n.Good)
	}
	return answer, nil
}

func turnOffNotifications(context.Context, []string) (any, error) {
	files, err := filepath.Glob(notifyFile + "*")
	for _, file := range files {
		err = errors.Join(err, os.Remove(file))
	}
	return nil, err
}
