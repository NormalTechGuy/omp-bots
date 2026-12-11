"""Minimal driver for `omp --mode rpc` (protocol v1 JSON lines).

Used by the memory evaluation and the PM behaviour tests to hold a real
multi-turn conversation with an omp profile and read back what it said and
which tools it called. No third-party dependencies.
"""

from __future__ import annotations

import itertools
import json
import os
import queue
import subprocess
import threading
import time
from dataclasses import dataclass, field


@dataclass
class TurnResult:
    prompt: str
    reply: str
    status: str
    tools: list[dict] = field(default_factory=list)
    seconds: float = 0.0


class OmpRpc:
    def __init__(self, args: list[str], cwd: str, log_path: str, env: dict | None = None, omp: str = "omp"):
        self._ids = itertools.count(1)
        self._events: "queue.Queue[dict]" = queue.Queue()
        self._log = open(log_path, "a", encoding="utf-8")
        self._log.write(f"\n=== {time.strftime('%F %T')} omp {' '.join(args)} (cwd {cwd})\n")
        self.proc = subprocess.Popen(
            [omp, *args, "--mode", "rpc"],
            cwd=cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._log,
            text=True,
            bufsize=1,
            env={**os.environ, **(env or {})},
        )
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self._await(lambda e: e.get("type") == "ready", timeout=180, what="ready frame")

    def _read(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            self._events.put(ev)
        self._events.put({"type": "__eof__"})

    def _await(self, pred, timeout: float, what: str, sink: list | None = None) -> dict:
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"timed out waiting for {what}")
            try:
                ev = self._events.get(timeout=remaining)
            except queue.Empty:
                raise TimeoutError(f"timed out waiting for {what}") from None
            if ev.get("type") == "__eof__":
                raise RuntimeError(f"omp exited while waiting for {what} (code {self.proc.poll()})")
            if sink is not None and ev.get("type") == "tool_execution_start":
                sink.append({"tool": ev.get("toolName"), "args": ev.get("args")})
            if ev.get("type") in ("notice", "extension_error"):
                self._log.write(json.dumps(ev)[:2000] + "\n")
            if pred(ev):
                return ev

    def command(self, type_: str, timeout: float = 600, **fields) -> dict:
        rid = f"r{next(self._ids)}"
        self._send({"id": rid, "type": type_, **fields})
        resp = self._await(lambda e: e.get("type") == "response" and e.get("id") == rid, timeout, f"{type_} response")
        if not resp.get("success", False):
            raise RuntimeError(f"{type_} failed: {resp.get('error')}")
        return resp.get("data") or {}

    def _send(self, frame: dict) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(frame) + "\n")
        self.proc.stdin.flush()

    def prompt(self, text: str, timeout: float = 1200) -> TurnResult:
        start = time.monotonic()
        rid = f"p{next(self._ids)}"
        tools: list[dict] = []
        self._send({"id": rid, "type": "prompt", "message": text})
        resp = self._await(lambda e: e.get("type") == "response" and e.get("id") == rid, timeout, "prompt ack", tools)
        if not resp.get("success", False):
            raise RuntimeError(f"prompt failed: {resp.get('error')}")
        status = "local"
        if (resp.get("data") or {}).get("agentInvoked", True):
            res = self._await(lambda e: e.get("type") == "prompt_result" and e.get("id") == rid, timeout, "prompt result", tools)
            status = res.get("status", "?")
        reply = ""
        try:
            reply = (self.command("get_last_assistant_text", timeout=60) or {}).get("text") or ""
        except Exception as exc:  # noqa: BLE001 - diagnostic only
            reply = f"<no reply: {exc}>"
        return TurnResult(text, reply, status, tools, time.monotonic() - start)

    def state(self) -> dict:
        return self.command("get_state", timeout=60)

    def close(self, timeout: float = 120) -> int:
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except OSError:
            pass
        # keep draining so shutdown output never blocks
        deadline = time.monotonic() + timeout
        while self.proc.poll() is None and time.monotonic() < deadline:
            try:
                self._events.get(timeout=1)
            except queue.Empty:
                pass
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(30)
        self._log.close()
        return self.proc.returncode
