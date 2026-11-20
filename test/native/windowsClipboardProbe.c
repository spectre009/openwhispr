/*
 * A stand-in for the other processes around a Windows paste, for the live
 * windows-fast-paste tests (test/helpers/windowsFastPasteLive.test.js):
 *
 *   guard          saves every clipboard format in memory, prints SAVED <n>, and
 *                  on a "restore" line (or the end of stdin) puts them all back
 *                  and prints RESTORED <n> ok|mismatch <count>. Nothing is
 *                  written to disk.
 *   read           opens the clipboard with a window and prints CF_UNICODETEXT
 *                  as UTF-8 (a reader the helper can name)
 *   read-null      the same with OpenClipboard(NULL), as Zed does
 *   dump           prints CF_UNICODETEXT's bytes as hex, up to its terminator
 *   inspect        lists the formats (FORMAT <id> <name> [<hex>]) without asking
 *                  for any text format, which would count as a read
 *   copy           copies stdin (UTF-8) as text, kept out of clipboard history
 *   hold <ms>      on the next clipboard update, opens the clipboard and keeps it
 *                  open <ms> (a clipboard listener that is slow to let go);
 *                  prints READY once listening and HELD when done
 *   serve          one process for many commands, read a line at a time from stdin,
 *                  so a test reads within milliseconds rather than after a process
 *                  start: read, read-null (text as TEXT <UTF-8 hex>), dump, inspect,
 *                  copy <text>. Each reply ends with END <exit code>.
 *   window         prints WINDOW <hwnd> for a window of this process, kept until
 *                  stdin ends; copied under another name, it stands in for that
 *                  app's window (--restore-window)
 *
 * Exit codes: 0 ok, 2 bad arguments, 3 clipboard unavailable, 4 no text.
 */

#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static HWND CreateMessageWindow(void) {
    return CreateWindowExW(0, L"STATIC", NULL, 0, 0, 0, 0, 0, HWND_MESSAGE, NULL,
                           GetModuleHandleW(NULL), NULL);
}

static BOOL OpenClipboardWithin(HWND window, DWORD capMs) {
    DWORD start = GetTickCount();
    for (;;) {
        if (OpenClipboard(window)) return TRUE;
        if (GetTickCount() - start >= capMs) return FALSE;
        Sleep(5);
    }
}

static char* ReadStdin(size_t* lengthOut) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    size_t capacity = 4096;
    size_t length = 0;
    char* data = (char*)malloc(capacity);
    if (!data) return NULL;
    for (;;) {
        if (length == capacity) {
            char* grown = (char*)realloc(data, capacity * 2);
            if (!grown) {
                free(data);
                return NULL;
            }
            data = grown;
            capacity *= 2;
        }
        DWORD got = 0;
        if (!ReadFile(input, data + length, (DWORD)(capacity - length), &got, NULL) || got == 0) {
            break;
        }
        length += got;
    }
    *lengthOut = length;
    return data;
}

/* ---- guard ---- */

typedef struct {
    UINT format;
    WCHAR name[256];
    BOOL enhMetafile;
    SIZE_T size;
    BYTE* data;
} SavedFormat;

typedef struct {
    SavedFormat* formats;
    int count;
} SavedClipboard;

/* GDI handles and window-bound formats aren't memory: CF_BITMAP comes back
   synthesized from CF_DIB, CF_METAFILEPICT from CF_ENHMETAFILE (saved as bits).
   OLE's own bookkeeping names a data object that won't exist after the restore. */
static BOOL Skipped(UINT format, const WCHAR* name) {
    if (format == CF_BITMAP || format == CF_METAFILEPICT || format == CF_PALETTE ||
        format == CF_OWNERDISPLAY || format == CF_DSPBITMAP || format == CF_DSPMETAFILEPICT ||
        format == CF_DSPENHMETAFILE) {
        return TRUE;
    }
    if (format >= CF_PRIVATEFIRST && format <= CF_GDIOBJLAST) return TRUE;
    return wcscmp(name, L"DataObject") == 0 || wcscmp(name, L"Ole Private Data") == 0 ||
           wcscmp(name, L"OleClipboardPersistOnFlush") == 0;
}

static void FormatName(UINT format, WCHAR* name, int size) {
    name[0] = L'\0';
    if (format >= 0xC000) GetClipboardFormatNameW(format, name, size);
}

