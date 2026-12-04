/**
 * Windows Fast Paste for OpenWhispr
 *
 * Detects the foreground window, checks if it's a terminal emulator,
 * and simulates the appropriate paste keystroke using Win32 SendInput:
 *   - Ctrl+V for normal applications
 *   - Ctrl+V for the legacy Console Host (ConsoleWindowClass)
 *   - Ctrl+Shift+V for terminal emulators
 *
 * Terminal detection uses two strategies:
 *   1. Window class name (fast, works for native terminals)
 *   2. Executable name (fallback, catches Electron-based terminals like Termius)
 *
 * Focus restore (issue #859): the caller captures the target window handle at
 * record start (the hex "TARGET %p" line that --detect-only prints), then
 * passes it back as --restore-window <hwnd> at paste time. We re-activate that
 * window before sending the keystroke so dictation lands in the field the user
 * was in, even when something stole the foreground during transcription. This
 * mirrors the macOS PID capture/activate path and the Linux --window path.
 *
 * A free clipboard before every paste: only one process at a time can open the
 * clipboard, and some apps try once (Zed's OpenClipboard has no retry), so a
 * clipboard listener (Windows clipboard history, a clipboard manager) still
 * holding it when the target reads makes the paste miss. Right before the
 * keystroke the helper waits until it can open and close the clipboard itself
 * (every 5 ms, at most 1 s, then it pastes anyway) and prints
 *   CLIPBOARD_WAIT <ms> busy=<0|1> holders=<exe,...|->
 * naming what it saw holding the clipboard ("?" for a process that opened it
 * without a window). Nothing probes after the keystroke, where a probe would
 * contend with the target's own read. Every paste then prints PASTE_INJECTING
 * (flushed) right before its first SendInput: before that line nothing was sent
 * and the caller may paste another way; after it the keystroke may have gone
 * out. A plain paste prints FOCUS, CLIPBOARD_WAIT, PASTE_INJECTING, PASTE_OK.
 *
 * --await-read <ms> --session <id> (OpenWhispr uses it when it restores the
 * user's clipboard afterwards): the transcript comes as UTF-8 on stdin, and the
 * helper owns it on the clipboard through delayed rendering. A message-only
 * window announces CF_UNICODETEXT without data, beside markers that keep it out
 * of clipboard history, cloud clipboard and clipboard managers
 * (ExcludeClipboardContentFromMonitorProcessing, CanIncludeInClipboardHistory = 0,
 * CanUploadToCloudClipboard = 0, Clipboard Viewer Ignore) and the session id
 * ("OpenWhispr Paste Session", UTF-8), all stored with their data. The markers
 * are left out when the paste is meant for a remote-desktop or VM client
 * (REMOTE_CLIENT_EXES: the --restore-window window if it exists, else the one in
 * front), whose clipboard redirection may skip marked content. The first read
 * reaches the window as WM_RENDERFORMAT: the text is handed over at once, then
 * the reader is looked up. From the announcement until it exits the helper
 * answers its window's messages, so a reader never waits on it. The text is
 * exactly what Electron's clipboard.writeText stores (UTF-16, line breaks as
 * given, one terminator). Output, in order:
 *   CLIPBOARD_MARKERS <0|1>              whether the markers went on
 *   FOCUS ...
 *   CLIPBOARD_WAIT ...
 *   PASTE_INJECTING                      right before the first SendInput
 *   PASTE_POSTED <class> <keys>          the keystroke went out
 *   PASTE_READER pid=... session=...     numeric reader and target identities
 *   PASTE_READ <ms> reader=<exe|?> is=<target|self|child|transport|other|unknown> holders=<...>
 *   or PASTE_NOT_READ [unrendered] holders=<...>   nothing read within <ms>
 *   or PASTE_REPLACED holders=<...>      another copy took the clipboard first
 *   PASTE_OK <class> <keys>
 * <ms> counts from the keystroke (a read before it reports 0). The reader is the
 * window that had the clipboard open, so a process that opened it without one
 * (Zed) reads as "?"/unknown; "is" relates it to the window that got the
 * keystroke (its process, a child process such as WebView2's), to OpenWhispr's
 * own process tree (self), to a clipboard-redirection transport (msrdc), or to
 * neither. Only the first read is seen: once the
 * text is rendered, later readers get it from the clipboard. holders= lists the
 * windows seen holding the clipboard while waiting. Nothing read in time: the
 * helper renders the text itself so it stays on the clipboard ("unrendered" when
 * it couldn't). A failure before PASTE_INJECTING exits non-zero.
 *
 * --strict-target --expect-pid <pid> (OpenWhispr's explicit Retry of a paste
 * nobody read): the keystroke may go only to the --restore-window window, still
 * owned by process <pid> and in front. The window is checked before the
 * transcript goes on the clipboard, after the focus restore, and again right
 * before PASTE_INJECTING; any miss prints
 *   STRICT_TARGET_REFUSED <missing|gone|mismatch|not-restored|not-foreground>
 * and exits 9 before PASTE_INJECTING, never falling through to whatever is in
 * front. With --no-send only the window and its process are checked.
 *
 * --detect-only also prints TARGET_PID <pid>, the captured window's process, so
 * a later strict paste can tell the same window from a reused handle.
 *
 * --no-send (tests): no focus restore and no SendInput, with the same output,
 * so a test process can play the target; --restore-window then only names the
 * window the markers are decided for.
 *
 * Every line names executables only: never a window title or the text.
 *
 * Exit codes: 1 window class or SendInput failed, 2 no foreground window,
 * 5 another copy replaced the transcript before the keystroke, 6 the transcript
 * couldn't be read from stdin, 7 the transcript couldn't be put on the
 * clipboard, 8 bad --await-read/--session arguments, 9 --strict-target refused
 * the window (nothing was sent).
 *
 * Compile with: cl /O2 windows-fast-paste.c /Fe:windows-fast-paste.exe user32.lib
 * Or with MinGW: gcc -O2 windows-fast-paste.c -o windows-fast-paste.exe -luser32
 */

#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <windows.h>
#include <tlhelp32.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <wchar.h>

