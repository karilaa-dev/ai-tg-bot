package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/coder/websocket"
)

type control struct {
	Action  string `json:"action"`
	Session string `json:"session"`
	Mode    string `json:"mode"`
	Folder  string `json:"folder"`
	Path    string `json:"path"`
}
type message struct {
	control
	ID, Data string
	End      bool
	Offset   int64
	Limit    int
	Packet   json.RawMessage
}
type adapter struct {
	home, folder string
	conn         *websocket.Conn
	ctx          context.Context
	cancel       context.CancelFunc
	children     map[string]*executor
	uploads      map[string]*upload
}

func (a *adapter) send(value any) error {
	frame, err := json.Marshal(value)
	if err != nil {
		return err
	}
	ctx, stop := context.WithTimeout(a.ctx, 15*time.Second)
	defer stop()
	return a.conn.Write(ctx, websocket.MessageText, frame)
}

func (a *adapter) close() {
	a.cancel()
	for id := range a.children {
		a.finish(id)
	}
	for id := range a.uploads {
		a.finish(id)
	}
}

func (a *adapter) finish(id string) {
	if child := a.children[id]; child != nil {
		delete(a.children, id)
		child.stop()
	}
	if file := a.uploads[id]; file != nil {
		delete(a.uploads, id)
		file.discard()
	}
}

var sessionID = regexp.MustCompile("^[0-9a-f-]{36}$")

// Ping independently of data. A long-running, quiet command may have no
// application frames, but a sleeping laptop still needs to notice a dead peer.
func (a *adapter) heartbeat() {
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			ctx, stop := context.WithTimeout(a.ctx, 15*time.Second)
			err := a.conn.Ping(ctx)
			stop()
			if err != nil {
				a.cancel()
				return
			}
		}
	}
}

func (a *adapter) pump(decisions <-chan string) error {
	go a.heartbeat()
	controlOut := json.NewEncoder(os.Stdout)
	for {
		kind, raw, err := a.conn.Read(a.ctx)
		if err != nil {
			return err
		}
		var m message
		if kind != websocket.MessageText || json.Unmarshal(raw, &m) != nil || !sessionID.MatchString(m.ID) {
			return errors.New("malformed request")
		}
		// Only a stream already granted by Blood has a pipe. Control frames are
		// never accepted from executor stdout or forwarded as executable commands.
		if m.Action == "packet" {
			child := a.children[m.ID]
			if child == nil {
				continue
			}
			select {
			case child.in <- m.Packet:
			case <-a.ctx.Done():
				return a.ctx.Err()
			default:
				return errors.New("slow executor")
			}
			continue
		}
		if err := controlOut.Encode(m.control); err != nil {
			return err
		}
		var decision string
		select {
		case decision = <-decisions:
		case <-a.ctx.Done():
			return a.ctx.Err()
		}
		reply := map[string]any{"id": m.ID}
		reply["ok"] = a.apply(m, decision, reply)
		if err := a.send(reply); err != nil {
			return err
		}
	}
}

// Keep the client's device credential out of workspace-scoped reads and
// attachment tools, even if the selected project is its parent directory.
func (a *adapter) overlapsState(path string) bool {
	home, err := filepath.EvalSymlinks(a.home)
	if err != nil {
		return true
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		home = strings.ToLower(home)
		path = strings.ToLower(path)
	}
	contains := func(base, child string) bool {
		rel, err := filepath.Rel(base, child)
		return err == nil && filepath.IsLocal(rel)
	}
	return contains(home, path) || contains(path, home)
}

func (a *adapter) apply(m message, decision string, reply map[string]any) bool {
	if m.Session != "" && !sessionID.MatchString(m.Session) {
		return false
	}
	switch decision {
	case "create":
		root, err := os.OpenRoot(a.folder)
		if err != nil {
			return false
		}
		defer root.Close()
		if a.overlapsState(filepath.Join(a.folder, m.Session)) || root.Mkdir(m.Session, 0700) != nil {
			return false
		}
		reply["folder"] = filepath.Join(a.folder, m.Session)
		return true
	case "select":
		path, err := prepareFolder(m.Folder, false)
		if err != nil || (m.Mode == "auto" && a.overlapsState(path)) {
			return false
		}
		reply["folder"] = path
		return true
	case "close":
		a.finish(m.Session)
		return true
	case "open", "write", "read":
		path, err := prepareFolder(m.Folder, false)
		if err != nil || path != m.Folder || ((m.Mode == "auto" || decision != "open") && a.overlapsState(path)) {
			return false
		}
		switch decision {
		case "open":
			return a.open(m)
		case "write":
			return a.write(m)
		case "read":
			data, end, err := readChunk(m)
			if err != nil {
				return false
			}
			reply["data"] = base64.StdEncoding.EncodeToString(data)
			reply["end"] = end
			return true
		}
	}
	return false
}

type executor struct {
	in   chan json.RawMessage
	stop context.CancelFunc
}

func (a *adapter) open(m message) bool {
	binary, err := os.Executable()
	if err != nil || m.Session == "" || a.children[m.Session] != nil {
		return false
	}
	name := "codex"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	home := filepath.Join(a.home, "executor")
	if os.MkdirAll(home, 0700) != nil {
		return false
	}
	ctx, cancel := context.WithCancel(a.ctx)
	cmd := exec.CommandContext(ctx, filepath.Join(filepath.Dir(binary), name), "exec-server", "--listen", "stdio")
	hideConsole(cmd)
	cmd.Dir = m.Folder
	cmd.Env = executorEnvironment(binary, home)
	in, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return false
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		cancel()
		return false
	}
	if cmd.Start() != nil {
		cancel()
		return false
	}
	child := &executor{make(chan json.RawMessage, 32), cancel}
	a.children[m.Session] = child
	go func() {
		defer in.Close()
		for {
			select {
			case <-ctx.Done():
				return
			case packet := <-child.in:
				// Keep the line-delimited protocol intact even for pretty-printed JSON.
				if len(packet) == 0 || strings.ContainsAny(string(packet), "\r\n") {
					a.cancel()
					return
				}
				if _, err := in.Write(append(packet, '\n')); err != nil {
					if ctx.Err() == nil {
						a.cancel()
					}
					return
				}
			}
		}
	}()
	go func() {
		lines := bufio.NewScanner(out)
		lines.Buffer(make([]byte, 65536), maxFrame)
		for lines.Scan() {
			if err := a.send(map[string]any{"id": m.Session, "packet": json.RawMessage(lines.Bytes())}); err != nil {
				break
			}
		}
		if ctx.Err() == nil {
			a.cancel()
		}
		cancel()
		_ = cmd.Wait()
	}()
	return true
}

func executorEnvironment(binary, home string) []string {
	var env []string
	// Do not inherit a development shell's API keys, CODEX_HOME, login or hooks.
	for _, key := range []string{
		"HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "PATH", "TMP", "TEMP", "TMPDIR",
		// MXC requires both SystemDrive and SystemRoot before it can create a container.
		"SystemDrive", "SystemRoot", "COMSPEC", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
		"ProgramFiles", "ProgramData", "PUBLIC", "USERNAME", "HOMEDRIVE", "HOMEPATH", "WINDIR", "PSModulePath",
	} {
		if val, ok := os.LookupEnv(key); ok {
			if key == "PATH" {
				val = filepath.Join(filepath.Dir(binary), "codex-path") + string(os.PathListSeparator) + val
			}
			env = append(env, key+"="+val)
		}
	}
	env = append(env, "CODEX_HOME="+home)
	return env
}
