// ka-io is the platform adapter for the Blood client. It is connected to
// ka-client by anonymous pipes. Only the paired origin can send it requests.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const (
	expired  = 42
	retry    = 75
	maxFrame = 16 << 20
)

type start struct {
	Action, Origin, Code, Name, Folder string
	AutoEnabled                        bool
}

type config struct{ Origin, Token, Folder string }

func privateHome() (string, error) {
	base, err := os.UserConfigDir()
	if runtime.GOOS == "windows" {
		base = os.Getenv("LOCALAPPDATA")
	}
	if err != nil || !filepath.IsAbs(base) {
		return "", errors.New("missing profile")
	}
	return filepath.Join(base, "AI Karilaa"), nil
}

func origin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || (u.Path != "" && u.Path != "/") ||
		u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" &&
		!(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost"))) {
		return "", errors.New("expected HTTPS origin")
	}
	return u.Scheme + "://" + u.Host, nil
}

var httpClient = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func prepareFolder(path string, create bool) (string, error) {
	if !filepath.IsAbs(path) || filepath.Dir(path) == path {
		return "", errors.New("invalid folder")
	}
	if create {
		if err := os.MkdirAll(path, 0700); err != nil {
			return "", err
		}
	}
	clean, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	stat, err := os.Stat(clean)
	if err != nil || !stat.IsDir() || filepath.Dir(clean) == clean {
		return "", errors.New("missing folder")
	}
	return clean, nil
}

func enroll(ctx context.Context, setup start, file string) error {
	site, err := origin(setup.Origin)
	if err != nil {
		return err
	}
	folder, err := prepareFolder(setup.Folder, true)
	if err != nil {
		return err
	}
	platform := runtime.GOOS
	if platform == "darwin" {
		platform = "macos"
	}
	body, err := json.Marshal(map[string]string{"name": setup.Name, "code": setup.Code, "defaultFolder": folder, "platform": platform})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", site+"/api/device/pair", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Chat-Request", "1")
	req.Header.Set("X-Client-Protocol", "1")
	res, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var reply struct{ Token string }
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&reply) != nil || len(reply.Token) != 43 {
		return errors.New("pairing failed")
	}
	// os.CreateTemp uses 0600. Never include pairing codes in settings or logs.
	out, err := os.CreateTemp(filepath.Dir(file), ".enroll-*")
	if err != nil {
		return err
	}
	defer os.Remove(out.Name())
	err = json.NewEncoder(out).Encode(config{site, reply.Token, folder})
	closeErr := out.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(out.Name(), file)
}

func run() int {
	reader := bufio.NewScanner(os.Stdin)
	var command start
	if !reader.Scan() || json.Unmarshal(reader.Bytes(), &command) != nil {
		return 1
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	home, err := privateHome()
	if err != nil {
		return 1
	}
	file := filepath.Join(home, "connection.json")
	if command.Action == "setup" {
		if os.MkdirAll(home, 0700) != nil || enroll(ctx, command, file) != nil {
			return 1
		}
		return 0
	}
	buf, err := os.ReadFile(file)
	var cfg config
	if err != nil || json.Unmarshal(buf, &cfg) != nil || len(cfg.Token) != 43 {
		return expired
	}
	if site, err := origin(cfg.Origin); err != nil || site != cfg.Origin {
		return expired
	}
	if command.Action == "status" {
		return 0
	}
	if command.Action != "run" {
		return 1
	}
	// Parent death, tray Exit and a stopped user service all revoke open pipes.
	decisions := make(chan string)
	go func() {
		defer cancel()
		for reader.Scan() {
			select {
			case decisions <- reader.Text():
			case <-ctx.Done():
				return
			}
		}
	}()
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+cfg.Token)
	headers.Set("X-Client-Protocol", "1")
	if command.AutoEnabled {
		headers.Set("X-Device-Auto", "1")
	}
	if runtime.GOOS == "windows" {
		b, _ := os.ReadFile(filepath.Join(home, "sandbox.txt"))
		sandbox := strings.TrimSpace(string(b))
		if sandbox == "elevated" || sandbox == "mxc" {
			headers.Set("X-Windows-Sandbox", sandbox)
		} else {
			headers.Set("X-Device-Auto", "0")
		}
	}
	dial, stop := context.WithTimeout(ctx, 20*time.Second)
	conn, res, err := websocket.Dial(dial, "ws"+strings.TrimPrefix(cfg.Origin, "http")+"/api/device/live",
		&websocket.DialOptions{HTTPHeader: headers, HTTPClient: httpClient})
	stop()
	if err != nil {
		if res != nil && res.StatusCode == http.StatusUnauthorized {
			return expired
		}
		return retry
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxFrame)
	link := adapter{home: home, folder: cfg.Folder, conn: conn, ctx: ctx, cancel: cancel,
		children: make(map[string]*executor), uploads: make(map[string]*upload)}
	defer link.close()
	err = link.pump(decisions)
	if websocket.CloseStatus(err) == 4001 {
		return expired
	}
	return retry
}

func main() { os.Exit(run()) }