static const char* TERMINAL_CLASSES[] = {
    "ConsoleWindowClass",
    "CASCADIA_HOSTING_WINDOW_CLASS",
    "mintty",
    "VirtualConsoleClass",
    "PuTTY",
    "Alacritty",
    "org.wezfurlong.wezterm",
    "Hyper",
    "TMobaXterm",
    "kitty",
    NULL
};

/* Electron-based terminals share Chrome_WidgetWin_1 as window class,
   so we detect them by executable name instead */
static const char* TERMINAL_EXES[] = {
    "termius.exe",
    "tabby.exe",
    "wave.exe",
    "rio.exe",
    NULL
};

static BOOL IsTerminalClass(const char* className) {
    for (int i = 0; TERMINAL_CLASSES[i] != NULL; i++) {
        if (_stricmp(className, TERMINAL_CLASSES[i]) == 0) {
            return TRUE;
        }
    }
    return FALSE;
}

static BOOL UsesTerminalPasteShortcut(BOOL isTerminal, const char* className) {
    return isTerminal && _stricmp(className, "ConsoleWindowClass") != 0;
}

/* Remote-desktop and VM clients forward the local clipboard into their session,
   and may leave out content marked to stay out of clipboard history and
   monitors; a transcript for one goes on the clipboard without those markers. */
static const char* REMOTE_CLIENT_EXES[] = {
    "mstsc.exe",
    "msrdc.exe",
    "msrdcw.exe",
    "Windows365.exe",
    "RDCMan.exe",
    "vmconnect.exe",
    "VirtualBoxVM.exe",
    "vmware.exe",
    "vmplayer.exe",
    "vmware-view.exe",
    "wfica32.exe",
    "CDViewer.exe",
    "parsecd.exe",
    NULL
};

static BOOL IsRemoteClientExe(const char* exeName) {
    for (int i = 0; REMOTE_CLIENT_EXES[i] != NULL; i++) {
        if (_stricmp(exeName, REMOTE_CLIENT_EXES[i]) == 0) {
            return TRUE;
        }
    }
    return FALSE;
}

/* The Remote Desktop client also reads the local clipboard for redirection
   before a local target reads it. This is observed clipboard transport, not a
   claim that the target inserted the text. Keep this list narrower than the
   remote-client target list above: only the reader verified in production. */
static BOOL IsClipboardTransportExe(const char* exeName) {
    return _stricmp(exeName, "msrdc.exe") == 0;
}

static BOOL GetExeName(HWND hwnd, char* exeName, DWORD exeNameSize) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return FALSE;

    HANDLE hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProcess) return FALSE;

    char exePath[MAX_PATH];
    DWORD pathLen = MAX_PATH;
    BOOL ok = QueryFullProcessImageNameA(hProcess, 0, exePath, &pathLen);
    CloseHandle(hProcess);

    if (!ok || pathLen == 0) return FALSE;

    const char* baseName = strrchr(exePath, '\\');
    baseName = baseName ? baseName + 1 : exePath;

    /* At most exeNameSize - 1 characters, always terminated. */
    lstrcpynA(exeName, baseName, (int)exeNameSize);
    return TRUE;
}

/* The window title as one UTF-8 line, for the Tone & Style app classifier: a
   browser's title names the site it shows. Control characters and the
   Unicode line separators become spaces, so a title can't start a line of
   its own in this output. */
static BOOL GetWindowTitleUtf8(HWND hwnd, char* title, int titleSize) {
    wchar_t wideTitle[512];
    int wideLen = GetWindowTextW(hwnd, wideTitle, 512);
    if (wideLen <= 0) return FALSE;
    for (int i = 0; i < wideLen; i++) {
        if (wideTitle[i] < 0x20 || wideTitle[i] == 0x2028 || wideTitle[i] == 0x2029) {
            wideTitle[i] = L' ';
        }
    }

    int len = WideCharToMultiByte(CP_UTF8, 0, wideTitle, wideLen, title, titleSize - 1, NULL, NULL);
    if (len <= 0) return FALSE;
    title[len] = '\0';
    return TRUE;
}

static BOOL IsTerminalExe(const char* exeName) {
    for (int i = 0; TERMINAL_EXES[i] != NULL; i++) {
        if (_stricmp(exeName, TERMINAL_EXES[i]) == 0) {
            return TRUE;
        }
    }
    return FALSE;
}

static void SetKey(INPUT* input, WORD vk, DWORD flags) {
    input->type = INPUT_KEYBOARD;
    input->ki.wVk = vk;
    input->ki.wScan = (WORD)MapVirtualKeyA(vk, MAPVK_VK_TO_VSC);
    input->ki.dwFlags = flags;
}

/* Modifier keys that may interfere with SendInput if held by the user's
   hotkey.  We check left/right-specific variants since GetAsyncKeyState
   reports physical key state per side. */
static const WORD MODIFIER_VKS[] = {
    VK_LCONTROL, VK_RCONTROL,
    VK_LSHIFT,   VK_RSHIFT,
    VK_LMENU,    VK_RMENU,
    VK_LWIN,     VK_RWIN,
};
#define NUM_MODIFIERS (sizeof(MODIFIER_VKS) / sizeof(MODIFIER_VKS[0]))

/* Release any modifier keys that are currently held down so they don't
   contaminate the paste keystroke.  Returns the count of keys released;
   the caller must pass the same arrays back to RestoreModifiers(). */
static int ReleaseModifiers(INPUT* released, WORD* releasedVKs) {
    int count = 0;
    for (int i = 0; i < (int)NUM_MODIFIERS; i++) {
        if (GetAsyncKeyState(MODIFIER_VKS[i]) & 0x8000) {
            releasedVKs[count] = MODIFIER_VKS[i];
            SetKey(&released[count], MODIFIER_VKS[i], KEYEVENTF_KEYUP);
            count++;
        }
    }
    if (count > 0) {
        SendInput((UINT)count, released, sizeof(INPUT));
    }
    return count;
}

/* Re-press modifier keys that were released by ReleaseModifiers(). */
static void RestoreModifiers(WORD* releasedVKs, int count) {
    if (count == 0) return;
    INPUT restore[NUM_MODIFIERS];
    ZeroMemory(restore, sizeof(restore));
    for (int i = 0; i < count; i++) {
        SetKey(&restore[i], releasedVKs[i], 0);
    }
    SendInput((UINT)count, restore, sizeof(INPUT));
}

