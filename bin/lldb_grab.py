"""
lldb_grab.py - capture the AES key SQLCipher feeds into CommonCrypto.

Attached to a *running* WeChat (the adhoc-signed copy in ~/Applications, which
has no Hardened Runtime so task_for_pid succeeds). No injection, no relaunch.

arm64 calling convention for CCCrypt / CCCryptorCreate:
    x0 op   x1 alg   x2 options   x3 key   x4 keyLength   x5 iv   x6 dataIn

kCCAlgorithmAES == 0. We only care about 32-byte keys (SQLCipher's enc_key);
16-byte ones are WeChat's own config crypto.

Safety: a timer detaches after TIMEOUT seconds so the app can never be left
frozen if nothing matches.
"""
import lldb
import os
import threading
import time

LOG = os.environ.get("WXKEY_LOG", "/tmp/wxkey_capture.log")
TIMEOUT = int(os.environ.get("WXKEY_TIMEOUT", "120"))
MAX_KEYS = 400

_state = {"seen_keys": set(), "seen_pbkdf": set(), "done": False, "timer": None,
          "n32": 0, "npbkdf": 0}

MAX_PBKDF = 120


def _log(line):
    with open(LOG, "a") as f:
        f.write(line + "\n")
        f.flush()


def _detach(process, reason):
    if _state["done"]:
        return
    _state["done"] = True
    try:
        _log(f"=== detach: {reason} ===")
        process.Detach()
    except Exception as e:
        _log(f"=== detach failed: {e} ===")
    # 顺手让 lldb 退出。否则外层 shell 只能 kill，终端会打印一行
    # "Terminated: 15"，新手会误以为抓取失败。
    try:
        lldb.debugger.GetCommandInterpreter().HandleCommand(
            "quit", lldb.SBCommandReturnObject())
    except Exception:
        pass


def _arm(process):
    if _state["timer"] is None:
        t = threading.Timer(TIMEOUT, lambda: _detach(process, "timeout"))
        t.daemon = True
        t.start()
        _state["timer"] = t


def _read(process, addr, size):
    if not addr:
        return None
    err = lldb.SBError()
    data = process.ReadMemory(addr, size, err)
    if not err.Success() or not data:
        return None
    return data


def grab(frame, bp_loc, internal_dict):
    process = frame.GetThread().GetProcess()
    _arm(process)

    try:
        alg = frame.FindRegister("x1").GetValueAsUnsigned()
        key_addr = frame.FindRegister("x3").GetValueAsUnsigned()
        key_len = frame.FindRegister("x4").GetValueAsUnsigned()
        iv_addr = frame.FindRegister("x5").GetValueAsUnsigned()
    except Exception:
        return False

    if alg != 0:                 # not AES
        return False
    if key_len not in (16, 32, 64):
        return False

    key = _read(process, key_addr, key_len)
    if key is None:
        return False

    iv = _read(process, iv_addr, 16) if iv_addr else None
    # Dedup on the KEY only. Deduping on "key+iv" let one hot key with many IVs
    # consume the whole quota, hiding every other key in the process.
    key_hex = key.hex()
    if key_hex in _state["seen_keys"]:
        return False
    _state["seen_keys"].add(key_hex)
    _log("bp{} len={} key={} iv={}".format(
        bp_loc.GetBreakpoint().GetID(),
        key_len,
        key_hex,
        iv.hex() if iv else "",
    ))

    if key_len == 32:
        _state["n32"] = _state.get("n32", 0) + 1
        if _state["n32"] >= MAX_KEYS:
            _detach(process, "collected %d distinct 32-byte keys" % _state["n32"])
            return True
    return False


def grab_pbkdf(frame, bp_loc, internal_dict):
    """CCKeyDerivationPBKDF 的入参（arm64）：

        x0 alg   x1 password  x2 passwordLen  x3 salt   x4 saltLen
        x5 prf   x6 rounds    x7 derivedKey

    微信 4.1.10 之后有一批版本不再把 enc_key 留在内存里，只在建连瞬间用
    passphrase 派生。这种版本上 CCCryptorCreate 断点永远是空的，只能在这里拦：
    记下 passphrase 和它用的 salt，事后再用 PBKDF2 算出每个库的 key。

    只收「高轮数 + SHA 系列」的组合（SQLCipher 4 是 256000 轮 HMAC-SHA512），
    其它都是普通口令散列，收了只会污染候选池。
    """
    process = frame.GetThread().GetProcess()
    _arm(process)

    try:
        r = lambda n: frame.FindRegister(n).GetValueAsUnsigned()
        pw_addr, pw_len = r("x1"), r("x2")
        salt_addr, salt_len = r("x3"), r("x4")
        prf, rounds = r("x5"), r("x6")
    except Exception:
        return False

    if prf not in (3, 5):          # 3=SHA256, 5=SHA512
        return False
    if rounds < 1000:
        return False
    if pw_len == 0 or pw_len > 64 or salt_len == 0 or salt_len > 64:
        return False

    pw = _read(process, pw_addr, pw_len)
    salt = _read(process, salt_addr, salt_len)
    if pw is None or salt is None:
        return False

    sig = "{}|{}|{}|{}".format(pw.hex(), salt.hex(), rounds, prf)
    if sig in _state["seen_pbkdf"]:
        return False
    if len(_state["seen_pbkdf"]) >= MAX_PBKDF:
        return False
    _state["seen_pbkdf"].add(sig)
    _log("pbkdf pass={} salt={} rounds={} prf={}".format(
        pw.hex(), salt.hex(), rounds, prf))
    _state["npbkdf"] = _state.get("npbkdf", 0) + 1
    return False


def __lldb_init_module(debugger, internal_dict):
    p = debugger.GetSelectedTarget().GetProcess()
    _log("=== lldb_grab armed pid=%d timeout=%ds ===" % (p.GetProcessID(), TIMEOUT))
    # 定时器在挂上的一刻就开始计时，不能等第一次断点命中再启动：
    # 万一微信整段时间都不走 AES，lldb 会永远挂着不放手。
    _arm(p)