/* The clipboard must be open. */
static int SaveOpenClipboard(SavedClipboard* saved) {
    int capacity = 0;
    saved->formats = NULL;
    saved->count = 0;
    for (UINT format = EnumClipboardFormats(0); format; format = EnumClipboardFormats(format)) {
        WCHAR name[256];
        FormatName(format, name, 256);
        if (Skipped(format, name)) continue;
        HANDLE handle = GetClipboardData(format);
        if (!handle) continue;
        SavedFormat entry;
        ZeroMemory(&entry, sizeof(entry));
        entry.format = format;
        lstrcpynW(entry.name, name, 256);
        if (format == CF_ENHMETAFILE) {
            UINT size = GetEnhMetaFileBits((HENHMETAFILE)handle, 0, NULL);
            if (!size) continue;
            entry.enhMetafile = TRUE;
            entry.size = size;
            entry.data = (BYTE*)malloc(size);
            if (!entry.data) return -1;
            GetEnhMetaFileBits((HENHMETAFILE)handle, size, entry.data);
        } else {
            SIZE_T size = GlobalSize(handle);
            const void* bytes = GlobalLock(handle);
            if (!bytes) continue;
            entry.size = size;
            entry.data = (BYTE*)malloc(size ? size : 1);
            if (!entry.data) {
                GlobalUnlock(handle);
                return -1;
            }
            memcpy(entry.data, bytes, size);
            GlobalUnlock(handle);
        }
        if (saved->count == capacity) {
            capacity = capacity ? capacity * 2 : 16;
            SavedFormat* grown =
                (SavedFormat*)realloc(saved->formats, (size_t)capacity * sizeof(SavedFormat));
            if (!grown) return -1;
            saved->formats = grown;
        }
        saved->formats[saved->count++] = entry;
    }
    return saved->count;
}

static BOOL PutFormat(const SavedFormat* entry) {
    UINT format = entry->format;
    if (entry->name[0]) format = RegisterClipboardFormatW(entry->name);
    if (entry->enhMetafile) {
        HENHMETAFILE metafile = SetEnhMetaFileBits((UINT)entry->size, entry->data);
        return metafile && SetClipboardData(format, metafile) != NULL;
    }
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, entry->size ? entry->size : 1);
    if (!memory) return FALSE;
    void* bytes = GlobalLock(memory);
    if (!bytes) {
        GlobalFree(memory);
        return FALSE;
    }
    memcpy(bytes, entry->data, entry->size);
    GlobalUnlock(memory);
    if (!SetClipboardData(format, memory)) {
        GlobalFree(memory);
        return FALSE;
    }
    return TRUE;
}

static int Mismatches(const SavedClipboard* expected, const SavedClipboard* actual) {
    int mismatches = 0;
    for (int i = 0; i < expected->count; i++) {
        const SavedFormat* want = &expected->formats[i];
        BOOL found = FALSE;
        for (int j = 0; j < actual->count && !found; j++) {
            const SavedFormat* got = &actual->formats[j];
            if (wcscmp(want->name, got->name) != 0 || (!want->name[0] && want->format != got->format)) {
                continue;
            }
            found = got->size >= want->size && memcmp(want->data, got->data, want->size) == 0;
        }
        if (!found) mismatches++;
    }
    return mismatches;
}

static int Guard(void) {
    HWND window = CreateMessageWindow();
    SavedClipboard saved;
    if (!window || !OpenClipboardWithin(window, 3000)) return 3;
    int count = SaveOpenClipboard(&saved);
    CloseClipboard();
    if (count < 0) return 3;
    printf("SAVED %d\n", count);
    fflush(stdout);

    /* Any line, or the end of stdin, restores. */
    char line[64];
    DWORD got = 0;
    ReadFile(GetStdHandle(STD_INPUT_HANDLE), line, sizeof(line), &got, NULL);

    if (!OpenClipboardWithin(window, 5000)) return 3;
    EmptyClipboard();
    for (int i = 0; i < saved.count; i++) PutFormat(&saved.formats[i]);
    CloseClipboard();

    SavedClipboard now;
    int mismatches = -1;
    if (OpenClipboardWithin(window, 3000)) {
        if (SaveOpenClipboard(&now) >= 0) mismatches = Mismatches(&saved, &now);
        CloseClipboard();
    }
    printf("RESTORED %d %s %d\n", saved.count, mismatches == 0 ? "ok" : "mismatch", mismatches);
    fflush(stdout);
    return mismatches == 0 ? 0 : 1;
}