static int SendPasteNormal(void) {
    INPUT inputs[4];
    ZeroMemory(inputs, sizeof(inputs));

    SetKey(&inputs[0], VK_LCONTROL, 0);
    SetKey(&inputs[1], 'V', 0);
    SetKey(&inputs[2], 'V', KEYEVENTF_KEYUP);
    SetKey(&inputs[3], VK_LCONTROL, KEYEVENTF_KEYUP);

    UINT sent = SendInput(4, inputs, sizeof(INPUT));
    return (sent == 4) ? 0 : 1;
}

/* Bring a captured target window back to the foreground before pasting.
   SetForegroundWindow alone is blocked by Windows' foreground lock when the
   calling process isn't the current foreground owner, so we attach this
   thread's input queue to both the current foreground thread and the target
   thread first — the standard workaround, and what nircmd's "win activate"
   does internally. Returns TRUE if the target ended up foreground. */
static BOOL RestoreForegroundWindow(HWND target) {
    if (!target || !IsWindow(target)) return FALSE;

    if (GetForegroundWindow() == target) return TRUE;

    if (IsIconic(target)) {
        ShowWindow(target, SW_RESTORE);
    }

    HWND fg = GetForegroundWindow();
    DWORD thisThread = GetCurrentThreadId();
    DWORD targetThread = GetWindowThreadProcessId(target, NULL);
    DWORD fgThread = fg ? GetWindowThreadProcessId(fg, NULL) : 0;

    BOOL attachedTarget = FALSE;
    BOOL attachedFg = FALSE;
    if (targetThread && targetThread != thisThread) {
        attachedTarget = AttachThreadInput(thisThread, targetThread, TRUE);
    }
    if (fgThread && fgThread != thisThread && fgThread != targetThread) {
        attachedFg = AttachThreadInput(thisThread, fgThread, TRUE);
    }

    BringWindowToTop(target);
    BOOL ok = SetForegroundWindow(target);
    SetFocus(target);

    if (attachedFg) AttachThreadInput(thisThread, fgThread, FALSE);
    if (attachedTarget) AttachThreadInput(thisThread, targetThread, FALSE);

    return ok && GetForegroundWindow() == target;
}

static int SendPasteTerminal(void) {
    INPUT inputs[6];
    ZeroMemory(inputs, sizeof(inputs));

    SetKey(&inputs[0], VK_LCONTROL, 0);
    SetKey(&inputs[1], VK_LSHIFT, 0);
    SetKey(&inputs[2], 'V', 0);
    SetKey(&inputs[3], 'V', KEYEVENTF_KEYUP);
    SetKey(&inputs[4], VK_LSHIFT, KEYEVENTF_KEYUP);
    SetKey(&inputs[5], VK_LCONTROL, KEYEVENTF_KEYUP);

    UINT sent = SendInput(6, inputs, sizeof(INPUT));
    return (sent == 6) ? 0 : 1;
}

static int SendCopyNormal(void) {
    INPUT inputs[4];
    ZeroMemory(inputs, sizeof(inputs));

    SetKey(&inputs[0], VK_LCONTROL, 0);
    SetKey(&inputs[1], 'C', 0);
    SetKey(&inputs[2], 'C', KEYEVENTF_KEYUP);
    SetKey(&inputs[3], VK_LCONTROL, KEYEVENTF_KEYUP);

    return (SendInput(4, inputs, sizeof(INPUT)) == 4) ? 0 : 1;
}

static int SendCopyTerminal(void) {
    INPUT inputs[6];
    ZeroMemory(inputs, sizeof(inputs));

    SetKey(&inputs[0], VK_LCONTROL, 0);
    SetKey(&inputs[1], VK_LSHIFT, 0);
    SetKey(&inputs[2], 'C', 0);
    SetKey(&inputs[3], 'C', KEYEVENTF_KEYUP);
    SetKey(&inputs[4], VK_LSHIFT, KEYEVENTF_KEYUP);
    SetKey(&inputs[5], VK_LCONTROL, KEYEVENTF_KEYUP);

    return (SendInput(6, inputs, sizeof(INPUT)) == 6) ? 0 : 1;
}

// Windows gives a console program a console (a conhost.exe) even when it's
// started hidden with piped stdio. Started that way, release it; the pipes keep
// working. Run by hand in a terminal, stdout is the console and stays.
static void ReleaseConsoleWhenPiped(void) {
    if (GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) != FILE_TYPE_CHAR) {
        FreeConsole();
    }
}

/* ---- Waiting for the clipboard, and owning the transcript on it ---- */

#define CLIPBOARD_WAIT_CAP_MS 1000
#define CLIPBOARD_PROBE_MS 5
/* Listeners get WM_CLIPBOARDUPDATE when the transcript is announced; this gives
   them their turn before the first probe. */
#define CLIPBOARD_SETTLE_MS 20
#define HOLDER_SAMPLE_MS 2
#define RENDER_RETRY_CAP_MS 500
#define MAX_TRANSCRIPT_BYTES (16 * 1024 * 1024)
#define MAX_SESSION_BYTES 256
#define MAX_HOLDERS_SEEN 16
#define MAX_HOLDERS_PRINTED 4
#define EXE_NAME_SIZE 260

static double NowMs(void) {
    static LARGE_INTEGER frequency;
    LARGE_INTEGER now;
    if (frequency.QuadPart == 0) QueryPerformanceFrequency(&frequency);
    QueryPerformanceCounter(&now);
    return (double)now.QuadPart * 1000.0 / (double)frequency.QuadPart;
}

static DWORD CeilMs(double ms) {
    return ms <= 0 ? 0 : (DWORD)(ms + 0.999);
}

typedef struct {
    HWND window;      /* the message-only owner; NULL outside --await-read */
    HGLOBAL text;     /* the transcript, until SetClipboardData takes it */
    BOOL rendered;
    BOOL replaced;    /* WM_DESTROYCLIPBOARD: another copy emptied the clipboard */
    BOOL read;
    double readAt;
    DWORD readerPid;  /* 0 when the reader opened the clipboard without a window */
    /* Held from the read on, so a reader that exits at once can still be named
       and placed: its PID stays its own while a handle is open. */
    HANDLE readerProcess;
} TranscriptOwner;

static TranscriptOwner g_owner;

