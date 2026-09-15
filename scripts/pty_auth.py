#!/usr/bin/env python3
import pty
import os
import sys
import select
import re
import signal
import time
import json
import subprocess

def get_auth_status():
    """Inspects claude auth status and keychain credentials."""
    status = {
        "loggedIn": False,
        "authMethod": "none",
        "accountEmail": None,
        "subscriptionType": None,
        "expiresAt": None,
        "expiresInMinutes": None,
        "refreshTokenExpiresAt": None,
        "hasRefreshToken": False,
        "isExpired": True,
        "deadFlag": False,
    }
    
    # 1. Read claude auth status
    try:
        res = subprocess.run(["claude", "auth", "status"], capture_output=True, text=True, timeout=5)
        if res.returncode == 0:
            data = json.loads(res.stdout)
            status["loggedIn"] = bool(data.get("loggedIn"))
            status["authMethod"] = data.get("authMethod", "none")
    except Exception as e:
        pass

    # 2. Read ~/.claude.json
    try:
        claude_json_path = os.path.expanduser("~/.claude.json")
        if os.path.exists(claude_json_path):
            with open(claude_json_path, "r") as f:
                cdata = json.load(f)
                oauth = cdata.get("oauthAccount") or {}
                if oauth.get("emailAddress"):
                    status["accountEmail"] = oauth.get("emailAddress")
                if oauth.get("organizationType"):
                    status["subscriptionType"] = oauth.get("organizationType")
                if cdata.get("bridgeOauthDeadExpiresAt"):
                    status["deadFlag"] = True
    except Exception:
        pass

    # 3. Read macOS Keychain
    try:
        res = subprocess.run(
            ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
            capture_output=True,
            text=True,
            timeout=5
        )
        if res.returncode == 0 and res.stdout.strip():
            kdata = json.loads(res.stdout.strip())
            oauth = kdata.get("claudeAiOauth") or {}
            
            exp = oauth.get("expiresAt")
            if isinstance(exp, (int, float)) and exp > 0:
                # normalize to ms if in seconds
                exp_ms = exp if exp > 1e11 else exp * 1000
                status["expiresAt"] = exp_ms
                now_ms = time.time() * 1000
                status["expiresInMinutes"] = max(0, int((exp_ms - now_ms) / 60000))
                status["isExpired"] = exp_ms <= now_ms
            else:
                status["isExpired"] = True

            rt = oauth.get("refreshToken")
            status["hasRefreshToken"] = bool(rt and isinstance(rt, str) and len(rt.strip()) > 0)
            
            rt_exp = oauth.get("refreshTokenExpiresAt")
            if isinstance(rt_exp, (int, float)) and rt_exp > 0:
                status["refreshTokenExpiresAt"] = rt_exp if rt_exp > 1e11 else rt_exp * 1000
                
            if oauth.get("subscriptionType") and not status["subscriptionType"]:
                status["subscriptionType"] = oauth.get("subscriptionType")
    except Exception:
        pass

    return status

def cmd_status():
    st = get_auth_status()
    print(json.dumps(st))

def cmd_clean():
    """Removes broken Keychain entry and cleans dead flags from ~/.claude.json."""
    subprocess.run(["security", "delete-generic-password", "-s", "Claude Code-credentials"], capture_output=True)
    try:
        claude_json_path = os.path.expanduser("~/.claude.json")
        if os.path.exists(claude_json_path):
            with open(claude_json_path, "r") as f:
                cdata = json.load(f)
            changed = False
            for k in ["bridgeOauthDeadExpiresAt", "bridgeOauthDeadFailCount"]:
                if k in cdata:
                    del cdata[k]
                    changed = True
            if changed:
                with open(claude_json_path, "w") as f:
                    json.dump(cdata, f, indent=2)
    except Exception:
        pass
    print(json.dumps({"cleaned": True}))

def cmd_login():
    """Runs claude auth login in a pty, outputs AUTH_URL, waits for CODE on stdin, feeds it."""
    # Ensure stdout is unbuffered
    sys.stdout.reconfigure(line_buffering=True)
    
    master, slave = pty.openpty()
    pid = os.fork()
    if pid == 0:
        os.close(master)
        os.dup2(slave, 0)
        os.dup2(slave, 1)
        os.dup2(slave, 2)
        os.close(slave)
        os.execvp("claude", ["claude", "auth", "login"])

    os.close(slave)
    buf = ""
    auth_url = None

    start_time = time.time()
    # Step 1: Extract Auth URL
    while time.time() - start_time < 15:
        r, _, _ = select.select([master], [], [], 0.5)
        if r:
            try:
                chunk = os.read(master, 1024).decode("utf-8", errors="replace")
                buf += chunk
                m = re.search(r"https://claude\.com/cai/oauth/authorize\?[^\s\r\n]+", buf)
                if m:
                    auth_url = m.group(0)
                    break
            except OSError:
                break

    if not auth_url:
        print("ERROR: Could not get authorization URL from Claude CLI", flush=True)
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
        os.close(master)
        sys.exit(1)

    print(f"AUTH_URL: {auth_url}", flush=True)

    # Step 2: Read command from stdin
    # Expect: CODE: <auth_code> OR CANCEL
    line = sys.stdin.readline()
    if not line or line.strip() == "CANCEL":
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass
        os.close(master)
        print("CANCELLED", flush=True)
        sys.exit(0)

    code = line.strip()
    if code.startswith("CODE:"):
        code = code[5:].strip()

    # Step 3: Write code to PTY
    os.write(master, (code + "\n").encode("utf-8"))

    # Step 4: Wait for result
    result_buf = ""
    start_time = time.time()
    success = False
    error_msg = None

    while time.time() - start_time < 15:
        r, _, _ = select.select([master], [], [], 0.5)
        if r:
            try:
                chunk = os.read(master, 1024).decode("utf-8", errors="replace")
                result_buf += chunk
                lower = result_buf.lower()
                if "invalid code" in lower or "error" in lower or "failed" in lower:
                    error_msg = result_buf.strip().replace("\r\n", " ").replace("\n", " ")
                    break
                if "logged in" in lower or "success" in lower:
                    success = True
                    break
            except OSError:
                break
        else:
            # Check if process exited
            ret = os.waitpid(pid, os.WNOHANG)
            if ret and ret[0] != 0:
                if ret[1] == 0:
                    success = True
                else:
                    error_msg = f"Process exited with code {ret[1]}"
                break

    try:
        os.kill(pid, signal.SIGTERM)
    except Exception:
        pass
    os.close(master)

    # Re-check status to verify
    time.sleep(0.5)
    st = get_auth_status()
    if st.get("loggedIn"):
        print(f"SUCCESS: {json.dumps(st)}", flush=True)
    elif error_msg:
        print(f"ERROR: {error_msg}", flush=True)
    else:
        print(f"RESULT_RAW: {result_buf.strip()}", flush=True)

if __name__ == "__main__":
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        if cmd == "status":
            cmd_status()
        elif cmd == "clean":
            cmd_clean()
        elif cmd == "login":
            cmd_login()
        else:
            print("Usage: pty_auth.py [status|clean|login]")
    else:
        cmd_status()