/* ---- readers and writers ---- */

typedef enum { OUTPUT_RAW, OUTPUT_DUMP, OUTPUT_TEXT_HEX } ReadOutput;

static int Read(HWND window, ReadOutput mode) {
    if (!OpenClipboardWithin(window, 3000)) return 3;
    HANDLE handle = GetClipboardData(CF_UNICODETEXT);
    const WCHAR* text = handle ? (const WCHAR*)GlobalLock(handle) : NULL;
    if (!text) {
        CloseClipboard();
        if (mode == OUTPUT_RAW) printf("<none>");
        return 4;
    }
    SIZE_T units = GlobalSize(handle) / sizeof(WCHAR);
    SIZE_T length = 0;
    while (length < units && text[length]) length++;
    if (mode == OUTPUT_DUMP) {
        printf("SIZE %lu\nHEX ", (unsigned long)GlobalSize(handle));
        const BYTE* bytes = (const BYTE*)text;
        for (SIZE_T i = 0; i < (length + (length < units ? 1 : 0)) * sizeof(WCHAR); i++) {
            printf("%02x", bytes[i]);
        }
        printf("\n");
    } else {
        int size = length ? WideCharToMultiByte(CP_UTF8, 0, text, (int)length, NULL, 0, NULL, NULL) : 0;
        char* utf8 = (char*)malloc((size_t)size + 1);
        if (utf8) {
            if (size) WideCharToMultiByte(CP_UTF8, 0, text, (int)length, utf8, size, NULL, NULL);
            if (mode == OUTPUT_RAW) {
                fwrite(utf8, 1, (size_t)size, stdout);
            } else {
                printf("TEXT ");
                for (int i = 0; i < size; i++) printf("%02x", (unsigned char)utf8[i]);
                printf("\n");
            }
            free(utf8);
        }
    }
    GlobalUnlock(handle);
    CloseClipboard();
    return 0;
}

static BOOL IsTextFormat(UINT format) {
    return format == CF_UNICODETEXT || format == CF_TEXT || format == CF_OEMTEXT;
}

static int Inspect(HWND window) {
    if (!OpenClipboardWithin(window, 3000)) return 3;
    for (UINT format = EnumClipboardFormats(0); format; format = EnumClipboardFormats(format)) {
        WCHAR name[256];
        char utf8Name[768];
        FormatName(format, name, 256);
        WideCharToMultiByte(CP_UTF8, 0, name, -1, utf8Name, sizeof(utf8Name), NULL, NULL);
        printf("FORMAT %u %s", format, utf8Name[0] ? utf8Name : "-");
        if (format >= 0xC000 && !IsTextFormat(format)) {
            HANDLE handle = GetClipboardData(format);
            const BYTE* bytes = handle ? (const BYTE*)GlobalLock(handle) : NULL;
            if (bytes) {
                SIZE_T size = GlobalSize(handle);
                printf(" ");
                for (SIZE_T i = 0; i < size && i < 64; i++) printf("%02x", bytes[i]);
                GlobalUnlock(handle);
            }
        }
        printf("\n");
    }
    CloseClipboard();
    return 0;
}

static BOOL PutDword(const WCHAR* name, DWORD value) {
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, sizeof(DWORD));
    DWORD* bytes = memory ? (DWORD*)GlobalLock(memory) : NULL;
    if (!bytes) return FALSE;
    *bytes = value;
    GlobalUnlock(memory);
    return SetClipboardData(RegisterClipboardFormatW(name), memory) != NULL;
}

static int CopyUtf8(HWND window, const char* utf8, size_t length) {
    int units = length ? MultiByteToWideChar(CP_UTF8, 0, utf8, (int)length, NULL, 0) : 0;
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, ((size_t)units + 1) * sizeof(WCHAR));
    WCHAR* text = memory ? (WCHAR*)GlobalLock(memory) : NULL;
    if (!text) return 2;
    if (units) MultiByteToWideChar(CP_UTF8, 0, utf8, (int)length, text, units);
    text[units] = L'\0';
    GlobalUnlock(memory);
    if (!OpenClipboardWithin(window, 3000)) {
        GlobalFree(memory);
        return 3;
    }
    EmptyClipboard();
    SetClipboardData(CF_UNICODETEXT, memory);
    PutDword(L"ExcludeClipboardContentFromMonitorProcessing", 0);
    PutDword(L"CanIncludeInClipboardHistory", 0);
    PutDword(L"CanUploadToCloudClipboard", 0);
    CloseClipboard();
    printf("COPIED\n");
    return 0;
}