/* Answers what is sent to the owner window (WM_RENDERFORMAT from a reader,
   WM_DESTROYCLIPBOARD from a new copy). Only sent messages: the window gets no
   posted or input ones. */
static void ServeSentMessages(void) {
    MSG message;
    PeekMessageW(&message, NULL, 0, 0, PM_NOREMOVE | PM_QS_SENDMESSAGE);
}

/* Sleep() that keeps answering the owner window once the transcript is on the
   clipboard, so a reader never waits on the helper. */
static void Wait(double ms) {
    if (!g_owner.window) {
        Sleep(CeilMs(ms));
        return;
    }
    double deadline = NowMs() + ms;
    for (;;) {
        ServeSentMessages();
        double remaining = deadline - NowMs();
        if (remaining <= 0) return;
        MsgWaitForMultipleObjectsEx(0, NULL, CeilMs(remaining), QS_SENDMESSAGE, MWMO_INPUTAVAILABLE);
    }
}

/* The executable's file name as UTF-8, for comma-separated lists on one line:
   commas and control characters become '_'. */
static BOOL ExeNameOfProcess(HANDLE process, char* name, int nameSize) {
    WCHAR path[1024];
    DWORD length = (DWORD)(sizeof(path) / sizeof(path[0]));
    if (!process || !QueryFullProcessImageNameW(process, 0, path, &length) || length == 0) return FALSE;
    const WCHAR* base = wcsrchr(path, L'\\');
    if (WideCharToMultiByte(CP_UTF8, 0, base ? base + 1 : path, -1, name, nameSize, NULL, NULL) <= 1) {
        return FALSE;
    }
    for (char* c = name; *c; c++) {
        if ((unsigned char)*c < 0x20 || *c == ',') *c = '_';
    }
    return TRUE;
}

static BOOL ExeNameOfPid(DWORD pid, char* name, int nameSize) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    BOOL ok = ExeNameOfProcess(process, name, nameSize);
    if (process) CloseHandle(process);
    return ok;
}

typedef struct {
    DWORD pids[MAX_HOLDERS_SEEN];
    char names[MAX_HOLDERS_SEEN][EXE_NAME_SIZE];
    int count;
    BOOL unknown;  /* held by a process that opened the clipboard without a window */
} HolderSet;

/* `nullIsUnknown`: a failed probe means someone holds the clipboard, so no
   window means one without a window; elsewhere no window means nobody. */
static void NoteHolder(HolderSet* holders, HWND window, BOOL nullIsUnknown) {
    if (!window) {
        if (nullIsUnknown) holders->unknown = TRUE;
        return;
    }
    if (window == g_owner.window) return;
    DWORD pid = 0;
    GetWindowThreadProcessId(window, &pid);
    if (!pid) {
        holders->unknown = TRUE;
        return;
    }
    if (pid == GetCurrentProcessId()) return;
    for (int i = 0; i < holders->count; i++) {
        if (holders->pids[i] == pid) return;
    }
    if (holders->count == MAX_HOLDERS_SEEN) return;
    holders->pids[holders->count] = pid;
    holders->names[holders->count][0] = '\0';
    holders->count++;
}

/* Names are looked up while the clipboard is busy or the wait is over, never
   between the keystroke and the read. */
static void NameHolders(HolderSet* holders) {
    for (int i = 0; i < holders->count; i++) {
        if (holders->names[i][0]) continue;
        if (!ExeNameOfPid(holders->pids[i], holders->names[i], EXE_NAME_SIZE)) {
            holders->names[i][0] = '?';
            holders->names[i][1] = '\0';
        }
    }
}

static void PrintHolders(HolderSet* holders) {
    NameHolders(holders);
    const char* printed[MAX_HOLDERS_PRINTED];
    int count = 0;
    for (int i = 0; i <= holders->count && count < MAX_HOLDERS_PRINTED; i++) {
        const char* name = i < holders->count ? holders->names[i] : (holders->unknown ? "?" : NULL);
        if (!name) continue;
        BOOL seen = FALSE;
        for (int j = 0; j < count && !seen; j++) seen = _stricmp(printed[j], name) == 0;
        if (!seen) printed[count++] = name;
    }
    printf("holders=");
    for (int i = 0; i < count; i++) printf("%s%s", i ? "," : "", printed[i]);
    printf("%s", count ? "" : "-");
}

typedef struct {
    double ms;
    BOOL busy;
    HolderSet holders;
} ClipboardWait;

/* Waits until the clipboard opens, so the target's read finds it free. */
static void AwaitFreeClipboard(double settleUntil, ClipboardWait* wait) {
    ZeroMemory(wait, sizeof(*wait));
    double start = NowMs();
    if (settleUntil > start) Wait(settleUntil - start);
    for (;;) {
        if (OpenClipboard(g_owner.window)) {
            CloseClipboard();
            break;
        }
        NoteHolder(&wait->holders, GetOpenClipboardWindow(), TRUE);
        NameHolders(&wait->holders);
        if (NowMs() - start >= CLIPBOARD_WAIT_CAP_MS) {
            wait->busy = TRUE;
            break;
        }
        Wait(CLIPBOARD_PROBE_MS);
    }
    wait->ms = NowMs() - start;
}

/* `untilSettled`: give up as soon as a reader got the text or another copy
   took over, since there is nothing left to render then. */
static BOOL OpenClipboardWithin(DWORD capMs, BOOL untilSettled) {
    double start = NowMs();
    for (;;) {
        if (untilSettled && (g_owner.rendered || g_owner.replaced)) return FALSE;
        if (OpenClipboard(g_owner.window)) return TRUE;
        if (NowMs() - start >= capMs) return FALSE;
        Wait(CLIPBOARD_PROBE_MS);
    }
}

/* The clipboard is open, by a reader (WM_RENDERFORMAT) or by the helper. The
   handle belongs to the clipboard only once SetClipboardData took it. */
static void RenderTranscript(void) {
    if (g_owner.text && SetClipboardData(CF_UNICODETEXT, g_owner.text)) {
        g_owner.text = NULL;
        g_owner.rendered = TRUE;
    }
}

/* Puts the text in place of its promise while the helper still owns the
   clipboard; never empties it. */
static void RenderOnOwnClipboard(void) {
    if (!g_owner.window || !g_owner.text || g_owner.rendered || g_owner.replaced) return;
    if (!OpenClipboardWithin(RENDER_RETRY_CAP_MS, TRUE)) return;
    if (GetClipboardOwner() == g_owner.window) RenderTranscript();
    CloseClipboard();
}

static LRESULT CALLBACK OwnerWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_RENDERFORMAT:
        if (wParam == CF_UNICODETEXT) {
            /* The reader holds the clipboard open and waits on this message: hand
               the text over first, find out who it is afterwards. */
            HWND opener = GetOpenClipboardWindow();
            double at = NowMs();
            RenderTranscript();
            if (!g_owner.read) {
                g_owner.read = TRUE;
                g_owner.readAt = at;
                if (opener) GetWindowThreadProcessId(opener, &g_owner.readerPid);
                if (g_owner.readerPid) {
                    g_owner.readerProcess =
                        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, g_owner.readerPid);
                }
            }
        }
        return 0;
    case WM_RENDERALLFORMATS:
        /* The window is going away with the text still a promise. */
        RenderOnOwnClipboard();
        return 0;
    case WM_DESTROYCLIPBOARD:
        g_owner.replaced = TRUE;
        return 0;
    default:
        return DefWindowProcW(window, message, wParam, lParam);
    }
}

/* The transcript as Electron's clipboard.writeText stores it: UTF-16 with line
   breaks as given (a lone \n stays \n) and one terminator. */
static HGLOBAL ReadTranscript(void) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (!input || input == INVALID_HANDLE_VALUE) return NULL;
    size_t capacity = 4096;
    size_t length = 0;
    char* utf8 = (char*)malloc(capacity);
    if (!utf8) return NULL;
    for (;;) {
        if (length == capacity) {
            char* grown = capacity < MAX_TRANSCRIPT_BYTES ? (char*)realloc(utf8, capacity * 2) : NULL;
            if (!grown) {
                free(utf8);
                return NULL;
            }
            utf8 = grown;
            capacity *= 2;
        }
        DWORD got = 0;
        if (!ReadFile(input, utf8 + length, (DWORD)(capacity - length), &got, NULL)) {
            if (GetLastError() == ERROR_BROKEN_PIPE) break;
            free(utf8);
            return NULL;
        }
        if (got == 0) break;
        length += got;
    }
    int units = length ? MultiByteToWideChar(CP_UTF8, 0, utf8, (int)length, NULL, 0) : 0;
    HGLOBAL memory = (length && !units)
                         ? NULL
                         : GlobalAlloc(GMEM_MOVEABLE, ((size_t)units + 1) * sizeof(WCHAR));
    WCHAR* text = memory ? (WCHAR*)GlobalLock(memory) : NULL;
    if (text) {
        if (units) MultiByteToWideChar(CP_UTF8, 0, utf8, (int)length, text, units);
        text[units] = L'\0';
        GlobalUnlock(memory);
    } else if (memory) {
        GlobalFree(memory);
        memory = NULL;
    }
    free(utf8);
    return memory;
}

static BOOL PutClipboardBytes(const WCHAR* formatName, const void* bytes, SIZE_T size) {
    UINT format = RegisterClipboardFormatW(formatName);
    HGLOBAL memory = format ? GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, size ? size : 1) : NULL;
    void* target = memory ? GlobalLock(memory) : NULL;
    if (!target) {
        if (memory) GlobalFree(memory);
        return FALSE;
    }
    if (size) memcpy(target, bytes, size);
    GlobalUnlock(memory);
    if (!SetClipboardData(format, memory)) {
        GlobalFree(memory);
        return FALSE;
    }
    return TRUE;
}

/* Announces the transcript as a promise: the owner window renders it for its
   first reader. `markers` keeps it out of clipboard history, cloud clipboard and
   clipboard managers; the session tag goes on either way. */
static BOOL PublishTranscript(HGLOBAL text, const char* session, BOOL markers) {
    WNDCLASSW windowClass;
    ZeroMemory(&windowClass, sizeof(windowClass));
    windowClass.lpfnWndProc = OwnerWindowProc;
    windowClass.hInstance = GetModuleHandleW(NULL);
    windowClass.lpszClassName = L"OpenWhisprPasteOwner";
    if (!RegisterClassW(&windowClass)) return FALSE;
    g_owner.window = CreateWindowExW(0, windowClass.lpszClassName, NULL, 0, 0, 0, 0, 0, HWND_MESSAGE,
                                     NULL, windowClass.hInstance, NULL);
    if (!g_owner.window) return FALSE;
    g_owner.text = text;

    if (!OpenClipboardWithin(CLIPBOARD_WAIT_CAP_MS, FALSE)) return FALSE;
    const DWORD zero = 0;
    BOOL ok = EmptyClipboard();
    if (ok) {
        /* NULL data: delayed rendering, which SetClipboardData reports as NULL. */
        SetClipboardData(CF_UNICODETEXT, NULL);
        ok = IsClipboardFormatAvailable(CF_UNICODETEXT);
    }
    ok = ok &&
         (!markers ||
          (PutClipboardBytes(L"ExcludeClipboardContentFromMonitorProcessing", &zero, sizeof(zero)) &&
           PutClipboardBytes(L"CanIncludeInClipboardHistory", &zero, sizeof(zero)) &&
           PutClipboardBytes(L"CanUploadToCloudClipboard", &zero, sizeof(zero)) &&
           PutClipboardBytes(L"Clipboard Viewer Ignore", &zero, sizeof(zero)))) &&
         PutClipboardBytes(L"OpenWhispr Paste Session", session, strlen(session));
    CloseClipboard();
    return ok;
}

/* Destroying the owner window renders a text still promised (WM_RENDERALLFORMATS),
   so it outlives the helper. */
static void ReleaseTranscript(void) {
    if (g_owner.window) {
        DestroyWindow(g_owner.window);
        g_owner.window = NULL;
    }
    if (g_owner.text) {
        GlobalFree(g_owner.text);
        g_owner.text = NULL;
    }
}

static int ExitPaste(int code) {
    ReleaseTranscript();
    return code;
}

/* --strict-target: why the captured window can't take the keystroke, or NULL
   when it can. It must exist, still belong to the process it had at capture
   (a reused handle belongs to another), and, once restored, be in front. */