static int Copy(HWND window) {
    size_t length = 0;
    char* utf8 = ReadStdin(&length);
    if (!utf8) return 2;
    int status = CopyUtf8(window, utf8, length);
    free(utf8);
    return status;
}

/* One line from stdin without its line break; FALSE at the end of stdin. */
static BOOL ReadLine(char* line, size_t size) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    size_t length = 0;
    for (;;) {
        char c;
        DWORD got = 0;
        if (!ReadFile(input, &c, 1, &got, NULL) || got == 0) {
            line[length] = '\0';
            return length > 0;
        }
        if (c == '\n') break;
        if (c != '\r' && length + 1 < size) line[length++] = c;
    }
    line[length] = '\0';
    return TRUE;
}

static int Serve(HWND window) {
    static char line[65536];
    printf("READY\n");
    fflush(stdout);
    while (ReadLine(line, sizeof(line))) {
        int status = 2;
        if (strcmp(line, "read") == 0) status = Read(window, OUTPUT_TEXT_HEX);
        else if (strcmp(line, "read-null") == 0) status = Read(NULL, OUTPUT_TEXT_HEX);
        else if (strcmp(line, "dump") == 0) status = Read(window, OUTPUT_DUMP);
        else if (strcmp(line, "inspect") == 0) status = Inspect(window);
        else if (strncmp(line, "copy ", 5) == 0) status = CopyUtf8(window, line + 5, strlen(line + 5));
        printf("END %d\n", status);
        fflush(stdout);
    }
    return 0;
}

static int Hold(HWND window, DWORD holdMs) {
    if (!AddClipboardFormatListener(window)) return 3;
    printf("READY\n");
    fflush(stdout);
    DWORD start = GetTickCount();
    for (;;) {
        DWORD elapsed = GetTickCount() - start;
        if (elapsed >= 5000) {
            printf("NO_UPDATE\n");
            return 4;
        }
        MsgWaitForMultipleObjects(0, NULL, FALSE, 5000 - elapsed, QS_ALLINPUT);
        MSG message;
        while (PeekMessageW(&message, NULL, 0, 0, PM_REMOVE)) {
            if (message.message != WM_CLIPBOARDUPDATE) {
                DispatchMessageW(&message);
                continue;
            }
            RemoveClipboardFormatListener(window);
            if (!OpenClipboardWithin(window, 1000)) return 3;
            Sleep(holdMs);
            CloseClipboard();
            printf("HELD %lu\n", (unsigned long)holdMs);
            return 0;
        }
    }
}

int main(int argc, char* argv[]) {
    if (argc < 2) return 2;
    /* Text goes out byte for byte: no \n to \r\n. */
    _setmode(_fileno(stdout), _O_BINARY);
    const char* mode = argv[1];
    if (strcmp(mode, "guard") == 0) return Guard();
    if (strcmp(mode, "read-null") == 0) return Read(NULL, OUTPUT_RAW);
    HWND window = CreateMessageWindow();
    if (!window) return 3;
    if (strcmp(mode, "read") == 0) return Read(window, OUTPUT_RAW);
    if (strcmp(mode, "dump") == 0) return Read(window, OUTPUT_DUMP);
    if (strcmp(mode, "inspect") == 0) return Inspect(window);
    if (strcmp(mode, "copy") == 0) return Copy(window);
    if (strcmp(mode, "serve") == 0) return Serve(window);
    if (strcmp(mode, "window") == 0) {
        printf("WINDOW %p\n", (void*)window);
        fflush(stdout);
        char rest[64];
        while (ReadLine(rest, sizeof(rest))) {
        }
        return 0;
    }
    if (strcmp(mode, "hold") == 0 && argc > 2) return Hold(window, (DWORD)strtoul(argv[2], NULL, 10));
    return 2;
}