static const char* StrictTargetProblem(HWND target, DWORD expectPid, BOOL requireForeground) {
    if (!target || !expectPid) return "missing";
    if (!IsWindow(target)) return "gone";
    DWORD pid = 0;
    GetWindowThreadProcessId(target, &pid);
    if (pid != expectPid) return "mismatch";
    if (requireForeground && GetForegroundWindow() != target) return "not-foreground";
    return NULL;
}

/* Nothing was sent: the caller must not paste another way either. */
static int RefuseStrictTarget(const char* reason) {
    printf("STRICT_TARGET_REFUSED %s\n", reason);
    fflush(stdout);
    fprintf(stderr, "ERROR: The captured target window can't take the paste (%s)\n", reason);
    return ExitPaste(9);
}

/* Waits for the first read or another copy, up to the budget from the keystroke,
   noting who holds the clipboard meanwhile (named at once: a holder may be a
   reader that exits right after). Nothing read: renders the text. */
static void AwaitRead(double postedAt, DWORD budgetMs, HolderSet* holders) {
    for (;;) {
        ServeSentMessages();
        int known = holders->count;
        NoteHolder(holders, GetOpenClipboardWindow(), FALSE);
        if (holders->count != known) NameHolders(holders);
        if (g_owner.read || g_owner.replaced) return;
        double remaining = postedAt + budgetMs - NowMs();
        if (remaining <= 0) break;
        MsgWaitForMultipleObjectsEx(0, NULL, remaining < HOLDER_SAMPLE_MS ? CeilMs(remaining) : HOLDER_SAMPLE_MS,
                                    QS_SENDMESSAGE, MWMO_INPUTAVAILABLE);
    }
    RenderOnOwnClipboard();
}

typedef struct {
    DWORD pid;
    DWORD parent;
} ProcessRow;

typedef struct {
    ProcessRow* rows;
    int count;
} ProcessList;

static void ListProcesses(ProcessList* list) {
    list->rows = NULL;
    list->count = 0;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return;
    int capacity = 0;
    PROCESSENTRY32W entry;
    entry.dwSize = sizeof(entry);
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
        if (list->count == capacity) {
            int grownCapacity = capacity ? capacity * 2 : 512;
            ProcessRow* grown = (ProcessRow*)realloc(list->rows, (size_t)grownCapacity * sizeof(ProcessRow));
            if (!grown) break;
            list->rows = grown;
            capacity = grownCapacity;
        }
        list->rows[list->count].pid = entry.th32ProcessID;
        list->rows[list->count].parent = entry.th32ParentProcessID;
        list->count++;
    }
    CloseHandle(snapshot);
}

static DWORD ParentOf(const ProcessList* list, DWORD pid) {
    for (int i = 0; i < list->count; i++) {
        if (list->rows[i].pid == pid) return list->rows[i].parent;
    }
    return 0;
}

static DWORD SessionOf(DWORD pid) {
    DWORD session = 0;
    return ProcessIdToSessionId(pid, &session) ? session : MAXDWORD;
}

/* A recorded parent that started after its child has died and lent its PID to
   an unrelated process. Unreadable times don't break the chain. */
static BOOL StartedBefore(DWORD parent, DWORD child) {
    FILETIME created[2], unused[3];
    DWORD pids[2] = {parent, child};
    for (int i = 0; i < 2; i++) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pids[i]);
        BOOL ok = process && GetProcessTimes(process, &created[i], &unused[0], &unused[1], &unused[2]);
        if (process) CloseHandle(process);
        if (!ok) return TRUE;
    }
    return CompareFileTime(&created[0], &created[1]) <= 0;
}

/* `parent` is pid's own parent, known beforehand for a reader that may have
   exited and left the process list. */
static BOOL HasAncestor(const ProcessList* list, DWORD pid, DWORD parent, DWORD ancestor) {
    for (int depth = 0; depth < 64 && parent && parent != pid; depth++) {
        if (!StartedBefore(parent, pid)) return FALSE;
        if (parent == ancestor) return TRUE;
        pid = parent;
        parent = ParentOf(list, pid);
    }
    return FALSE;
}

typedef struct {
    LONG exitStatus;
    PVOID pebBaseAddress;
    ULONG_PTR affinityMask;
    LONG basePriority;
    ULONG_PTR uniqueProcessId;
    ULONG_PTR inheritedFromUniqueProcessId;
} BasicProcessInformation;

typedef LONG(WINAPI* QueryInformationProcessFn)(HANDLE, int, PVOID, ULONG, PULONG);

/* Read from the process itself, which outlives its place in the process list. */
static DWORD ParentFromHandle(HANDLE process) {
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    QueryInformationProcessFn query =
        ntdll ? (QueryInformationProcessFn)(void*)GetProcAddress(ntdll, "NtQueryInformationProcess") : NULL;
    BasicProcessInformation info;
    if (!process || !query || query(process, 0, &info, sizeof(info), NULL) < 0) return 0;
    return (DWORD)info.inheritedFromUniqueProcessId;
}

/* The reader as seen from the paste: the window that got the keystroke, a
   process under it (WebView2 under Teams), OpenWhispr's own tree (the helper's
   parent and what runs under it), or something else. */
static const char* ReaderRelation(
    const ProcessList* list,
    DWORD reader,
    DWORD readerParent,
    DWORD target,
    const char* readerExe
) {
    if (!reader) return "unknown";
    if (target && reader == target) return "target";
    DWORD self = ParentOf(list, GetCurrentProcessId());
    if (self && (reader == self || HasAncestor(list, reader, readerParent, self))) return "self";
    if (target && HasAncestor(list, reader, readerParent, target)) return "child";
    if (IsClipboardTransportExe(readerExe)) return "transport";
    return "other";
}

static void PrintVerdict(double postedAt, DWORD targetPid, HolderSet* holders) {
    if (g_owner.read) {
        double readMs = g_owner.readAt > postedAt ? g_owner.readAt - postedAt : 0;
        char reader[EXE_NAME_SIZE] = "?";
        if (g_owner.readerPid && !ExeNameOfProcess(g_owner.readerProcess, reader, EXE_NAME_SIZE) &&
            !ExeNameOfPid(g_owner.readerPid, reader, EXE_NAME_SIZE)) {
            reader[0] = '?';
            reader[1] = '\0';
        }
        ProcessList processes;
        ListProcesses(&processes);
        DWORD readerParent = ParentFromHandle(g_owner.readerProcess);
        if (!readerParent) readerParent = ParentOf(&processes, g_owner.readerPid);
        DWORD targetParent = ParentOf(&processes, targetPid);
        printf(
            "PASTE_READER pid=%lu session=%lu parent=%lu parentSession=%lu "
            "targetPid=%lu targetSession=%lu targetParent=%lu targetParentSession=%lu\n",
            (unsigned long)g_owner.readerPid,
            (unsigned long)SessionOf(g_owner.readerPid),
            (unsigned long)readerParent,
            (unsigned long)SessionOf(readerParent),
            (unsigned long)targetPid,
            (unsigned long)SessionOf(targetPid),
            (unsigned long)targetParent,
            (unsigned long)SessionOf(targetParent)
        );
        printf("PASTE_READ %lu reader=%s is=%s ", (unsigned long)(readMs + 0.5), reader,
               ReaderRelation(
                   &processes, g_owner.readerPid, readerParent, targetPid, reader
               ));
        free(processes.rows);
    } else if (g_owner.replaced) {
        printf("PASTE_REPLACED ");
    } else {
        printf("PASTE_NOT_READ %s", g_owner.rendered ? "" : "unrendered ");
    }
    if (g_owner.readerProcess) {
        CloseHandle(g_owner.readerProcess);
        g_owner.readerProcess = NULL;
    }
    PrintHolders(holders);
    printf("\n");
}

int main(int argc, char* argv[]) {
    ReleaseConsoleWhenPiped();

    BOOL detectOnly = FALSE;
    BOOL copyMode = FALSE;
    BOOL capabilitiesOnly = FALSE;
    BOOL noSend = FALSE;
    BOOL strictTarget = FALSE;
    DWORD expectPid = 0;
    HWND restoreWindow = NULL;
    const char* awaitReadArg = NULL;
    const char* session = NULL;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--detect-only") == 0) {
            detectOnly = TRUE;
        } else if (strcmp(argv[i], "--copy") == 0) {
            copyMode = TRUE;
        } else if (strcmp(argv[i], "--capabilities") == 0) {
            capabilitiesOnly = TRUE;
        } else if (strcmp(argv[i], "--restore-window") == 0 && i + 1 < argc) {
            /* Base 16: the handle comes back exactly as --detect-only printed
               it with "TARGET %p" (hex, with or without an 0x prefix). */
            restoreWindow = (HWND)(uintptr_t)strtoull(argv[++i], NULL, 16);
        } else if (strcmp(argv[i], "--await-read") == 0 && i + 1 < argc) {
            awaitReadArg = argv[++i];
        } else if (strcmp(argv[i], "--session") == 0 && i + 1 < argc) {
            session = argv[++i];
        } else if (strcmp(argv[i], "--no-send") == 0) {
            noSend = TRUE;
        } else if (strcmp(argv[i], "--strict-target") == 0) {
            strictTarget = TRUE;
        } else if (strcmp(argv[i], "--expect-pid") == 0 && i + 1 < argc) {
            expectPid = (DWORD)strtoul(argv[++i], NULL, 10);
        }
    }

    if (capabilitiesOnly) {
        printf("paste-v1 selection-copy-v1 target-identity-v1 focus-restore-v1 clipboard-wait-v1 "
               "await-read-v1 strict-target-v1\n");
        return 0;
    }

    /* A strict paste checks its window before anything touches the clipboard. */
    BOOL strictPaste = strictTarget && !detectOnly && !copyMode;
    if (strictPaste) {
        const char* problem = StrictTargetProblem(restoreWindow, expectPid, FALSE);
        if (problem) return RefuseStrictTarget(problem);
    }

    /* The caller left the user's own clipboard in place, so a paste without the
       transcript on the clipboard would paste that: refuse anything unusable. */
    BOOL awaitRead = awaitReadArg != NULL && !detectOnly && !copyMode;
    DWORD awaitReadMs = 0;
    double publishedAt = 0;
    if (awaitRead) {
        char* end = NULL;
        unsigned long budget = strtoul(awaitReadArg, &end, 10);
        size_t sessionLength = session ? strlen(session) : 0;
        if (!end || *end || end == awaitReadArg || budget > 60000 || sessionLength == 0 ||
            sessionLength > MAX_SESSION_BYTES) {
            fprintf(stderr, "ERROR: --await-read needs a budget in ms and a --session id\n");
            return 8;
        }
        awaitReadMs = (DWORD)budget;
        HGLOBAL text = ReadTranscript();
        if (!text) {
            fprintf(stderr, "ERROR: Could not read the transcript\n");
            return 6;
        }
        /* The window the paste is meant for: the captured one if it still exists
           (with --no-send too, which only names it), else what is in front. */
        HWND pasteTarget =
            restoreWindow && IsWindow(restoreWindow) ? restoreWindow : GetForegroundWindow();
        char pasteTargetExe[MAX_PATH] = {0};
        BOOL markers = !(pasteTarget && GetExeName(pasteTarget, pasteTargetExe, sizeof(pasteTargetExe)) &&
                         IsRemoteClientExe(pasteTargetExe));
        if (!PublishTranscript(text, session, markers)) {
            fprintf(stderr, "ERROR: Could not put the transcript on the clipboard (error %lu)\n",
                    GetLastError());
            return ExitPaste(7);
        }
        publishedAt = NowMs();
        printf("CLIPBOARD_MARKERS %d\n", markers ? 1 : 0);
    }

    /* Restore the captured target to the foreground before pasting. If it is
       gone or can't be restored we fall through to whatever is foreground now,
       which is the pre-#859 behavior, except for a strict paste, which stops.
       The settle sleep only applies when a window switch actually happened — in
       the common case where the target never lost the foreground, the paste
       goes out immediately. */
    const char* restoreStatus = "not-requested";
    if (restoreWindow && !noSend) {
        if (!IsWindow(restoreWindow)) {
            restoreStatus = "gone";
        } else if (GetForegroundWindow() == restoreWindow) {
            restoreStatus = "already";
        } else if (RestoreForegroundWindow(restoreWindow)) {
            restoreStatus = "restored";
            Wait(20);
        } else {
            restoreStatus = "failed";
        }
    }
    if (strictPaste && !noSend && strcmp(restoreStatus, "gone") == 0) {
        return RefuseStrictTarget("gone");
    }
    if (strictPaste && !noSend && strcmp(restoreStatus, "failed") == 0) {
        return RefuseStrictTarget("not-restored");
    }

    HWND hwnd = GetForegroundWindow();
    if (!hwnd) {
        fprintf(stderr, "ERROR: No foreground window found\n");
        return ExitPaste(2);
    }
    if (strictPaste && !noSend && hwnd != restoreWindow) {
        return RefuseStrictTarget("not-foreground");
    }

    char className[256];
    int classLen = GetClassNameA(hwnd, className, sizeof(className));
    if (classLen == 0) {
        fprintf(stderr, "ERROR: Could not get window class name (error %lu)\n", GetLastError());
        return ExitPaste(1);
    }

    BOOL isTerminal = IsTerminalClass(className);

    char exeName[MAX_PATH] = {0};
    BOOL gotExeName = GetExeName(hwnd, exeName, sizeof(exeName));

    if (!isTerminal && gotExeName) {
        isTerminal = IsTerminalExe(exeName);
    }
    BOOL useTerminalPasteShortcut = UsesTerminalPasteShortcut(isTerminal, className);

    if (detectOnly) {
        printf("TARGET %p\n", (void*)hwnd);
        DWORD targetPid = 0;
        GetWindowThreadProcessId(hwnd, &targetPid);
        printf("TARGET_PID %lu\n", (unsigned long)targetPid);
        printf("WINDOW_CLASS %s\n", className);
        if (gotExeName) {
            printf("EXE_NAME %s\n", exeName);
        }
        /* 511 UTF-16 units take at most 1533 UTF-8 bytes. */
        char title[1536];
        if (GetWindowTitleUtf8(hwnd, title, sizeof(title))) {
            printf("WINDOW_TITLE %s\n", title);
        }
        printf("IS_TERMINAL %s\n", isTerminal ? "true" : "false");
        fflush(stdout);
        return 0;
    }

    Wait(10);

    /* Where the keystroke goes, for the app's log: whether the captured target
       came back, and which window (and app) has the foreground now. */
    DWORD foregroundPid = 0;
    GetWindowThreadProcessId(hwnd, &foregroundPid);
    const char* targetMatch = "none";
    if (restoreWindow && !noSend) {
        DWORD targetPid = 0;
        if (IsWindow(restoreWindow)) GetWindowThreadProcessId(restoreWindow, &targetPid);
        targetMatch = hwnd == restoreWindow ? "target"
                      : (targetPid && targetPid == foregroundPid) ? "same-app"
                      : "other";
    }
    printf("FOCUS restore=%s foreground=%p pid=%lu target=%s exe=%s\n", restoreStatus,
           (void*)hwnd, (unsigned long)foregroundPid, targetMatch,
           gotExeName ? exeName : "?");

    const char* keys = copyMode ? (isTerminal ? "ctrl+shift+c" : "ctrl+c")
                                : (useTerminalPasteShortcut ? "ctrl+shift+v" : "ctrl+v");

    /* A paste waits for a free clipboard; the transcript went on it before the
       helper started, unless the helper put it there itself just now. */
    if (!copyMode) {
        ClipboardWait clipboardWait;
        AwaitFreeClipboard(awaitRead ? publishedAt + CLIPBOARD_SETTLE_MS : 0, &clipboardWait);
        printf("CLIPBOARD_WAIT %lu busy=%d ", (unsigned long)(clipboardWait.ms + 0.5),
               clipboardWait.busy ? 1 : 0);
        PrintHolders(&clipboardWait.holders);
        printf("\n");
    }

    if (awaitRead && g_owner.replaced) {
        /* Ctrl+V now would paste the other copy. */
        fprintf(stderr, "ERROR: Another copy replaced the transcript before the paste\n");
        return ExitPaste(5);
    }
    /* A strict paste looks once more, after the clipboard wait: the window may
       have gone, or another taken the front, in the meantime. */
    if (strictPaste) {
        const char* problem = StrictTargetProblem(restoreWindow, expectPid, !noSend);
        if (problem) return RefuseStrictTarget(problem);
    }
    /* From here the keystroke may go out: the caller must not paste another way. */
    if (!copyMode) {
        printf("PASTE_INJECTING\n");
        fflush(stdout);
    }

    int result = 0;
    if (!noSend) {
        /* Release any modifier keys held by the user's hotkey so they don't
           contaminate the paste keystroke (e.g. Ctrl+Win held → Ctrl+Win+V). */
        INPUT releasedInputs[NUM_MODIFIERS];
        WORD  releasedVKs[NUM_MODIFIERS];
        ZeroMemory(releasedInputs, sizeof(releasedInputs));
        int releasedCount = ReleaseModifiers(releasedInputs, releasedVKs);

        if (copyMode && isTerminal) {
            result = SendCopyTerminal();
        } else if (copyMode) {
            result = SendCopyNormal();
        } else if (useTerminalPasteShortcut) {
            result = SendPasteTerminal();
        } else {
            result = SendPasteNormal();
        }

        RestoreModifiers(releasedVKs, releasedCount);
    }

    if (result != 0) {
        fprintf(stderr, "ERROR: SendInput failed (error %lu)\n", GetLastError());
        return ExitPaste(1);
    }

    if (awaitRead) {
        double postedAt = NowMs();
        printf("PASTE_POSTED %s %s\n", className, keys);
        fflush(stdout);
        HolderSet holders;
        ZeroMemory(&holders, sizeof(holders));
        AwaitRead(postedAt, awaitReadMs, &holders);
        ReleaseTranscript();
        PrintVerdict(postedAt, foregroundPid, &holders);
        printf("PASTE_OK %s %s\n", className, keys);
        fflush(stdout);
        return 0;
    }

    Sleep(20);

    if (copyMode) {
        printf("COPY_OK %p %s %s\n", (void*)hwnd, className, keys);
    } else {
        printf("PASTE_OK %s %s\n", className, keys);
    }
    fflush(stdout);

    return 0;
}
